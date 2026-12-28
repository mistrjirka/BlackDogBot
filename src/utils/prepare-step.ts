import type { ModelMessage } from "ai";


//#region Constants

/**
 * How many consecutive identical non-think tool-call steps are required
 * before we treat the sequence as a likely loop.
 */
const DUPLICATE_CONSECUTIVE_STEPS: number = 3;
export const DUPLICATE_ADVICE_PREFIX = "[Automated suggestion, not a user instruction] ";
export const BLOCKED_COMMAND_ERROR = "Duplicate command blocked before execution. Use the previous result. Choose a different diagnostic or report what remains unknown.";

function isAdvice(message: ModelMessage): boolean {
  return message.role === "assistant" && typeof message.content === "string" &&
    message.content.startsWith(DUPLICATE_ADVICE_PREFIX);
}

// Remove only trailing synthetic advice and blocked command pairs. Preserve
// real results, including side effects of any other tools in a parallel step.
export function beforeBlockedCommands(messages: ModelMessage[]): ModelMessage[] {
  let end = messages.length;
  while (end > 0) {
    const result = messages[end - 1];
    if (isAdvice(result)) {
      --end;
      continue;
    }
    const call = messages[end - 2];
    if (result.role !== "tool" || result.content.length !== 1 ||
        call?.role !== "assistant" || !Array.isArray(call.content)) break;
    const part = result.content[0];
    if (part.type !== "tool-result" || part.toolName !== "run_cmd" || part.output.type !== "json") break;
    const value = part.output.value;
    if (!value || typeof value !== "object" || !("error" in value) || value.error !== BLOCKED_COMMAND_ERROR) break;
    const calls = call.content.filter(p => p.type === "tool-call");
    if (calls.length !== 1 || calls[0].toolCallId !== part.toolCallId) break;
    end -= 2;
  }
  return messages.slice(0, end);
}

/**
 * Tool calls that are idempotent status polls or reads. Repeating them with
 * identical arguments is a designed pattern (e.g. polling get_cmd_status /
 * wait_for_cmd for a long-running command), not a stuck loop — steps made up
 * exclusively of these calls are exempt from duplicate-loop detection.
 */
const LOOP_EXEMPT_TOOL_PREFIXES: string[] = ["get_", "list_"];
const LOOP_EXEMPT_TOOLS: ReadonlySet<string> = new Set(["wait_for_cmd"]);

//#endregion Constants

//#region Public functions

// A rationale is not part of a command. Normalize the SDK defaults before
// comparing calls, including messages restored from an older session.
function commandKey(input: unknown): string | null {
  if (!input || typeof input !== "object" || !("command" in input) || typeof input.command !== "string") {
    return null;
  }
  return JSON.stringify([
    input.command,
    "cwd" in input ? input.cwd : "~/.blackdogbot",
    "mode" in input ? input.mode : "foreground",
  ]);
}

const RESULT_WINDOW = 8;
const RESULT_THRESHOLD = 3;

interface RepeatedResult {
  toolName: "run_cmd" | "run_code";
  count: number;
  advised?: boolean;
}

export function resultAdvicePrefix(name: string): string {
  return DUPLICATE_ADVICE_PREFIX + name + " returned equivalent results ";
}

// A rolling event listing can refresh timestamps, order and frequencies
// without surfacing a new event type. Only fold rows consisting entirely
// of an ISO timestamp and one label. Keep measurements and free text exact.
function commandOutputKey(stdout: string): string | string[] {
  const rows = stdout.trim().split(/\r?\n/);
  if (rows.length < 2) return stdout;
  const labels = new Set<string>();
  for (const row of rows) {
    const event = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\s+([A-Za-z][\w.-]*)$/.exec(row);
    if (!event) return stdout;
    labels.add(event[1]);
  }
  return [...labels].sort();
}

