import { tool, type ModelMessage, type ToolSet } from "ai";
import { z } from "zod";
import type { IScheduledTask, ITraceCollector } from "../shared/types/index.js";
import type { ScheduledSender } from "../utils/scheduler-notifications.js";
import { finishSchema, TaskHistory, type Finish } from "../services/task-history.js";
import { VariableStore, isFailedMcpText } from "../utils/variable-store.js";
import { deliveryFor, monitoringDefaults, type Delivery } from "../utils/scheduled-policy.js";
import { extractLastAssistantToolCalls } from "../utils/tool-call-tracker.js";

// Inspect the SDK result, never the model's description of what it did.
function hasResult(value: unknown): boolean {
  if (value == null) return false;
  if (typeof value === "string") {
    const text = value.trim();
    if (!text || isFailedMcpText(text)) return false;
    if (text.startsWith("{") || text.startsWith("[")) {
      try { return hasResult(JSON.parse(text)); } catch { /* ordinary page text */ }
    }
    return true;
  }
  if (Array.isArray(value)) return value.length > 0 && value.every(hasResult);
  if (typeof value !== "object") return true;
  if (("error" in value && value.error) || ("isError" in value && value.isError) ||
      ("success" in value && value.success === false)) return false;
  if ("ok" in value && value.ok === false) return false;
  if ("type" in value && value.type === "text" && "text" in value) return hasResult(value.text);
  if ("content" in value && Array.isArray(value.content)) return hasResult(value.content);
  return Object.keys(value).length > 0;
}

export class ScheduledRun {
  readonly history: TaskHistory;
  readonly delivery: Delivery;
  readonly changesOnly: boolean;
  private attemptedSource = false;
  messages: ModelMessage[] = [];
  readonly instruction: string;
  private readonly sources: ReadonlySet<string>;
  private observed = false;
  private completed = false;
  private prematureFinishes = 0;

  get needsObservation(): boolean {
    return this.sources.size > 0 && !this.observed;
  }
  get reviewExhausted(): boolean { return this.reviewCount >= 3; }
  get shouldStop(): boolean {
    return !!this.finish || this.reviewExhausted || (this.needsObservation && this.prematureFinishes >= 2);
  }

  private reviewCount = 0;
  private reviewedIds = false;
  private reviewedText = false;
  finish?: Finish;
  steps = 0;
  hasToolCalls = false;
  readonly variables = new VariableStore();
  private readonly archived = new Set<string>();

  constructor(task: IScheduledTask, activation: string, budget: number, dryRun: boolean,
    private readonly trace?: ITraceCollector) {
    this.sources = new Set(task.requireAnyResultFrom);
    this.delivery = deliveryFor(task);
    this.changesOnly = this.delivery === "on_match" && task.messageDedupEnabled;
    this.history = new TaskHistory(task.taskId, activation, dryRun);
    try {
      this.instruction = this.history.context(budget, this.changesOnly) +
        (this.changesOnly ? activation : this.history.activation);
    } catch (error) {
      this.history.close();
      throw error;
    }
  }

  onStep = (messages: ModelMessage[]): void => {
    this.steps++;
    this.messages.push(...messages);
    const calls = extractLastAssistantToolCalls(messages);
    if (calls.length) this.hasToolCalls = true;
    // A finish issued in parallel cannot have considered its sibling results.
    if (calls.length > 1 && this.finish) this.finish = undefined;
    for (const call of calls) {
      if (!this.sources.has(call.name)) continue;
      this.attemptedSource = true;
      if (!call.isError && hasResult(call.result)) this.observed = true;
      else call.isError = true;
    }
    if (this.needsObservation && calls.some(call => call.name === "finish_task")) {
      this.prematureFinishes++;
    }
    // Model-visible previews can point to values that expire at the end of the run.
    // Save each captured value with the step that created it, once.
    const values = this.variables.names().filter(name => !this.archived.has(name));
    const captured = values.map(name => ({ name, value: this.variables.get(name) }));
    this.history.record(this.steps, calls, captured);
    for (const name of values) this.archived.add(name);
    for (const call of calls) {
      this.trace?.addTrace({
        step: this.steps, name: call.name, input: call.input,
        output: call.result, isError: call.isError ?? false,
      });
    }
  };

