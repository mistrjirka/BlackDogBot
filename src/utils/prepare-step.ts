import { createHash } from "node:crypto";
import type { ModelMessage } from "ai";

export const DUPLICATE_ADVICE_PREFIX = "[Automated suggestion, not a user instruction] ";
const MAX_PERIOD = 4;
const MAX_STEPS = 2 * MAX_PERIOD;

export interface IDuplicateToolCallLoopInfo {
  isLoopDetected: boolean;
  canonicalSignature: string;
  duplicateCount: number;
  summaryString: string;
  period?: number;
  // Only indexes of exact duplicates, always whole assistant/result groups.
  redundant?: Array<[number, number]>;
  lastCycleStart?: number;
}

export function latestUserTask(messages: ModelMessage[]): string {
  let i = messages.length - 1;
  while (i >= 0 && messages[i].role !== "user") --i;
  const user = messages[i];
  if (!user || user.role !== "user") return "";
  return (typeof user?.content === "string" ? user.content :
    user?.content.find(part => part.type === "text")?.text ?? "").slice(-2048);
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v) ?? "";
}

interface Step {
  start: number;
  end: number;
  names: string;
  key: string;
  result: string;
  removable: boolean;
}

// Work backwards over complete SDK steps. Never match across a user turn,
// unpaired call, approval, or an intervention. Keep parallel calls together.
function recentSteps(messages: ModelMessage[]): Step[] {
  const steps: Step[] = [];
  let end = messages.length;
  while (end && steps.length < MAX_STEPS) {
    let i = end - 1;
    const results = new Map<string, { name: string; value: string }>();
    let removable = true;
    while (i >= 0) {
      const m = messages[i];
      if (m.role !== "tool") break;
      for (const p of m.content) {
        if (p.type !== "tool-result" || results.has(p.toolCallId)) return steps;
        const output = p.output;
        if (output.type === "execution-denied") return steps;
        if (output.type === "content") removable = false;
        // Only ignore wall-clock execution cost in the outer result envelope.
        let value: unknown = output.value;
        if (output.type === "json" && value && typeof value === "object" && !Array.isArray(value)) {
          value = Object.fromEntries(Object.entries(value).filter(([k]) => k !== "durationMs"));
        }
        results.set(p.toolCallId, { name: p.toolName, value: canonical([output.type, value]) });
      }
      --i;
    }
    const a = messages[i];
    if (a?.role !== "assistant" || !Array.isArray(a.content)) break;
    const calls = a.content.filter(p => p.type === "tool-call");
    if (!calls.length || calls.length !== results.size) break;
    const pairs: Array<[string, string]> = [];
    for (const c of calls) {
      const result = results.get(c.toolCallId);
      if (!result || c.toolName !== result.name) return steps;
      results.delete(c.toolCallId);
      pairs.push([canonical([c.toolName, c.input]), result.value]);
    }
    pairs.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    steps.unshift({
      start: i, end, names: calls.map(c => c.toolName).sort().join("+"),
      key: canonical(pairs.map(([k]) => k)), result: pairs.map(([, v]) => v).join("\n"),
      removable: removable && a.content.every(p => p.type === "tool-call" || p.type === "reasoning" ||
        (p.type === "text" && !p.text.trim())),
    });
    end = i;
  }
  return steps;
}

// A cheap multiset overlap test. Approximate matches can request a review,
// never authorize dropping a changed measurement or other observation.
function similar(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 80) return false;
  const tokens = (s: string) => s.slice(0, 16384)
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?/g, " ")
    .match(/[\p{L}\p{N}_.-]+/gu) ?? [];
  const left = tokens(a), right = tokens(b);
  const counts = new Map<string, number>();
  for (const word of left) counts.set(word, (counts.get(word) ?? 0) + 1);
  let matches = 0;
  for (const word of right) {
    const n = counts.get(word) ?? 0;
    if (n > 0) { matches++; counts.set(word, n - 1); }
  }
  return matches > 0 && 2 * matches >= 0.9 * (left.length + right.length);
}

export function getDuplicateToolCallLoopInfo(stepNumber: number, messages: ModelMessage[]): IDuplicateToolCallLoopInfo {
  const none = { isLoopDetected: false, canonicalSignature: "", duplicateCount: 0, summaryString: "" };
  if (stepNumber < 1) return none;
  const steps = recentSteps(messages);
  for (let period = 1; period <= MAX_PERIOD; period++) {
    const count = period === 1 ? 3 : 2;
    if (steps.length < count * period) break;
    const cycle = steps.slice(-period);
    const previous = steps.slice(-period * count, -period);
    if (!previous.every((s, i) => s.key === cycle[i % period].key &&
        similar(s.result, cycle[i % period].result))) continue;
    // Rotation-independent identity prevents A/B and B/A resetting the budget.
    const keys = cycle.map(s => createHash("sha256").update(s.key).digest("hex"));
    const signature = keys.map((_, i) => [...keys.slice(i), ...keys.slice(0, i)].join(":")).sort()[0];
    const redundant: Array<[number, number]> = [];
    for (const [i, s] of previous.entries()) {
      if (s.removable && s.result === cycle[i % period].result) redundant.push([s.start, s.end]);
    }
    return {
      isLoopDetected: true, canonicalSignature: signature, duplicateCount: count, period,
      summaryString: count + "x(" + cycle.map(s => s.names).join(" -> ") + ")",
      redundant, lastCycleStart: cycle[0].start,
    };
  }
  return none;
}

export function recoverCycle(messages: ModelMessage[], loop: IDuplicateToolCallLoopInfo, advice: string): ModelMessage[] {
  const start = loop.lastCycleStart;
  if (start === undefined) return messages;
  const remove = loop.redundant ?? [];
  const prefix = messages.slice(0, start).filter((_, i) => !remove.some(([a, b]) => i >= a && i < b));
  // The retained calls have already run. Do not separate calls from results
  // or put advice into the role of a user, system or tool.
  return [...prefix, { role: "assistant", content: DUPLICATE_ADVICE_PREFIX +
    "Review detected " + loop.summaryString + ". Earlier duplicate steps folded: " + remove.length +
    ". The calls already ran. " + advice }, ...messages.slice(start)];
}
