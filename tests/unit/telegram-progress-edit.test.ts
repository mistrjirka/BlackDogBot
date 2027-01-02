import { afterEach, describe, expect, it, vi } from "vitest";

import { GrammyError } from "grammy";
import { TaskProgress } from "../../src/utils/task-progress.js";
import {
  createChatProgress,
  _buildProgressText,
  _formatProgressCall,
  _startTelegramProgressHeartbeat,
  _parseQueueCommand,
  _tryEditMessageTextAsync,
} from "../../src/platforms/telegram/handler.js";
import type { LoggerService } from "../../src/services/logger.service.js";

const logger = {
  debug: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
} as unknown as LoggerService;

describe("Telegram progress message length", () => {
  it("keeps progress text below the edit limit and preserves the newest steps", () => {
    const stepLogs: string[] = Array.from(
      { length: 40 },
      (_value: unknown, index: number): string =>
        `Step ${index + 1}: run_cmd ${"x".repeat(250)}`,
    );

    const text: string = _buildProgressText("⚙️ Working...", stepLogs);

    expect(text.length).toBeLessThanOrEqual(3900);
    expect(text).toContain("Step 40:");
    expect(text).toContain("earlier steps hidden");
    expect((text.match(/<blockquote/g) ?? []).length).toBe(
      (text.match(/<\/blockquote>/g) ?? []).length,
    );
  });

  it("falls back to the status line when a single step is huge", () => {
    const text: string = _buildProgressText("⚙️ Working...", [`Step 1: ${"x".repeat(6000)}`]);

    expect(text).toBe("⚙️ Working...\n[Step details omitted due to length]");
  });

  it("renders context usage and a compaction line in the progress trace", () => {
    const text: string = _buildProgressText(
      "⚙️ Working...",
      ["Step 4: run_cmd", "Context compaction: 92k → 41.2k"],
      "📊 54.4k / 128k context (42%)",
    );

    expect(text).toContain("📊 54.4k / 128k context (42%)");
    expect(text).toContain("Context compaction: 92k → 41.2k");
  });
});

describe("editMessageText MESSAGE_TOO_LONG handling", () => {
  it("retries with a truncated edit when Telegram reports MESSAGE_TOO_LONG", async () => {
    const editMessageText = vi
      .fn()
      .mockRejectedValueOnce(
        new Error("Call to 'editMessageText' failed! (400: Bad Request: MESSAGE_TOO_LONG)"),
      )
      .mockResolvedValueOnce({});

    const succeeded: boolean = await _tryEditMessageTextAsync(
      { editMessageText },
      logger,
      "chat",
      42,
      "x".repeat(5000),
      "HTML",
      "progress-step",
    );

    expect(succeeded).toBe(true);
    expect(editMessageText).toHaveBeenCalledTimes(2);
    const retriedText: string = editMessageText.mock.calls[1][2] as string;
    expect(retriedText.length).toBeLessThanOrEqual(4096);
  });

  it("treats a no-op edit as success", async () => {
    const editMessageText = vi
      .fn()
      .mockRejectedValueOnce(
        new Error("Call to 'editMessageText' failed! (400: Bad Request: message is not modified)"),
      );

    const succeeded: boolean = await _tryEditMessageTextAsync(
      { editMessageText },
      logger,
      "chat",
      42,
      "same text",
      "HTML",
      "progress-step",
    );

    expect(succeeded).toBe(true);
    expect(editMessageText).toHaveBeenCalledTimes(1);
  });

describe("queue command parsing", () => {
  it("extracts the queued text from /queue", () => {
    expect(_parseQueueCommand("/queue continue with the report")).toBe("continue with the report");
    expect(_parseQueueCommand("/queue@BlackDogBot continue")).toBe("continue");
    expect(_parseQueueCommand("/queue")).toBe("");
  });

  it("does not treat normal messages or other commands as /queue", () => {
    expect(_parseQueueCommand("continue with the report")).toBeNull();
    expect(_parseQueueCommand("/steer keep going")).toBeNull();
    expect(_parseQueueCommand("/queuefoo bar")).toBeNull();
  });
});
});

afterEach(() => { vi.useRealTimers(); });

