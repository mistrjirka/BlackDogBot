import { afterEach, describe, expect, it, vi } from "vitest";
import { generateText } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { ExperienceStore } from "../../src/services/experience.js";
import {
  cancelLearning, extractNotes, learnWhenIdle, recallContext, taskCatalog, withRecall,
} from "../../src/agent/experience.js";

const fact = { kind: "fact", topic: "sky location", text: "I observe from Hillford." } as const;
const method = { kind: "method", topic: "sky table", text: "Pair the evening with the next morning." } as const;
const experience = { kind: "experience", topic: "sky preview", text: "Partial previews missed the time column." } as const;
const turn = { request: fact.text, answer: "The table is grouped.", tools: ["run_code"], failures: ["inspect_variable"] };
const reply = (text: string) => new MockLanguageModelV4({
  doGenerate: async () => ({
    content: [{ type: "text", text }], finishReason: { unified: "stop", raw: "stop" },
    usage: { inputTokens: { total: 40 }, outputTokens: { total: 12 } }, warnings: [],
  }),
});
afterEach(() => {
  cancelLearning();
  vi.useRealTimers();
});

describe("experience", () => {
  it("retrieves a task after clearing a chat without exposing raw instructions", () => {
    const tasks = Array.from({ length: 14 }, (_, i) => ({
      taskId: "id-" + i, name: "Report " + i, description: "placeholder", enabled: true,
    }));
    tasks.push({ taskId: "astro", name: "Astronomy weather", description: "private details", enabled: true });
    const data = taskCatalog("astro weather", tasks);
    expect(data).toContain('"taskId":"astro"');
    expect(data).not.toContain("private details");
    expect(data).not.toContain('"id-13"');
    tasks.at(-1)!.enabled = false;
    expect(taskCatalog("astro weather", tasks)).not.toContain('"taskId":"astro"');
    expect(taskCatalog("test", [])).toBe("");
  });

  it("remembers a correction across restarts without sharing learned notes", () => {
    const store = new ExperienceStore("telegram", "one");
    store.save([fact, method, experience]);
    const id = store.read().notes.find(note => note.kind === "fact")!.id;
    store.save([{ ...fact, text: "I now observe from Lakefield." }]);
    const reopened = new ExperienceStore("telegram", "one");
    expect(reopened.recall("sky")).toHaveLength(3);
    expect(reopened.command("")).not.toContain("Hillford");
    expect(reopened.command("")).toContain("Lakefield");
    expect(new ExperienceStore("telegram", "two").read().notes).toEqual([]);
    expect(new ExperienceStore("discord", "one").read().notes).toEqual([]);
    reopened.command("forget " + id);
    expect(reopened.command("")).not.toContain("Lakefield");
    reopened.command("off");
    reopened.save([fact]);
    expect(reopened.recall("sky")).toEqual([]);
    reopened.command("on");
    expect(reopened.recall("sky")).toHaveLength(2);
    reopened.command("clear");
    expect(store.read().notes).toEqual([]);
  });

  it("ages out experience and methods without expiring user facts", () => {
    vi.useFakeTimers();
    const store = new ExperienceStore("telegram", "date");
    store.save([fact, method, experience]);
    vi.setSystemTime(Date.now() + 31 * 86400000);
    expect(store.recall("sky")).toEqual([method, fact]);
    vi.setSystemTime(Date.now() + 181 * 86400000);
    expect(store.recall("sky")).toEqual([fact]);
  });

  it("requires a user quote for a fact and tool evidence for a lesson", async () => {
    const store = new ExperienceStore("telegram", "proof");
    const model = reply(JSON.stringify({ topic: fact.topic, fact: fact.text, method: method.text, experience: experience.text }));
    const signal = new AbortController().signal;
    expect((await extractNotes(model, turn, store, signal)).map(note => note.text)).toEqual([fact.text, method.text, experience.text]);
    const invented = reply(JSON.stringify({ topic: fact.topic, fact: "You live in Prague." }));
    expect(await extractNotes(invented, turn, store, signal)).toEqual([]);
    expect(await extractNotes(model, { ...turn, tools: [], failures: [] }, store, signal)).toEqual([fact]);
    expect(await extractNotes(model, { ...turn, request: "password=example" }, store, signal)).toEqual([]);
    expect(model.doGenerateCalls).toHaveLength(2);
    expect(model.doGenerateCalls[0].tools ?? []).toHaveLength(0);
    store.save([{ ...method, text: "API key: example" }]);
    expect(store.read().notes).toEqual([]);
    store.command("off");
    expect(await extractNotes(model, turn, store, signal)).toEqual([]);
    expect(model.doGenerateCalls).toHaveLength(2);
  });

  it("injects data once at the provider boundary and never writes it to messages", async () => {
    const store = new ExperienceStore("telegram", "prompt");
    store.save([fact, method]);
    const original = reply("done");
    const model = withRecall(original, () => recallContext("sky", store));
    const messages = [{ role: "user", content: "Check sky" }] as const;
    await generateText({ model, messages: [...messages] });
    expect(JSON.stringify(original.doGenerateCalls[0].prompt).match(/Hillford/g)).toHaveLength(1);
    expect(messages[0].content).toBe("Check sky");
    store.command("clear");
    await generateText({ model, messages: [...messages] });
    expect(JSON.stringify(original.doGenerateCalls[1].prompt)).not.toContain("Hillford");
  });

  it("drops preempted or busy background reviews and survives invalid model output", async () => {
    vi.useFakeTimers();
    const store = new ExperienceStore("telegram", "idle");
    const model = reply(JSON.stringify({ topic: fact.topic, fact: fact.text }));
    learnWhenIdle(model, turn, store, () => false);
    cancelLearning();
    await vi.advanceTimersByTimeAsync(2000);
    learnWhenIdle(model, turn, store, () => true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(model.doGenerateCalls).toHaveLength(0);
    learnWhenIdle(reply("invalid"), turn, store, () => false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(store.read().notes).toEqual([]);
    learnWhenIdle(model, turn, store, () => false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(store.recall("sky")).toEqual([fact]);
  });
});
