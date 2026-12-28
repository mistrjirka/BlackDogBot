import { describe, expect, it } from "vitest";
import { generateText, Output, tool, type ModelMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import { recurringBlockedCommand, BLOCKED_COMMAND_ERROR, isRepeatedCommand, returnedToBlockedCommand, repeatedResult, resultAdvicePrefix, withLoopAdvice } from "../../src/utils/prepare-step.js";
import { CHECKPOINT_SCHEMA } from "../../src/utils/checkpoint-compaction.js";
import { BaseAgentBase } from "../../src/agent/base-agent.js";

const user: ModelMessage = { role: "user", content: "Check readings" };
const input = { code: "print(readings)" };
const output = { ok: true, display: "12", truncated: false };
function pair(id: string, name = "run_code", args: unknown = input, value: typeof output | Record<string, string | number | boolean> = output): ModelMessage[] {
  return [
    { role: "assistant", content: [{ type: "tool-call", toolName: name, toolCallId: id, input: args }] },
    { role: "tool", content: [{ type: "tool-result", toolName: name, toolCallId: id, output: { type: "json", value } }] },
  ];
}
const other = (id: string) => pair(id, "get_status");
const twice = [user, ...pair("a"), ...other("b"), ...pair("c")];
const three = [...twice, ...other("d"), ...pair("e")];

describe("recent successful results", () => {
  it("counts interleaved calls and resets on new results or a user turn", () => {
    expect(repeatedResult(three)).toEqual({ toolName: "run_code", count: 3 });
    expect(repeatedResult([...three, ...other("f")])).toBeNull();
    expect(repeatedResult([...three, ...other("f"), ...pair("g")])?.count).toBe(4);
    expect(repeatedResult([...twice, user, ...pair("f")])).toBeNull();
    expect(repeatedResult([...twice, ...pair("f", "run_code", input, { ...output, display: "13" })])).toBeNull();
    expect(repeatedResult([...twice, ...pair("f", "run_code", { code: "print(other)" })])).toBeNull();
    for (const change of [{ ok: false }, { truncated: true }, { display: "" }]) {
      expect(repeatedResult([...twice, ...pair("f", "run_code", input, { ...output, ...change })])).toBeNull();
    }
  });

  it("recognizes the previous intervention after the oldest match leaves the window", () => {
    const history = [user, ...pair("a"), ...other("b"), ...other("c"), ...pair("d"),
      ...other("e"), ...other("f"), ...pair("g")];
    const advised = withLoopAdvice(history, resultAdvicePrefix("run_code") + "3 times");
    const next = [...advised, ...other("h"), ...other("i")];
    expect(repeatedResult([...next, ...pair("j")])).toMatchObject({ count: 3, advised: true });
    expect(repeatedResult([...next, ...pair("j", "run_code", input, { ...output, display: "new" })])).toBeNull();
    expect(repeatedResult([...next, user, ...pair("j")])).toBeNull();
  });

  it("includes the eighth call but excludes the ninth", () => {
    const eight = [...twice, ...["d","e","f","g"].flatMap(other), ...pair("h")];
    expect(repeatedResult(eight)?.count).toBe(3);
    expect(repeatedResult([...eight.slice(0,-2), ...other("i"), ...pair("h")])).toBeNull();
  });

  it("compares command output independently of duration and exempts status checks", () => {
    function calls(command: string) {
      return ["1","2","3"].flatMap(id => [...other("other"+id), ...pair(id, "run_cmd",
        { command, timeout: Number(id) }, { exitCode: 0, stdout: "unchanged", durationMs: Number(id) })]);
    }
    expect(repeatedResult(calls("rtl_433 -R help"))?.count).toBe(3);
    expect(repeatedResult(calls("systemctl status receiver"))).toBeNull();
    expect(repeatedResult(calls("curl http://localhost/status"))).toBeNull();
    expect(repeatedResult(["1","2","3"].flatMap(other))).toBeNull();
  });

  it("detects rolling timestamped listings without hiding new labels or measurements", () => {
    const listing = (id: string, labels: string[], command = "curl /events") =>
      pair(id, "run_cmd", { command }, { exitCode: 0, stdout: labels.map((label, i) =>
        `2026-12-28T23:0${id}:0${i}.123456+00:00 ${label}`).join("\r\n") });
    const first = [user, ...listing("1", ["Alpha", "Beta-2", "Alpha"]), ...other("a"),
      ...listing("2", ["Beta-2", "Alpha", "Beta-2"]), ...other("b")];
    const third = [...first, ...listing("3", ["Alpha", "Beta-2", "Alpha"])];
    expect(repeatedResult(third)?.count).toBe(3);
    const advised = withLoopAdvice(third, resultAdvicePrefix("run_cmd") + "3 times");
    expect(repeatedResult([...advised, ...other("c"), ...listing("4", ["Beta-2", "Alpha"])])?.advised).toBe(true);
    expect(repeatedResult([...first, ...listing("3", ["Alpha", "Beta-2", "Gamma"])])).toBeNull();
    expect(repeatedResult([...first, ...listing("3", ["Beta-2", "Alpha"], "curl /other")])).toBeNull();
    for (const labels of [["12", "13"], ["Alpha 12", "Beta-2 13"], ["Alpha", "error: offline"]]) {
      expect(repeatedResult(["1", "2", "3"].flatMap(id => listing(id, labels)))).toBeNull();
    }
  });

  it("redirects a blocked third attempt even when a live feed changes", () => {
    const query = { command: "curl /events" };
    const read = (id: string, args = query) => pair(id, "run_cmd", args, { exitCode: 0, stdout: id });
    const blocked = (id: string, args = query) => pair(id, "run_cmd", args, { error: BLOCKED_COMMAND_ERROR });
    const history = [user, ...read("a"), ...other("b"), ...read("c")];
    const retry = [...history, ...blocked("d")];
    expect(recurringBlockedCommand(history)).toBe(false);
    expect(recurringBlockedCommand(retry)).toBe(true);
    expect(recurringBlockedCommand([...history, user, ...blocked("d")])).toBe(false);
    expect(recurringBlockedCommand([...history, ...blocked("d", { command: "curl /other" })])).toBe(false);
    expect(recurringBlockedCommand([user, ...read("a"), ...blocked("b")])).toBe(false);
    const poll = { command: "systemctl status receiver" };
    expect(recurringBlockedCommand([user, ...read("a", poll), ...read("b", poll), ...blocked("c", poll)])).toBe(false);
    const advised = [...withLoopAdvice(retry, "change source"), ...other("e")];
    expect(isRepeatedCommand(query, advised)).toBe(true);
    expect(isRepeatedCommand({ command: "curl /other" }, advised)).toBe(false);
    expect(returnedToBlockedCommand([...advised, ...blocked("f")])).toBe(true);
  });

  it("removes the repeating tool for one step, restores it, then ends a recurrence", async () => {
    const available: string[][] = [];
    const model = new MockLanguageModelV4({ doGenerate: async opts => {
      available.push((opts.tools ?? []).map(t => t.name));
      const name = ["get_status", "run_code"][available.length-1];
      return {
        content: name ? [{ type: "tool-call" as const, toolName: name, toolCallId: "t"+available.length, input: JSON.stringify(input) }]
          : [{ type: "text" as const, text: "done" }],
        finishReason: name ? { unified: "tool-calls" as const, raw: "tool_calls" } : { unified: "stop" as const, raw: "stop" },
        usage: { inputTokens: { total: 200 }, outputTokens: { total: 10 } }, warnings: [],
      };
    } });
    class Agent extends BaseAgentBase {
      constructor() {
        super({ maxSteps: 4, contextWindow: 32000 });
        const stub = tool({ inputSchema: z.object({ code: z.string() }), execute: async () => output });
        this._buildAgent(model, "Check readings", { run_code: stub, get_status: stub });
      }
      run() { return this._agent!.generate({ messages: three }); }
    }
    await new Agent().run();
    expect(available).toEqual([["get_status"], ["run_code", "get_status"], []]);
  });
});

describe("checkpoint validation", () => {
  const valid = { goal: "g", currentState: "s", completed: [], remaining: [], blockers: [],
    doNotRepeat: [], artifacts: [], visualContext: "", nextStep: "n" };
  it("accepts wrapped instances in the SDK without advertising a wrapped schema", async () => {
    const model = new MockLanguageModelV4({ doGenerate: async opts => {
      expect(opts.responseFormat).toMatchObject({ type: "json", schema: { properties: { goal: { type: "string" } } } });
      return { content: [{ type: "text", text: JSON.stringify({ type: "object", properties: valid }) }],
        finishReason: { unified: "stop", raw: "stop" }, usage: { inputTokens: { total: 20 }, outputTokens: { total: 40 } }, warnings: [] };
    } });
    const result = await generateText({ model, prompt: "summarize", output: Output.object({ schema: CHECKPOINT_SCHEMA }) });
    expect(result.output).toEqual(valid);
    expect(CHECKPOINT_SCHEMA.parse(valid)).toEqual(valid);
    for (const properties of [{}, { ...valid, goal: { type: "string" } }, { ...valid, remaining: [1] }]) {
      expect(CHECKPOINT_SCHEMA.safeParse({ type: "object", properties }).success).toBe(false);
    }
  });
});
