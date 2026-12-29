import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { InlineKeyboard, type Bot, type Context } from "grammy";
import { z } from "zod";
import { getBaseDir } from "../../utils/paths.js";

const execute = promisify(execFile);
const script = fileURLToPath(new URL("../../../scripts/telegram-update.py", import.meta.url));
const planSchema = z.object({
  installed: z.string().min(1).max(100),
  version: z.string().regex(/^v\d+\.\d+\.\d+$/),
  revision: z.string().regex(/^[0-9a-f]{40}$/),
  changes: z.string(),
  available: z.boolean(),
});

interface IPendingUpdate {
  token: string;
  revision: string;
  version: string;
  messageId: number;
  expires: number;
}

async function readReportAsync(action: "plan" | "status"): Promise<unknown> {
  const { stdout } = await execute("python3", [script, action], {
    timeout: action === "plan" ? 60000 : 10000, maxBuffer: 256 * 1024,
  });
  return JSON.parse(stdout);
}

export function setupUpdateCommands(
  bot: Bot,
  command: (name: string, run: (ctx: Context) => Promise<void>) => void,
  isOwner: (ctx: Context) => boolean,
  track: (work: () => Promise<void>) => Promise<void>,
): void {
  let pending: IPendingUpdate | undefined;
  let checking = false;

  async function checkAsync(ctx: Context): Promise<void> {
    const plan = planSchema.parse(await readReportAsync("plan"));
    if (!plan.available) {
      await ctx.reply("BlackDogBot " + plan.installed + " is current.");
      return;
    }
    const token = randomBytes(16).toString("hex");
    const keyboard = new InlineKeyboard()
      .text("Install " + plan.version, "bdb-update:install:" + token)
      .text("Cancel", "bdb-update:cancel:" + token);
    const end = plan.changes.lastIndexOf("\n", 2400);
    const changes = plan.changes.length > 2400
      ? plan.changes.slice(0, Math.max(0, end)) + "\n[Release notes shortened]"
      : plan.changes;
    const message = await ctx.reply([
      "BlackDogBot " + plan.installed + " → " + plan.version,
      "Commit " + plan.revision,
      changes,
      "https://github.com/mistrjirka/BlackDogBot/releases/tag/" + plan.version,
      "The updater runs tests, waits for idle chats and jobs, then restarts the bot briefly. Confirm within 5 minutes.",
    ].join("\n\n"), { reply_markup: keyboard, link_preview_options: { is_disabled: true } });
    pending = { token, revision: plan.revision, version: plan.version, messageId: message.message_id,
      expires: Date.now() + 5 * 60 * 1000 };
  }

  command("update", async ctx => {
    if (ctx.match) {
      await ctx.reply("Use /update without arguments.");
      return;
    }
    if (checking) {
      await ctx.reply("Already checking for updates.");
      return;
    }
    checking = true;
    pending = undefined;
    // Keep polling responsive while GitHub and Git resolve the stable release.
    void track(() => checkAsync(ctx))
      .catch(() => ctx.reply("Could not check the stable release. Verify the guarded user service and GitHub access."))
      .catch(() => undefined)
      .finally(() => { checking = false; });
  });

  command("update_status", async ctx => {
    if (ctx.match) {
      await ctx.reply("Use /update_status without arguments.");
      return;
    }
    try {
      const report = z.object({ status: z.string().min(1).max(3500) }).parse(await readReportAsync("status"));
      await ctx.reply(report.status, { link_preview_options: { is_disabled: true } });
    } catch {
      await ctx.reply("Could not read the update status.");
    }
  });

  bot.callbackQuery(/^bdb-update:/, async ctx => {
    const request = pending;
    const message = ctx.callbackQuery.message;
    const match = /^bdb-update:(install|cancel):([0-9a-f]{32})$/.exec(ctx.callbackQuery.data);
    if (!isOwner(ctx) || !request || !match || match[2] !== request.token ||
        message?.message_id !== request.messageId || message.from?.id !== ctx.me.id || Date.now() >= request.expires) {
      await ctx.answerCallbackQuery("This confirmation is unavailable. Use /update.");
      return;
    }
    // Consume before the first await so duplicate callbacks cannot start the same installation.
    pending = undefined;
    await ctx.answerCallbackQuery();
    if (match[1] === "cancel") {
      await ctx.editMessageText("Update cancelled.");
      return;
    }
    // Run outside the bot's service so stopping the bot does not kill its updater.
    try {
      await execute("systemd-run", [
        "--user", "--collect", "--unit=blackdogbot-update.service", "--property=Type=exec",
        "--setenv=BLACKDOGBOT_DATA_DIR=" + getBaseDir(),
        "--", "python3", script, "apply", "--revision", request.revision, "--chat", String(ctx.from.id),
      ], { timeout: 10000 });
    } catch {
      await ctx.editMessageText("Could not confirm startup. Check /update_status before retrying.");
      return;
    }
    await ctx.editMessageText("Update to " + request.version + " started. Check /update_status for the result.");
  });
}
