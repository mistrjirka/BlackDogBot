import { Bot } from "grammy";
import type { Update, UserFromGetMe } from "grammy/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setupTelegramCommands } from "../../../src/platforms/telegram/commands.js";
import { TelegramHandler } from "../../../src/platforms/telegram/handler.js";
import { ChannelRegistryService } from "../../../src/services/channel-registry.service.js";
import { configSchema } from "../../../src/shared/schemas/config.schemas.js";

const execute = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async importOriginal => {
  const original = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  return { ...original, execFile: Object.assign(vi.fn(), { [promisify.custom]: execute }) };
});

const botInfo = { id: 401, first_name: "Bot", is_bot: true, username: "test_bot" } as UserFromGetMe;
const plan = {
  installed: "0.4.0", version: "v0.4.1", revision: "a".repeat(40),
  changes: "Changes in the next release", available: true,
};

function setup(ownerId: string | undefined = "11", allowedUsers = ["11", "22", "-33"]) {
  const bot = new Bot("401:test", { botInfo });
  const handler = TelegramHandler.getInstance();
  vi.spyOn(handler, "getKnownChatIds").mockReturnValue(allowedUsers);
  const responses: Array<{ text?: string; reply_markup?: { inline_keyboard: { callback_data: string }[][] } }> = [];
  const fallback = vi.fn();
  const chat = { type: "private", id: 11, first_name: "Test" };
  const sender = { id: 11, is_bot: false, first_name: "Owner" };
  bot.api.config.use(async (_prev, _method, payload) => {
    responses.push(payload as typeof responses[number]);
    return { ok: true, result: { chat, from: botInfo, date: 1, message_id: 73 } };
  });
  setupTelegramCommands(bot, { botToken: "fake", ownerId: ownerId || undefined, allowedUsers });
  bot.on("message:text", () => { fallback(); });
  const command = (text: string, extra: object = {}) => bot.handleUpdate({
    update_id: 123, message: { text, date: 1, message_id: 55, chat, from: sender,
      entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }], ...extra },
  } as Update);
  const click = (data: string, user = 11, messageId = 73) => bot.handleUpdate({
    update_id: 124, callback_query: {
      id: "cb", data, chat_instance: "x", from: { ...sender, id: user },
      message: { date: 1, message_id: messageId, chat, from: botInfo, text: "Confirm" },
    },
  } as Update);
  async function check() {
    await command("/update");
    await vi.waitFor(() => expect(responses[0]?.reply_markup).toBeDefined());
    return responses[0].reply_markup!.inline_keyboard[0].map(button => button.callback_data);
  }
  return { command, click, responses, check, fallback };
}

beforeEach(() => {
  execute.mockReset().mockResolvedValue({ stdout: JSON.stringify(plan) });
});
afterEach(() => { vi.restoreAllMocks(); });