function resultKey(name: string, input: unknown, output: unknown): string | null {
  if (!input || typeof input !== "object" || !output || typeof output !== "object") return null;
  if (name === "run_code" && "code" in input && typeof input.code === "string" &&
      "ok" in output && output.ok === true && "display" in output &&
      typeof output.display === "string" && output.display.trim() &&
      !("truncated" in output && output.truncated)) {
    return JSON.stringify([name, input.code, "maxOutputChars" in input ? input.maxOutputChars : null, output.display]);
  }
  if (name === "run_cmd" && "command" in input && typeof input.command === "string" &&
      "exitCode" in output && output.exitCode === 0 && "stdout" in output &&
      typeof output.stdout === "string" && output.stdout.trim() &&
      !("timedOut" in output && output.timedOut) && !("truncated" in output && output.truncated)) {
    // Exclude common status checks. Native get/list/wait tools never enter this path.
    if (/\b(?:status|is-active|pgrep|poll|watch|wait|sleep|tail|ps)\b/i.test(input.command)) return null;
    return JSON.stringify([name, commandKey(input), commandOutputKey(output.stdout), "stderr" in output ? output.stderr : ""]);
  }
  return null;
}

// Count actual calls, including other tools between matches. Only a new
// result can trigger intervention. A previous loop must not block new work.
export function repeatedResult(messages: ModelMessage[]): RepeatedResult | null {
  const outputs = new Map<string, { name: string; value: unknown }>();
  const counts = new Map<string, number>();
  const current = new Map<string, RepeatedResult["toolName"]>();
  const advised = new Set<string>();
  let newest = true;
  let remaining = RESULT_WINDOW;
  for (let i = messages.length - 1; i >= 0 && remaining > 0; --i) {
    const m = messages[i];
    if (m.role === "user") break;
    if (m.role === "tool") {
      for (const part of m.content) {
        if (part.type === "tool-result" && part.output.type === "json") {
          outputs.set(part.toolCallId, { name: part.toolName, value: part.output.value });
        }
      }
    }
    if (m.role !== "assistant" || isAdvice(m)) continue;
    if (!Array.isArray(m.content)) break;
    const calls = m.content.filter(part => part.type === "tool-call");
    if (!calls.length) break;
    for (const call of calls.reverse()) {
      if (remaining-- <= 0) break;
      const output = outputs.get(call.toolCallId);
      outputs.delete(call.toolCallId);
      const name = call.toolName;
      if (!output || output.name !== name || (name !== "run_cmd" && name !== "run_code")) continue;
      const key = resultKey(name, call.input, output.value);
      if (!key) continue;
      if (newest) current.set(key, name);
      if (!current.has(key)) continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
      // The marker precedes the call that triggered the intervention. A
      // three-step cycle never fits four full occurrences into eight calls.
      const prior = messages[i - 1];
      if (!newest && prior?.role === "assistant" && typeof prior.content === "string" &&
          prior.content.startsWith(resultAdvicePrefix(name))) advised.add(key);
    }
    if (!current.size) return null;
    newest = false;
  }
  let match: RepeatedResult | null = null;
  for (const [key, toolName] of current) {
    const count = counts.get(key) ?? 0;
    if (count < RESULT_THRESHOLD && !advised.has(key)) continue;
    if (advised.has(key)) return { toolName, count, advised: true };
    if (count > (match?.count ?? 0)) match = { toolName, count };
  }
  return match;
}

function signatureArgs(name: string, input: unknown): string {
  return (name === "run_cmd" ? commandKey(input) : null) ?? _toCanonicalJson(input);
}

// A short detour does not reset a command that has already triggered advice.
// Match tool call IDs, never the text inside stdout from another command.
function wasAdvised(key: string, messages: ModelMessage[]): boolean {
  const advised = new Set<string>();
  let steps = 0;
  for (let i = messages.length - 1; i >= 0 && steps < 8; --i) {
    const message = messages[i];
    if (message.role === "user") break;
    if (message.role === "tool") {
      for (const part of message.content) {
        if (part.type !== "tool-result" || part.toolName !== "run_cmd" || part.output.type !== "json") continue;
        const value = part.output.value;
        if (value && typeof value === "object" && "error" in value && value.error === BLOCKED_COMMAND_ERROR &&
            "recoveryAdvice" in value) advised.add(part.toolCallId);
      }
    }
    if (message.role === "assistant" && Array.isArray(message.content)) {
      ++steps;
      if (message.content.some(part => part.type === "tool-call" && advised.has(part.toolCallId) &&
          commandKey(part.input) === key)) return true;
    }
  }
  return false;
}

