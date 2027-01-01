import { describe, expect, it } from "vitest";
import { TaskProgress } from "../../src/utils/task-progress.js";

describe("run_timed progress", () => {
  it("isolates chats, preserves parallel traces and clears interrupted runs", async () => {
    const chat = new TaskProgress();
    const other = new TaskProgress();
    const trace = { step: 7, name: "run_code", input: { private: true }, output: "private", isError: false };
    const done = await chat.run(() => TaskProgress.collect(async collector => {
      await Promise.resolve();
      collector.addTrace(trace);
      await other.run(() => TaskProgress.collect(async () => {
        expect(other.latest()).toEqual([undefined]);
        expect(chat.latest()).toEqual([{ step: 7, name: "run_code" }]);
      }));
      await expect(TaskProgress.collect(async () => {
        expect(chat.latest()).toHaveLength(2);
        throw new Error("cancelled");
      })).rejects.toThrow("cancelled");
      expect(chat.latest()).toHaveLength(1);
      return "done";
    }));
    expect(done).toEqual({ result: "done", traces: [trace] });
    expect(chat.latest()).toEqual([]);
    expect(other.latest()).toEqual([]);
  });
});
