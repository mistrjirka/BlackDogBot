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
  get shouldStop(): boolean {
    return !!this.finish || (this.needsObservation && this.prematureFinishes >= 2);
  }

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
      const lastSuccess = task.lastRunStatus === "success" ? task.lastRunAt : null;
      this.instruction = this.history.context(budget, this.changesOnly, lastSuccess) +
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
    return {
      finish_task: tool({
        description: "Call alone. Correct any error and stop on finished=true. " + (this.changesOnly
          ? "For each fact, ask what changed since the last check. Send only those changes, even when the source mixes new and ongoing events. Omit unchanged background entirely. Keep it in summary. If nothing qualifies, notify=false."
          : "Follow this task's delivery policy. Only message goes to the user."),
        inputSchema: finishSchema,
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
          this.finish = { summary: value.summary, notify: value.notify, message: value.notify ? value.message : "" };
          return { finished: true };
        },
      }),
      get_run_history: tool({
        description: "Prior checks, newest first. Use before for older pages. With deliveredOnly=true, get sent alerts or add runId for a complete sent message. Otherwise runId gives the private record and step numbers. Add step for calls and results. Continue long JSON at offset=nextOffset. Past records cannot prove current conditions.",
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
const changeExample = `For a change alert, compare each fact separately. Write the message from the new facts only. Put ongoing conditions in the private summary, even on a silent check.
Example. The last check was at 12:00. Earlier messages are unavailable. A fresh article says admission rose to €8 at 10:00. The price change predates the check.
{"notify":false,"message":"","summary":"Admission €8 since 10:00. Checked through 13:00."}
The next report lists the same €8 price and a new closure of the west entrance at 13:30. Only the closure belongs in the message.
{"notify":true,"message":"**West entrance closed.** Use the [east entrance](https://museum.example/access).","summary":"West entrance closed at 13:30, east open. Admission €8. Checked through 14:00."}
A later report repeats both facts. Finish silently and keep the facts in the checkpoint.
The example is illustrative. Follow the actual task.`;

export function scheduledPrompt(base: string, task: IScheduledTask, run: ScheduledRun): string {
  const policy = run.delivery === "silent" ? "Notifications are disabled. Always finish silently."
    : run.delivery === "every_run" ? "Deliver the requested report each run with notify=true, including unchanged results when requested."
    : "Notify only when the task's alert condition is met. Otherwise finish silently.";
  const novelty = run.changesOnly
    ? "Compare events with the private checkpoint. A missing delivery or a new article alone does not make an event new. A later outcome or a real recurrence can qualify. Check dates. For candidate updates use get_run_history with deliveredOnly=true if you need to verify what was sent. Omit recaps, run numbers and routine access issues. Label snippet-only claims as unverified. If nothing qualifies, finish silently."
    : "";
  const aliases = task.tools.some(name => name === "send_message" || name === "get_previous_message")
    ? "Older instructions to send a message refer to finish_task. Read past deliveries with get_run_history."
    : "";
  const observation = task.requireAnyResultFrom?.length
    ? `Start with a fresh observation using one of: ${task.requireAnyResultFrom.join(", ")}. History cannot satisfy this check. If all required sources fail, submit a private summary of the gap with notify=false. The scheduler records the failure.`
    : "";
  return [base, run.changesOnly ? changeExample : "", aliases, monitoringDefaults(task.schedule.type), policy, novelty, observation].filter(Boolean).join("\n\n");
}