function blockedCommandKey(messages: ModelMessage[]): string | null {
  const last = messages.at(-1);
  const call = messages.at(-2);
  if (last?.role !== "tool" || call?.role !== "assistant" || !Array.isArray(call.content)) return null;
  const calls = call.content.filter(part => part.type === "tool-call");
  if (calls.length !== 1 || calls[0].toolName !== "run_cmd") return null;
  const key = commandKey(calls[0].input);
  return last.content.some(part => part.type === "tool-result" && part.toolCallId === calls[0].toolCallId &&
    part.output.type === "json" && !!part.output.value && typeof part.output.value === "object" &&
    "error" in part.output.value && part.output.value.error === BLOCKED_COMMAND_ERROR) ? key : null;
}

export function returnedToBlockedCommand(messages: ModelMessage[]): boolean {
  const key = blockedCommandKey(messages);
  return !!key && wasAdvised(key, messages.slice(0, -2));
}

// A blocked retry after two successful runs is a separate signal from
// identical output. Live feeds can change on every read. Only intervene
// after the executor has already refused a duplicate, never on a new result.
export function recurringBlockedCommand(messages: ModelMessage[]): boolean {
  const key = blockedCommandKey(messages);
  if (!key) return false;
  const results = new Map<string, unknown>();
  let remaining = RESULT_WINDOW - 1;
  let successes = 0;
  for (let i = messages.length - 3; i >= 0 && remaining > 0; --i) {
    const m = messages[i];
    if (m.role === "user") break;
    if (m.role === "tool") {
      for (const part of m.content) {
        if (part.type === "tool-result" && part.toolName === "run_cmd" && part.output.type === "json") {
          results.set(part.toolCallId, part.output.value);
        }
      }
    }
    if (m.role !== "assistant" || isAdvice(m)) continue;
    if (!Array.isArray(m.content)) break;
    for (const call of m.content.filter(p => p.type === "tool-call").reverse()) {
      if (remaining-- <= 0) break;
      if (call.toolName !== "run_cmd" || commandKey(call.input) !== key) continue;
      const value = results.get(call.toolCallId);
      results.delete(call.toolCallId);
      if (resultKey(call.toolName, call.input, value) && ++successes >= 2) return true;
    }
  }
  return false;
}

export function latestUserTask(messages: ModelMessage[]): string {
  const user = [...messages].reverse().find(message => message.role === "user");
  return (typeof user?.content === "string" ? user.content :
    user?.content.find(part => part.type === "text")?.text ?? "").slice(-2048);
}

// A trailing assistant message is an assistant prefill on some servers. Attach
// recovery context to our own refusal, without changing actual command output.
export function withLoopAdvice(messages: ModelMessage[], recommendation: string): ModelMessage[] {
  const last = messages.at(-1);
  if (last?.role === "tool") {
    const currentTask = latestUserTask(messages);
    const content = [...last.content];
    for (const [i, part] of content.entries()) {
      if (part.type !== "tool-result" || part.toolName !== "run_cmd" || part.output.type !== "json") continue;
      const value = part.output.value;
      if (!value || typeof value !== "object" || !("error" in value) || value.error !== BLOCKED_COMMAND_ERROR) continue;
      content[i] = { ...part, output: { type: "json", value: { ...value, recoveryAdvice: recommendation, currentTask } } };
      return [...messages.slice(0, -1), { ...last, content }];
    }
  }
  // For other tools keep the last call and its real result together.
  let index = messages.length - 1;
  while (index >= 0 && messages[index].role !== "assistant") --index;
  if (index < 0) return messages;
  return [...messages.slice(0, index), { role: "assistant", content: recommendation }, ...messages.slice(index)];
}

