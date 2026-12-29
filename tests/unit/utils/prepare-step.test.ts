import { describe, expect, it } from "vitest";
import type { ModelMessage } from "ai";
import { getDuplicateToolCallLoopInfo as detect, recoverCycle } from "../../../src/utils/prepare-step.js";

const user: ModelMessage = { role: "user", content: "Check progress" };
function pair(id: string, name = "lookup", value = "pending", input: unknown = {}): ModelMessage[] {
  return [
    { role: "assistant", content: [{ type: "tool-call", toolName: name, toolCallId: id, input }] },
    { role: "tool", content: [{ type: "tool-result", toolName: name, toolCallId: id,
      output: { type: "json", value: { result: value, durationMs: Number(id) } } }] },
  ];
}
const repeat = (names: string[]) => [user, ...names.flatMap((name, i) => pair(String(i), name))];
describe("progress review candidates", () => {
  it("requires completed calls from this turn", () => {
    const two = repeat(["a", "a"]);
    for (const suffix of [[], [user, ...pair("3", "a")], [pair("3", "a")[0]],
      [pair("3", "a")[0], pair("4", "a")[1]], [pair("3", "b")[0], pair("3", "a")[1]]]) {
      expect(detect(3, [...two, ...suffix]).isLoopDetected).toBe(false);
    }
    expect(detect(0, repeat(["a","a","a"])).isLoopDetected).toBe(false);
  });

  it.each(["list_files", "wait_for_cmd", "get_status", "run_cmd", "any_plugin"])(
    "can ask for review of %s without deciding the verdict", name => {
      const m = repeat([name, name, name]);
      expect(detect(3, m)).toMatchObject({ isLoopDetected: true, duplicateCount: 3, period: 1 });
    });

  it("compares nested arguments independently of property order", () => {
    const two = [user,...pair("1","a","ok",{q:{a:1,b:2}}), ...pair("2","a","ok",{q:{b:2,a:1}})];
    expect(detect(3, [...two, ...pair("3","a","ok",{q:{a:1,b:2}})]).isLoopDetected).toBe(true);
    expect(detect(3, [...two, ...pair("3","a","ok",{q:{a:1,b:3}})]).isLoopDetected).toBe(false);
  });

  it.each([2,3,4])("detects a cycle of length %i and retains its latest results", period => {
    const names = ["a","b","c","d"].slice(0,period);
    const m = repeat([...names,...names]);
    const loop = detect(period*2, m);
    expect(loop.period).toBe(period);
    const rotated = repeat([...names.slice(1), ...names, names[0]]);
    expect(detect(period*2, rotated).canonicalSignature).toBe(loop.canonicalSignature);
    const compact = recoverCycle(m,loop,"change approach");
    expect(compact[0]).toBe(user);
    expect(compact[1].content).toContain("change approach");
    expect(compact.slice(2)).toEqual(m.slice(-period*2));
    expect(detect(period*2, compact).isLoopDetected).toBe(false);
  });

  it("keeps all changed observations including small numeric changes", () => {
    const m = [user, ...[1,2,3].flatMap(n => pair(String(n), "lookup", "job progress ".repeat(20)+n))];
    const loop = detect(3,m);
    expect(loop.isLoopDetected).toBe(true);
    expect(loop.redundant).toEqual([]);
    expect(recoverCycle(m,loop,"verify").filter(x=>x.role==="tool")).toEqual(m.filter(x=>x.role==="tool"));
  });

  it("does not collapse a turn containing assistant text", () => {
    const m = repeat(["a","a","a"]);
    const first = m[1];
    if (first.role === "assistant" && Array.isArray(first.content)) first.content.unshift({type:"text",text:"Evidence"});
    expect(recoverCycle(m, detect(3,m), "other")).toContain(first);
  });

  it("keeps parallel call-result pairs together regardless of order", () => {
    const m: ModelMessage[] = [user];
    for (const i of [1,2,3]) {
      const tasks = i === 2 ? ["get_x","write"] : ["write","get_x"];
      m.push({role:"assistant",content:tasks.map(toolName=>({type:"tool-call",toolName,toolCallId:toolName+i,input:{}}))},
        {role:"tool",content:tasks.reverse().map(toolName=>({type:"tool-result",toolName,toolCallId:toolName+i,output:{type:"text",value:toolName}}))});
    }
    const loop = detect(3,m);
    expect(loop.isLoopDetected).toBe(true);
    expect(recoverCycle(m,loop,"other").slice(2)).toEqual(m.slice(-2));
  });

  it("allows unrelated work, edits and verification before a repeat", () => {
    expect(detect(5,repeat(["read","edit","read","restart","read"])).isLoopDetected).toBe(false);
    expect(detect(3,[user,...pair("1"),...pair("2"),...pair("3","lookup","ready")]).isLoopDetected).toBe(false);
  });
});