describe("Telegram command dispatch", () => {
  it("only accepts explicit positive string owner IDs", () => {
    const schema = configSchema.shape.telegram;
    for (const ownerId of ["-1", "0", "11\n", 11, "group"]) {
      expect(schema.safeParse({ botToken: "fake", ownerId }).success).toBe(false);
    }
    expect(schema.parse({ botToken: "fake", ownerId: "11" })?.ownerId).toBe("11");
    expect(schema.parse({ botToken: "fake" })?.ownerId).toBeUndefined();
  });

  it("denies non-owner admin commands without sending them to the agent", async () => {
    const { command, responses, fallback } = setup();
    for (const name of ["update", "update_status", "reset", "models", "mcp_status", "add_mcp_server", "update_prompts"]) {
      await command("/" + name, { chat: { id: 22, type: "private" }, from: { id: 22 } });
      expect(responses.at(-1)?.text).toContain("telegram.ownerId");
    }
    await command("/update", { chat: { id: -33, type: "group" } });
    await command("/update", { forward_origin: { type: "user" } });
    await command("/update", { via_bot: botInfo });
    await command("/update@other_bot");
    await command("/update", { entities: [] });
    await command("/update", { from: { id: 22 } });
    await command("/update", { chat: { id: 66, type: "private" } });
    await setup("").command("/update");
    await setup("11", ["22"]).command("/update");
    expect(execute).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
  });

  it("retains normal chat commands and does not change channel permissions when enabling alerts", async () => {
    const { command, responses } = setup();
    const registry = ChannelRegistryService.getInstance();
    const channel = { platform: "telegram" as const, channelId: "11", permission: "read_only" as const,
      receiveNotifications: false, createdAt: "", updatedAt: "" };
    const register = vi.spyOn(registry, "registerChannelAsync").mockResolvedValue(channel);
    await command("/status", { chat: { id: 22, type: "private" }, from: { id: 22 } });
    expect(responses[0]?.text).toContain("not yet registered");
    await command("/notifications_enable");
    expect(register).toHaveBeenCalledWith("telegram", "11", { receiveNotifications: true });
    vi.spyOn(registry, "getChannel").mockReturnValue(channel);
    await command("/notifications_enable");
    expect(register).toHaveBeenCalledTimes(1);
    await command("/update");
    expect(execute).not.toHaveBeenCalled();
  });

  it("requires the same owner, chat, message and one-use button before launching a pinned revision", async () => {
    const { check, click, responses } = setup();
    const [install] = await check();
    expect(responses[0]?.text).toContain(plan.revision);
    expect(execute).toHaveBeenCalledWith("python3", [expect.stringMatching(/^\/.*\/scripts\/telegram-update\.py$/), "plan"], expect.objectContaining({ timeout: 60000 }));
    await click(install, 22);
    await click(install, 11, 999);
    await click(install.replace(/:[^:]+$/, ":" + "f".repeat(32)));
    expect(execute).toHaveBeenCalledTimes(1);
    await click(install);
    await click(install);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[1][0]).toBe("systemd-run");
    expect(execute.mock.calls[1][1]).toEqual([
      "--user", "--collect", "--unit=blackdogbot-update.service", "--property=Type=exec",
      expect.stringMatching(/^--setenv=BLACKDOGBOT_DATA_DIR=\//), "--", "python3", execute.mock.calls[0][1][0],
      "apply", "--revision", plan.revision, "--chat", "11",
    ]);
  });

  it("replaces a previous plan and does not report success when the unit fails to launch", async () => {
    const { click, check, responses, command } = setup();
    const [old] = await check();
    await command("/update");
    await vi.waitFor(() => expect(responses[1]?.reply_markup).toBeDefined());
    const current = responses[1].reply_markup!.inline_keyboard[0][0].callback_data;
    await click(old);
    expect(execute).toHaveBeenCalledTimes(2);
    execute.mockRejectedValueOnce(new Error("timeout"));
    await click(current);
    expect(responses.at(-1)?.text).toContain("Could not confirm startup");
    await click(current);
    expect(execute).toHaveBeenCalledTimes(3);
  });

  it("expires and cancels confirmations", async () => {
    const { check, click } = setup();
    const [install, cancel] = await check();
    await click(cancel);
    await click(install);
    const next = setup();
    const [stale] = await next.check();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 301000);
    await next.click(stale);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("rejects arguments, handles a current version and retrieves status", async () => {
    const { command, responses } = setup();
    await command("/update main");
    await command("/update_status --anything");
    expect(execute).not.toHaveBeenCalled();
    execute.mockResolvedValueOnce({ stdout: JSON.stringify({ ...plan, available: false }) });
    await command("/update");
    await vi.waitFor(() => expect(responses[2]?.text).toContain("current"));
    expect(responses[2]?.reply_markup).toBeUndefined();
    execute.mockResolvedValueOnce({ stdout: '{"status":"healthy"}' });
    await command("/update_status");
    expect(responses.at(-1)?.text).toBe("healthy");
  });

  it("does not display errors from the updater or offer invalid revisions", async () => {
    for (const mock of [
      () => Promise.reject(new Error("private diagnostic")),
      () => Promise.resolve({ stdout: JSON.stringify({ ...plan, revision: "main" }) }),
    ]) {
      const { command, responses } = setup();
      execute.mockImplementationOnce(mock);
      await command("/update");
      await vi.waitFor(() => expect(responses[0]?.text).toMatch(/Could not check/));
      expect(responses[0]?.text).not.toContain("private diagnostic");
      expect(responses[0]?.reply_markup).toBeUndefined();
    }
  });

  it("tracks requests through asynchronous work, including a rejected request", async () => {
    const handler = TelegramHandler.getInstance();
    const work = handler.trackUpdateAsync(async () => { throw new Error("test"); });
    expect(handler.hasPendingWork()).toBe(true);
    await expect(work).rejects.toThrow("test");
    expect(handler.hasPendingWork()).toBe(false);
  });
});