// Compare only consecutive commands within this user turn. A think step does
// not change the outside world. A different operation or new user request can.
export function isRepeatedCommand(input: unknown, messages: ModelMessage[]): boolean {
  const key = commandKey(input);
  if (!key) return false;
  if (wasAdvised(key, messages)) return true;
  let attempts = 0;
  const successful = new Set<string>();
  for (let i = messages.length - 1; i >= 0; --i) {
    const message = messages[i];
    if (message.role === "user") break;
    if (message.role === "tool") {
      for (const part of message.content) {
        if (part.type !== "tool-result" || part.toolName !== "run_cmd" || part.output.type !== "json") continue;
        const value = part.output.value;
        if (value && typeof value === "object" && "exitCode" in value && value.exitCode === 0) {
          successful.add(part.toolCallId);
        }
      }
    }
    if (message.role !== "assistant") continue;
    if (!Array.isArray(message.content)) {
      if (isAdvice(message)) continue;
      break;
    }
    const calls = message.content.filter(part => part.type === "tool-call");
    if (calls.length === 0) break;
    const previous = calls.find(part => part.toolName === "run_cmd" && commandKey(part.input) === key);
    if (!previous) {
      if (calls.every(part => part.toolName === "think")) continue;
      break;
    }
    // Permit one retry if the first attempt failed or the result was truncated.
    if (successful.has(previous.toolCallId) || ++attempts >= 2) return true;
  }
  return false;
}

/**
 * Structured information about a detected duplicate tool call loop.
 */
export interface IDuplicateToolCallLoopInfo {
  /** Whether a duplicate loop is currently detected. */
  isLoopDetected: boolean;
  /** Canonical signature of the repeated tool call(s). */
  canonicalSignature: string;
  /** Number of consecutive duplicate steps detected. */
  duplicateCount: number;
  /** Human-readable summary string for the loop. */
  summaryString: string;
}

/**
 * Returns structured information about any duplicate tool call loop detected
 * at the current step.
 *
 * @param stepNumber - The current step number (1-based).
 * @param messages - The full message history.
 * @returns Object with loop detection details including canonical signature,
 *          duplicate count, and a summary string suitable for logging/debugging.
 */
export function getDuplicateToolCallLoopInfo(
  stepNumber: number,
  messages: ModelMessage[],
): IDuplicateToolCallLoopInfo {
  if (stepNumber < DUPLICATE_CONSECUTIVE_STEPS - 1) {
    return {
      isLoopDetected: false,
      canonicalSignature: "",
      duplicateCount: 0,
      summaryString: "",
    };
  }

  if (_lastAssistantStepIsThink(messages)) {
    return {
      isLoopDetected: false,
      canonicalSignature: "",
      duplicateCount: 0,
      summaryString: "",
    };
  }

  const steps: IToolStepWithIndex[] = _extractLastNonThinkStepsWithIndices(
    messages,
    DUPLICATE_CONSECUTIVE_STEPS,
  );

  if (steps.length < DUPLICATE_CONSECUTIVE_STEPS) {
    return {
      isLoopDetected: false,
      canonicalSignature: "",
      duplicateCount: 0,
      summaryString: "",
    };
  }

  // Idempotent poll/read steps (get_*/list_*/wait_for_cmd) are exempt: a loop
  // requires identical steps, so if the oldest candidate step is exempt, all
  // identical ones are as well.
  if (_isLoopExemptStep(steps[0].signatures)) {
    return {
      isLoopDetected: false,
      canonicalSignature: "",
      duplicateCount: 0,
      summaryString: "",
    };
  }

  for (let i: number = 1; i < steps.length; i++) {
    if (!_areAssistantMessagesConsecutive(messages, steps[i - 1].index, steps[i].index)) {
      return {
        isLoopDetected: false,
        canonicalSignature: "",
        duplicateCount: 0,
        summaryString: "",
      };
    }
  }

  const base: IToolCallSignature[] = steps[0].signatures;
  for (let i: number = 1; i < steps.length; i++) {
    if (!_areToolStepsIdenticalUnordered(base, steps[i].signatures)) {
      return {
        isLoopDetected: false,
        canonicalSignature: "",
        duplicateCount: 0,
        summaryString: "",
      };
    }
  }

  const canonicalSignature: string = _canonicalSignatureFromSignatures(base);
  const duplicateCount: number = _countConsecutiveDuplicateSteps(messages, base);
  const summaryString: string = _formatLoopSummary(base, duplicateCount);

  return {
    isLoopDetected: true,
    canonicalSignature,
    duplicateCount,
    summaryString,
  };
}