  tools(): ToolSet {
    const compare = this.changesOnly && this.history.hasDeliveries;
    const submission = compare ? finishSchema.extend({
      repeatEvent: z.string().trim().max(500).optional().describe(
        "Only after review, if previously sent wording is necessary for a genuine recurrence or changed value. State the fresh event or value. Leave absent for recaps."
      ),
    }) : finishSchema;
    return {
      finish_task: tool({
        description: "Call alone. A review or error requires resubmission. Stop on finished=true. " + (this.changesOnly
          ? "Write only significant changes in message. Keep background and scan details out. A search snippet is unverified. If nothing qualifies, notify=false."
          : "Follow this task's delivery policy. Only message goes to the user."),
        inputSchema: submission,
        execute: async (value) => {
          if (this.finish) return { error: "Already finished" };
          if (this.needsObservation && (!this.attemptedSource || value.notify)) {
            return { error: "No successful observation. Try an available source. If all attempts failed, finish with notify=false and describe the gap in summary." };
          }
          if (!this.needsObservation && this.delivery === "every_run" && !value.notify) {
            return { error: "This job requires a report every run. Submit notify=true and the requested message." };
          }
          if (value.notify && this.delivery === "silent") return { error: "Notifications disabled. Finish silently." };
          if (value.notify && !value.message.trim()) return { error: "A notification needs a message." };
          if (value.notify && compare) {
            const { exact, paragraphs } = this.history.copiedPassages(value.message);
            const mentionsRun = !this.reviewedIds && this.history.mentionsHistoryRun(value.message);
            const repeat = this.reviewedText && "repeatEvent" in value && value.repeatEvent;
            if (mentionsRun || (!repeat && (exact || paragraphs.length))) {
              this.reviewCount++;
              this.reviewedIds ||= mentionsRun;
              this.reviewedText ||= exact || paragraphs.length > 0;
              const review = [
                "Nothing sent.",
                exact && "This entire message was already delivered.",
                paragraphs.length > 0 && "Previously delivered text in paragraph(s) " + paragraphs.join(", ") +
                  " (count from 1, separated by blank lines). Remove the recap, including old status and access issues. Keep only the actual changes and their sources. Never label a snippet or a blocked page as verified.",
                mentionsRun && "Move internal run numbers and scan comparisons to summary. Keep requested public identifiers in message.",
                (exact || paragraphs.length > 0) && "If repeated wording is essential for a genuine new event, specify that event in repeatEvent.",
                "Call finish_task alone again. If nothing qualifies use notify=false and an empty message.",
              ].filter(Boolean).join(" ");
              return { finished: false, review };
            }
          }
          this.finish = { summary: value.summary, notify: value.notify, message: value.notify ? value.message : "" };
          return { finished: true };
        },
      }),
      get_run_history: tool({
        description: "Prior checks, newest first. Use deliveredOnly=true for sent alerts, before for older pages. Add runId for one complete sent message. Give runId for a full record including private notes and step numbers. Add step for calls and results. Continue long JSON at offset=nextOffset. Past records cannot prove current conditions.",
        inputSchema: z.object({
          deliveredOnly: z.boolean().optional(),
          before: z.number().int().positive().optional(),
          runId: z.number().int().positive().optional(),
          step: z.number().int().positive().optional(),
          offset: z.number().int().nonnegative().optional(),
        }),
        execute: async ({ before, deliveredOnly, runId, step, offset }) =>
          deliveredOnly ? this.history.deliveries(before, runId) : this.history.read(before, runId, step, offset),
      }),
    };
  }