describe("Telegram progress heartbeat", () => {
  it("samples 10,000 compaction events on the existing timer without extra edits", async () => {
    vi.useFakeTimers();
    const editMessageText = vi.fn().mockResolvedValue({});
    const { active, render } = createChatProgress("chat", []);
    const other = createChatProgress("other", []);
    const heartbeat = _startTelegramProgressHeartbeat(42, { editMessageText }, "chat", logger, render);
    await active.run(() => TaskProgress.compact(async progress => {
      for (let processed = 1; processed <= 10_000; processed++) {
        progress!.observe({ prompt_progress: { processed, total: 20_000, cache: 2000, time_ms: 4000 } });
      }
      expect(editMessageText).not.toHaveBeenCalled();
      expect(other.active.currentCheckpoint()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(editMessageText).toHaveBeenCalledTimes(1);
      expect(editMessageText.mock.calls[0][2]).toContain("reading 50% · 10,000 / 20,000 tokens · 2,000 cached · 2,000 tok/s");
      progress!.generating();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(editMessageText).toHaveBeenCalledTimes(2);
      expect(editMessageText.mock.calls[1][2]).toContain("writing summary · 2,000 cached");
    }));
    expect(active.currentCheckpoint()).toBeUndefined();
    await heartbeat.stop();
  });

  it("coalesces tool bursts and honors Telegram retry_after across steps and timer ticks", async () => {
    vi.useFakeTimers();
    const error = new GrammyError("Too many requests", {
      ok: false, error_code: 429, description: "rate limited", parameters: { retry_after: 70 },
    }, "editMessageText", {});
    const editMessageText = vi.fn().mockRejectedValueOnce(error).mockResolvedValue({});
    const heartbeat = _startTelegramProgressHeartbeat(42, { editMessageText }, "chat", logger, s => s);
    await vi.advanceTimersByTimeAsync(5_000);
    await heartbeat.step();
    await vi.advanceTimersByTimeAsync(69_999);
    await heartbeat.step();
    expect(editMessageText).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    for (let i = 0; i < 100; i++) await heartbeat.step();
    expect(editMessageText).toHaveBeenCalledTimes(2);
    await heartbeat.stop();
  });

  it("updates elapsed time during a model call without tool steps", async () => {
    vi.useFakeTimers();
    const editMessageText = vi.fn().mockResolvedValue({});
    const { stop } = _startTelegramProgressHeartbeat(
      42,
      { editMessageText },
      "chat",
      logger,
      (status: string): string => _buildProgressText(status, ["Step 2: run_cmd"]),
    );

    await vi.advanceTimersByTimeAsync(30_000);
    expect(editMessageText).toHaveBeenCalledTimes(1);
    expect(editMessageText.mock.calls[0][2]).toContain("0m 30s elapsed");
    expect(editMessageText.mock.calls[0][2]).toContain("Step 2: run_cmd");

    await vi.advanceTimersByTimeAsync(60_000);
    expect(editMessageText).toHaveBeenCalledTimes(3);
    expect(editMessageText.mock.calls[2][2]).toContain("1m 30s elapsed");

    await stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(editMessageText).toHaveBeenCalledTimes(3);
  });

  it("waits for an in-flight edit before allowing the final status", async () => {
    vi.useFakeTimers();
    let finishEdit: (() => void) | null = null;
    const editMessageText = vi.fn((): Promise<void> => new Promise((resolve) => { finishEdit = resolve; }));
    const { stop } = _startTelegramProgressHeartbeat(42, { editMessageText }, "chat", logger, (status) => status);
    vi.advanceTimersByTime(120_000);
    expect(editMessageText).toHaveBeenCalledTimes(1);
    let finished = false;
    const stopping = stop().then(() => { finished = true; });
    await Promise.resolve();
    expect(finished).toBe(false);
    expect(finishEdit).not.toBeNull();
    finishEdit!();
    await stopping;
    expect(finished).toBe(true);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(editMessageText).toHaveBeenCalledTimes(1);
  });
});

describe("Telegram tool limits", () => {
  it("labels partial results separately from source limits, without displaying the source", () => {
    const call = { name: "mcp.searxng.web_url_read", input: {} };
    const result = [{ type: "text", text: JSON.stringify({ variable: "v", savedToVariable: "v", previewOnly: true, preview: "private" }) },
      { type: "text", text: "[Page limit reached at 4000 chars. The source may continue.]" }];
    expect(_formatProgressCall({ ...call, result })).toBe(call.name + " [page limit reached] [result preview]");
    expect(_formatProgressCall({ ...call, result: [{ type: "text", text: "private" }] })).toBe(call.name);
    expect(_formatProgressCall({ name: "run_code", input: {}, result: { truncated: true, fullOutputVariable: "v" } })).toBe("run_code [print preview]");
    expect(_formatProgressCall({ name: "run_code", input: {}, result: { truncated: true, outputPrefixVariable: "v" } })).toBe("run_code [print truncated]");
    expect(_formatProgressCall({ name: "inspect_variable", input: {}, result: "[variable v; chars 0-5/24; nextOffset: 5; more saved text available; sourceUrl: untracked]" })).toBe("inspect_variable [more saved text]");
  });

  it("labels omitted argument text and does not display partial links", () => {
    const url = "https://example.org/" + "a".repeat(600);
    const command = "curl " + url;
    expect(_formatProgressCall({ name: "run_cmd", input: { command } })).toBe(`run_cmd curl  [${url.length} chars omitted]`);
  });
});