//#endregion Public functions

//#region Private types

/** Compact representation of a tool call for comparison purposes. */
interface IToolCallSignature {
  toolName: string;
  argsJson: string;
}

/** Tool step with original message index for consecutiveness checking. */
interface IToolStepWithIndex {
  index: number;
  signatures: IToolCallSignature[];
}

//#endregion Private types

//#region Private functions

/**
 * Checks whether the most recent assistant message is a think tool call.
 * Used to avoid re-triggering duplicate detection right after a forced think
 * intervention — the model should get a free step to make a different choice.
 */
function _lastAssistantStepIsThink(messages: ModelMessage[]): boolean {
  for (let i: number = messages.length - 1; i >= 0; i--) {
    const msg: ModelMessage = messages[i];

    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (
          typeof part === "object" &&
          part !== null &&
          "type" in part &&
          (part as { type: string }).type === "tool-call" &&
          "toolName" in part &&
          (part as { toolName: string }).toolName === "think"
        ) {
          return true;
        }
      }

      // Found the most recent assistant message but it's not think
      return false;
    }
  }

  return false;
}

/**
 * Checks whether a tool-call step consists exclusively of idempotent poll/read
 * calls (tools named get_* or list_*, plus wait_for_cmd) that are safe to
 * repeat with identical arguments by design.
 */
function _isLoopExemptStep(signatures: IToolCallSignature[]): boolean {
  if (signatures.length === 0) {
    return false;
  }

  return signatures.every((signature: IToolCallSignature): boolean =>
    LOOP_EXEMPT_TOOL_PREFIXES.some((prefix: string): boolean => signature.toolName.startsWith(prefix)) ||
    LOOP_EXEMPT_TOOLS.has(signature.toolName),
  );
}

/**
 * Extracts the last N non-think tool-call steps from messages, along with
 * their original indices in the messages array.
 *
 * Returns an array of tool step objects with indices, ordered from oldest to
 * newest (i.e., index 0 = earlier step, index N-1 = most recent step).
 */
function _extractLastNonThinkStepsWithIndices(
  messages: ModelMessage[],
  n: number,
): IToolStepWithIndex[] {
  const steps: IToolStepWithIndex[] = [];

  for (let i: number = messages.length - 1; i >= 0 && steps.length < n; i--) {
    const msg: ModelMessage = messages[i];

    if (msg.role !== "assistant" || !Array.isArray(msg.content)) {
      continue;
    }

    const signatures: IToolCallSignature[] = [];

    for (const part of msg.content) {
      if (
        typeof part === "object" &&
        part !== null &&
        "type" in part &&
        (part as { type: string }).type === "tool-call" &&
        "toolName" in part &&
        (part as { toolName: string }).toolName !== "think"
      ) {
        const toolName: string = (part as { toolName: string }).toolName;
        const args: unknown = "args" in part ? (part as { args: unknown }).args :
                               "input" in part ? (part as { input: unknown }).input : {};

        const argsJson: string = signatureArgs(toolName, args);

        signatures.push({ toolName, argsJson });
      }
    }

    // Only count steps with at least one non-think tool call
    if (signatures.length > 0) {
      steps.push({ index: i, signatures });
    }
  }

  // Reverse so oldest is first: [previousStep, currentStep]
  return steps.reverse();
}

/**
 * Checks if two assistant message indices are consecutive in the messages array.
 * Consecutive means there are no other assistant messages between them.
 */
function _areAssistantMessagesConsecutive(
  messages: ModelMessage[],
  prevIndex: number,
  currIndex: number,
): boolean {
  for (let i: number = prevIndex + 1; i < currIndex; i++) {
    if (isAdvice(messages[i])) continue;
    if (messages[i].role === "assistant" || messages[i].role === "user") {
      // Found another assistant message between them
      return false;
    }
  }
  return true;
}