  // An incomplete check cannot authorize delivery or replace the comparison
  // baseline. Retain the gap even if the agent failed before submitting it.
  recordIncomplete(): void {
    if (this.completed || !this.needsObservation) return;
    this.completed = true;
    const gap = this.attemptedSource ? "No required source returned data." : "No required source was checked.";
    this.history.finish({ notify: false, message: "", summary: this.finish?.summary ?? gap }, "incomplete");
  }

  async complete(sender: ScheduledSender) {
    if (this.completed) throw new Error("Scheduled task already completed");
    if (this.needsObservation) {
      if (this.finish) this.recordIncomplete();
      throw new Error("Scheduled check incomplete: no successful source result this run");
    }
    const finish = this.finish;
    if (!finish && this.reviewCount) {
      this.completed = true;
      this.history.finish({ notify: false, message: "", summary: "Draft still required review. Recheck changes against the last delivery." }, "incomplete");
      throw new Error("Scheduled alert still required review. No message sent.");
    }
    if (!finish) throw new Error("Scheduled task ended without finish_task");
    this.completed = true;
    this.history.finish(finish, finish.notify ? "pending" : "silent");
    if (finish.notify) {
      let receipt;
      try {
        receipt = await sender(finish.message);
      } catch (error) {
        this.history.finish(finish, "failed");
        throw error;
      }
      if (Array.isArray(receipt)) {
        const status = this.history.recordDelivery(receipt);
        if (status === "failed") throw new Error("No notification channel accepted the scheduled message");
      } else {
        this.history.finish(finish, receipt === null ? "failed" : "dispatched");
        if (receipt === null) throw new Error("Notification was not accepted");
      }
    }
    return { text: finish.summary, stepsCount: this.steps };
  }
}

// Show the tool arguments, never a fixed layout for the Markdown itself.
const changeExample = `Choose the fields independently. Write the exact text the recipient should see, then put all comparison work and reasons in the private summary. Do not explain exclusions to the recipient.
Example for a change alert only. Previously sent: museum admission costs €8. Today admission still costs €8 and the west entrance has closed. The museum directs visitors to the east entrance.
{"notify":true,"message":"**West entrance closed.** Use the [east entrance](https://museum.example/access).","summary":"West entrance closed, east open. Admission remains €8, previously sent."}
If the next check repeats both facts:
{"notify":false,"message":"","summary":"Both entrances and admission checked. No change."}
Adapt to the job. The example is not source data.`;

export function scheduledPrompt(base: string, task: IScheduledTask, run: ScheduledRun): string {
  const policy = run.delivery === "silent" ? "Notifications are disabled. Always finish silently."
    : run.delivery === "every_run" ? "Deliver the requested report each run with notify=true, including unchanged results when requested."
    : "Notify only when the task's alert condition is met. Otherwise finish silently.";
  const novelty = run.changesOnly
    ? "The private checkpoint is a starting point for research. Only delivery records establish what the recipient received. For a candidate update use get_run_history with deliveredOnly=true to compare each fact with earlier alerts. Compare events, not articles. A new source or different wording alone is not a change. An announcement and its later outcome are distinct. Remove old facts even inside a new item. Keep one item per development. Label snippets as unverified, never verified. Scope source warnings to the items they describe. Write message from the new facts only. Omit recaps, run numbers and routine access issues. Keep summary as a short checkpoint for the next run. Do not copy previous summaries."
    : "";
  const aliases = task.tools.some(name => name === "send_message" || name === "get_previous_message")
    ? "Older instructions to send a message refer to finish_task. Read past deliveries with get_run_history."
    : "";
  const observation = task.requireAnyResultFrom?.length
    ? `Start with a fresh observation using one of: ${task.requireAnyResultFrom.join(", ")}. History cannot satisfy this check. If all required sources fail, submit a private summary of the gap with notify=false. The scheduler records the failure.`
    : "";
  return [base, run.changesOnly ? changeExample : "", aliases, monitoringDefaults(task.schedule.type), policy, novelty, observation].filter(Boolean).join("\n\n");
}
