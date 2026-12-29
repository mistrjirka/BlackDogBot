import { setTimeout as delay } from "node:timers/promises";
import { Bot } from "grammy";

import type { IPlatform, IPlatformDeps } from "../types.js";
import { registerPlatform } from "../registry.js";
import { TelegramAdapter } from "./adapter.js";
import { TelegramHandler } from "./handler.js";
import { isUpdateDraining } from "../../utils/update-drain.js";
import { setupTelegramCommands } from "./commands.js";
import type { ITelegramConfig } from "./types.js";
import { extractErrorMessage } from "../../utils/error.js";
import { reportServiceReadiness } from "../../utils/service-readiness.js";

interface ITelegramPlatformState {
  _bot?: Bot;
}

//#region Telegram Platform

export const telegramPlatform: IPlatform<ITelegramConfig> = {
  name: "telegram",
  configKey: "telegram",
  displayName: "Telegram",

  createAdapter(_config: ITelegramConfig, _deps: IPlatformDeps) {
    return null; // Created in initialize
  },

  async initialize(config: ITelegramConfig, deps: IPlatformDeps): Promise<void> {
    const bot = new Bot(config.botToken);

    // Catch all grammY errors
    bot.catch((err): void => {
      const updateId = err.ctx?.update?.update_id;
      deps.logger.error("Telegram bot error", {
        error: err.message,
        updateId,
      });
    });

    // Create and register adapter
    const adapter = new TelegramAdapter(bot);
    deps.messagingService.registerAdapter(adapter);

    // Initialize handler
    const handler = TelegramHandler.getInstance();
    await handler.initializeAsync(config, deps);
    handler.setBot(bot);

    // Set up commands
    bot.use(async (ctx, next) => {
      if (isUpdateDraining()) {
        const notice = "BlackDogBot is restarting for an update. Please retry shortly.";
        if (ctx.callbackQuery) await ctx.answerCallbackQuery(notice);
        else if (ctx.message && handler.getKnownChatIds().includes(String(ctx.chat?.id))) await ctx.reply(notice);
        return;
      }
      await handler.trackUpdateAsync(next);
    });
    setupTelegramCommands(bot, config);

    // Set up message handler (fire-and-forget).
    // Do NOT await handleMessageAsync — it runs long-running LLM calls and would
    // block grammY's sequential update loop, preventing /cancel from being processed.
    // The handler manages its own try/catch/finally and uses _processing guard per chat.
    bot.on("message:text", (ctx) => {
      handler.trackUpdateAsync(() => handler.handleMessageAsync(ctx)).catch((err: unknown): void => {
        deps.logger.error("Unhandled error in Telegram message handler", {
          chatId: String(ctx.chat?.id),
          error: extractErrorMessage(err),
        });
      });
    });

    bot.on(["message:photo", "message:document"], (ctx) => {
      handler.trackUpdateAsync(() => handler.handleImageMessageAsync(ctx)).catch((err: unknown): void => {
        deps.logger.error("Unhandled error in Telegram image handler", {
          chatId: String(ctx.chat?.id),
          error: extractErrorMessage(err),
        });
      });
    });

    // Start bot
    bot.start({
      allowed_updates: ["message", "callback_query"],
      onStart: (): void => {
        deps.logger.info("Telegram bot is now receiving updates.");
        reportServiceReadiness("telegram", "ready");
      },
    });

    // Store bot for cleanup
    (this as ITelegramPlatformState)._bot = bot;

    deps.logger.info("Telegram platform initialized");
  },

  async stop(): Promise<void> {
    const state: ITelegramPlatformState = this as ITelegramPlatformState;
    const bot: Bot | undefined = state._bot;
    if (bot) {
      // Let grammY confirm the latest update offset, with a bound for network outages.
      await Promise.race([bot.stop().catch(() => undefined), delay(3000, undefined, { ref: false })]);
      state._bot = undefined;
    }
  },

  isEnabled(config: ITelegramConfig): boolean {
    return !!config?.botToken;
  },
};

// Auto-register
registerPlatform(telegramPlatform);

//#endregion Telegram Platform

// Re-export types and components
export * from "./types.js";
export { TelegramAdapter } from "./adapter.js";
export { TelegramHandler } from "./handler.js";