/**
 * Compares two tool-call steps for equality, ignoring the order of tool calls.
 * Steps are identical if they have the same set of tool calls (same names and args).
 */
function _areToolStepsIdenticalUnordered(
  stepA: IToolCallSignature[],
  stepB: IToolCallSignature[],
): boolean {
  // Check count
  if (stepA.length !== stepB.length) {
    return false;
  }

  // Sort by full signature for order-independent comparison.
  const signatureKey = (signature: IToolCallSignature): string =>
    `${signature.toolName}\u0000${signature.argsJson}`;
  const sortedA = [...stepA].sort((a, b) => signatureKey(a).localeCompare(signatureKey(b)));
  const sortedB = [...stepB].sort((a, b) => signatureKey(a).localeCompare(signatureKey(b)));

  // Compare each tool call
  for (let i: number = 0; i < sortedA.length; i++) {
    if (sortedA[i].toolName !== sortedB[i].toolName || sortedA[i].argsJson !== sortedB[i].argsJson) {
      return false;
    }
  }

  return true;
}

function _toCanonicalJson(value: unknown): string {
  try {
    return JSON.stringify(_canonicalizeValue(value));
  } catch {
    return String(value);
  }
}

function _canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item: unknown): unknown => _canonicalizeValue(item));
  }

  if (typeof value === "object" && value !== null) {
    const obj: Record<string, unknown> = value as Record<string, unknown>;
    const keys: string[] = Object.keys(obj).sort();
    const canonical: Record<string, unknown> = {};

    for (const key of keys) {
      canonical[key] = _canonicalizeValue(obj[key]);
    }

    return canonical;
  }

  return value;
}

function _canonicalSignatureFromSignatures(signatures: IToolCallSignature[]): string {
  const sorted: IToolCallSignature[] = [...signatures].sort((a, b) => {
    const keyA: string = `${a.toolName}\u0000${a.argsJson}`;
    const keyB: string = `${b.toolName}\u0000${b.argsJson}`;
    return keyA.localeCompare(keyB);
  });

  return sorted
    .map((s: IToolCallSignature): string => `${s.toolName}(${s.argsJson})`)
    .join("|");
}

function _formatLoopSummary(signatures: IToolCallSignature[], count: number): string {
  const details: string = signatures
    .map((s: IToolCallSignature): string => `${s.toolName}(${s.argsJson})`)
    .join("; ");

  return `${count}x(${details})`;
}

function _countConsecutiveDuplicateSteps(
  messages: ModelMessage[],
  signatureBase: IToolCallSignature[],
): number {
  let count: number = 0;
  const reversedMessages: ModelMessage[] = [...messages].reverse();

  for (const message of reversedMessages) {
    if (message.role === "user") break;
    if (message.role !== "assistant" || !Array.isArray(message.content)) {
      continue;
    }

    const signatures: IToolCallSignature[] = [];
    let hasAssistantToolCall: boolean = false;

    for (const part of message.content) {
      if (
        typeof part === "object" &&
        part !== null &&
        "type" in part &&
        (part as { type: string }).type === "tool-call"
      ) {
        hasAssistantToolCall = true;

        if (!("toolName" in part)) {
          continue;
        }

        const toolName: string = (part as { toolName: string }).toolName;
        if (toolName === "think") {
          return count;
        }

        const args: unknown =
          "args" in part ? (part as { args: unknown }).args :
          "input" in part ? (part as { input: unknown }).input :
          {};

        signatures.push({ toolName, argsJson: signatureArgs(toolName, args) });
      }
    }

    // Assistant step with no tool call (e.g. text) breaks the duplicate streak.
    if (!hasAssistantToolCall) {
      return count;
    }

    // Assistant step that only contained think should not be counted and breaks streak.
    if (signatures.length === 0) {
      return count;
    }

    if (!_areToolStepsIdenticalUnordered(signatureBase, signatures)) {
      return count;
    }

    count++;
  }

  return count;
}

//#endregion Private functions
