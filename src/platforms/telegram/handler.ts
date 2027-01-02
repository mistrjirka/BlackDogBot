import { TaskProgress } from "../../utils/task-progress.js";
import { Bot, Context, GrammyError } from "grammy";
import { readFile, writeFile, mkdir } from "fs/promises";
import { existsSync } from "fs";
import { dirname } from "path";

import { LoggerService } from "../../services/logger.service.js";
import { MessagingService } from "../../services/messaging.service.js";
import { AiProviderService } from "../../services/ai-provider.service.js";
import { MainAgent } from "../../agent/main-agent.js";
import { ChannelRegistryService } from "../../services/channel-registry.service.js";
import type { IAgentResult, OnStepCallback, IToolCallSummary } from "../../agent/base-agent.js";
import type { IChatImageAttachment } from "../../agent/main-agent.js";
import type { IIncomingMessage } from "../../shared/types/messaging.types.js";
import type { IPlatformDeps } from "../types.js";
import type { ITelegramConfig } from "./types.js";
import { shortenForDisplay } from "../../utils/text-window.js";
import { generateId } from "../../utils/id.js";
import { splitTelegramMessage } from "../../utils/telegram-message.js";
import {
  extractAiErrorDetails,
  formatAiErrorForLog,
  formatAiErrorForUser,
  type IAiErrorDetails,
} from "../../utils/ai-error.js";
import { extractErrorMessage } from "../../utils/error.js";
import { isContextExceededTelegramError } from "../../utils/context-error.js";
import { PromptService } from "../../services/prompt.service.js";
import { StatusService } from "../../services/status.service.js";
import { getTelegramRichMarkdown, markdownToTelegramHtml, stripAllHtml } from "../../utils/telegram-format.js";
import { isCancelCommand } from "../../utils/command-utils.js";
import { getTelegramChatsFilePath } from "../../utils/paths.js";
import { getUploadsDir, ensureDirectoryExistsAsync } from "../../utils/paths.js";
import {
  compressImageToLimitAsync,
  getImageExtensionForMimeType,
  getUniqueUploadPathAsync,
  sanitizeImageFileName,
} from "../../utils/image-helpers.js";

//#region Constants

const TOOL_PRIMARY_KEY: Record<string, string> = {
  run_cmd: "command",
  fetch_rss: "url",
  search_knowledge: "query",
  add_knowledge: "knowledge",
  edit_knowledge: "id",
  load_skill: "skillName",
  delegate_agent: "task",
  get_skill_file: "skillName",
  modify_prompt: "promptName",
  send_message: "message",
  read_file: "filePath",
  write_file: "filePath",
  append_file: "filePath",
  edit_file: "filePath",
  add_once: "displaySummary",
  add_interval: "displaySummary",
  edit_once: "display",
  edit_interval: "display",
  edit_instructions: "taskId",
  remove_timed: "message",
  list_timed: "taskId",
  get_timed: "display",
  run_timed: "markdown",
  think: "thought",
};

const PROMPT_UPDATE_NOTICE_TEXT: string =
  "A new BlackDogBot update changed default prompts. Run /update_prompts to apply them.";

const TELEGRAM_EDIT_MAX_LENGTH: number = 4096;
/** Stay safely below Telegram's edit limit after adding status/HTML wrappers. */
const PROGRESS_MAX_LENGTH: number = 3900;

interface IPendingTelegramMessage {
  text: string;
  messageId: number | null;
  imageAttachments: IChatImageAttachment[];
}

interface IPendingTelegramImage {
  imageAttachments: IChatImageAttachment[];
  timer: NodeJS.Timeout;
}

//#endregion Constants

interface ITelegramEditApi {
  editMessageText: (chatId: string, messageId: number, text: string, options?: Record<string, unknown>) => Promise<unknown>;
}

export function _buildProgressText(status: string, stepLogs: string[], contextLine?: string): string {
  const statusWithContext: string =
    contextLine && contextLine.length > 0 ? `${status}\n${contextLine}` : status;

  if (stepLogs.length === 0) {
    return statusWithContext;
  }

  let visibleLogs: string[] = [...stepLogs];
  let text: string = _renderProgressText(statusWithContext, visibleLogs);

  // Older steps are dropped first so the newest activity stays visible and
  // every blockquote remains well-formed. A hard character slice here would
  // risk splitting HTML tags or entities.
  while (text.length > PROGRESS_MAX_LENGTH && visibleLogs.length > 1) {
    visibleLogs.shift();
    text = _renderProgressText(statusWithContext, ["… (earlier steps hidden)", ...visibleLogs]);
  }

  if (text.length > PROGRESS_MAX_LENGTH) {
    const hidden = statusWithContext + "\n[Step details omitted due to length]";
    return hidden.length <= PROGRESS_MAX_LENGTH ? hidden : statusWithContext;
  }

  return text;
}

function _renderProgressText(status: string, stepLogs: string[]): string {
  if (stepLogs.length === 0) {
    return status;
  }

  const compactLogs: string[] = _compactStepLogs(stepLogs, MAX_BLOCKQUOTE_LENGTH);
  const blockquotes: string = compactLogs
    .map((block: string): string => `<blockquote expandable>${_escapeTelegramHtml(block)}</blockquote>`)
    .join("\n");
  return `${status}\n\n${blockquotes}`;
}

function _formatTokenCount(tokens: number): string {
  if (tokens >= 1_000) {
    const thousands: number = tokens / 1_000;
    return Number.isInteger(thousands) ? `${thousands}k` : `${thousands.toFixed(1)}k`;
  }

  return `${Math.max(0, Math.round(tokens))}`;
}

function _buildContextUsageLine(chatId: string): string {
  const status: StatusService = StatusService.getInstance();
  const chatContext = status.getChatContext(chatId);
  const tokens: number = chatContext?.tokens ?? 0;
  const window: number = chatContext?.window ?? 0;

  if (tokens <= 0 || window <= 0) {
    return "";
  }

  const percentage: number = Math.round((tokens / window) * 100);
  return `📊 ${_formatTokenCount(tokens)} / ${_formatTokenCount(window)} context (${percentage}%)`;
}

function _formatCompactionLine(beforeTokens: number, afterTokens: number): string {
  return `Context compaction: ${_formatTokenCount(beforeTokens)} → ${_formatTokenCount(afterTokens)}`;
}

function _appendCompactionIfNew(
  stepLogs: string[],
  compactionState: { lastSeenAt: number },
  chatId: string,
): void {
  const compactionEvent = StatusService.getInstance().getChatCompaction(chatId);
  if (compactionEvent && compactionEvent.at > compactionState.lastSeenAt) {
    compactionState.lastSeenAt = compactionEvent.at;
    stepLogs.push(_formatCompactionLine(compactionEvent.beforeTokens, compactionEvent.afterTokens));
  }
}

export function _parseQueueCommand(text: string): string | null {
  const match: RegExpMatchArray | null = text.match(
    /^\/queue(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/i,
  );

  if (!match) {
    return null;
  }

  return (match[1] ?? "").trim();
}

function _isSlashCommand(text: string): boolean {
  return /^\/[A-Za-z0-9_]+/.test(text.trim());
}

export function createChatProgress(chatId: string, stepLogs: string[]) {
  const active = new TaskProgress();
  return {
    active,
    render(status: string): string {
      const tasks = active.latest().slice(0, 3).map(last =>
        last ? `Scheduled task · step ${last.step} · ${_escapeTelegramHtml(last.name.slice(0, 80))}` : "Scheduled task starting");
      const checkpoint = active.currentCheckpoint();
      if (checkpoint) tasks.unshift(checkpoint);
      return _buildProgressText([status, ...tasks].join("\n"), stepLogs, _buildContextUsageLine(chatId));
    },
  };
}

function createProgressOnStep(
  chatId: string,
  stepLogs: string[],
  update: () => Promise<void>,
  onStepStarted?: (stepNumber: number, toolCalls: IToolCallSummary[]) => void,
  onStepLogged?: (stepNumber: number, toolCalls: IToolCallSummary[], formatted: string | null) => void,
  compactionState?: { lastSeenAt: number },
): OnStepCallback {
  return async (stepNumber: number, toolCalls: IToolCallSummary[], workerStepNumber?: number): Promise<void> => {
    onStepStarted?.(stepNumber, toolCalls);

    if (compactionState) {
      _appendCompactionIfNew(stepLogs, compactionState, chatId);
    }

    const filteredToolCalls: IToolCallSummary[] = toolCalls.filter((tc: IToolCallSummary): boolean => tc.name !== "think");
    let formatted: string | null = null;
    if (filteredToolCalls.length > 0) {
      formatted = filteredToolCalls.map(_formatProgressCall).join(", ");
      stepLogs.push(workerStepNumber === undefined ? `Step ${stepNumber}: ${formatted}` : `  ${stepNumber}.${workerStepNumber}: ${formatted}`);
    }
    onStepLogged?.(stepNumber, toolCalls, formatted);
    await update();
  };
}

/** Keep the Telegram status alive during long model calls, even before a tool step finishes. */
export function _startTelegramProgressHeartbeat(
  progressMsgId: number,
  editApi: ITelegramEditApi,
  chatId: string,
  logger: LoggerService,
  buildText: (status: string) => string,
  intervalMs: number = 30_000,
  now: () => number = Date.now,
) {
  const startedAt = now();
  let active = true;
  let nextEditAt = startedAt;
  let pendingEdit: Promise<boolean> | undefined;

  // One writer per progress message. Skipped steps remain in the local log.
  // Never queue a backlog of stale edits or delay the final reply for a timer.
  const update = async (heartbeat: boolean): Promise<void> => {
    const time = now();
    if (!active || pendingEdit || time < nextEditAt) return;
    nextEditAt = time + 5_000;
    const elapsed = Math.floor((time - startedAt) / 1000);
    const status = heartbeat
      ? `⚙️ Working... (${Math.floor(elapsed / 60)}m ${elapsed % 60}s elapsed)`
      : "⚙️ Working...";
    try {
      pendingEdit = _tryEditMessageTextAsync(
        editApi, logger, chatId, progressMsgId, buildText(status), "HTML",
        heartbeat ? "progress-heartbeat" : "progress-step",
        seconds => { nextEditAt = Math.max(nextEditAt, now() + seconds * 1000); },
      );
      await pendingEdit;
    } catch (error) {
      logger.warn("Telegram progress edit failed", { chatId, error: extractErrorMessage(error) });
    } finally {
      pendingEdit = undefined;
    }
  };
  const timer = setInterval(() => { void update(true); }, intervalMs);
  timer.unref?.();
  return {
    step: () => update(false),
    async stop(): Promise<void> {
      active = false;
      clearInterval(timer);
      await pendingEdit;
    },
  };
}

//#region TelegramHandler

export class TelegramHandler {
  //#region Data Members

  private static _instance: TelegramHandler | null;
  private _logger: LoggerService;
  private _messagingService: MessagingService;
  private _mainAgent: MainAgent;
  private _channelRegistry: ChannelRegistryService;
  private _processing: Set<string>;
  private _pendingMessages: Map<string, IPendingTelegramMessage[]>;
  private _inFlightMessageIdByChat: Map<string, number>;
  private _knownChatIds: Set<string>;
  private _chatIdsFilePath: string;
  private _activeUpdates = 0;
  private _config: ITelegramConfig | null = null;
  private _bot: Bot | null;
  private _pendingImagesByChat: Map<string, IPendingTelegramImage>;
  private _promptUpdateNoticeSentToChatIds: Set<string>;

  //#endregion Data Members

  //#region Constructor

  private constructor() {
    this._logger = LoggerService.getInstance();
    this._messagingService = MessagingService.getInstance();
    this._mainAgent = MainAgent.getInstance();
    this._channelRegistry = ChannelRegistryService.getInstance();
    this._processing = new Set<string>();
    this._pendingMessages = new Map<string, IPendingTelegramMessage[]>();
    this._inFlightMessageIdByChat = new Map<string, number>();
    this._knownChatIds = new Set<string>();
    this._pendingImagesByChat = new Map<string, IPendingTelegramImage>();
    this._promptUpdateNoticeSentToChatIds = new Set<string>();
    this._bot = null;

    this._chatIdsFilePath = getTelegramChatsFilePath();
  }

  //#endregion Constructor

  //#region Public Methods

  public static getInstance(): TelegramHandler {
    if (!TelegramHandler._instance) {
      TelegramHandler._instance = new TelegramHandler();
    }
    return TelegramHandler._instance;
  }

  public async initializeAsync(config: ITelegramConfig, _deps: IPlatformDeps): Promise<void> {
    this._config = config;

    await this._loadKnownChatIdsAsync();

    const allowedUsers = config.allowedUsers;

    if (allowedUsers && allowedUsers.length > 0) {
      this._knownChatIds = new Set(allowedUsers);
      await this._saveKnownChatIdsAsync();
      this._logger.info("Telegram allowedUsers set in config, using that as authorized users");
    } else if (config.ownerId) {
      this._knownChatIds.add(config.ownerId);
    }
  }

  public hasPendingWork(): boolean {
    return this._activeUpdates > 0 || this._processing.size > 0 ||
      this._pendingMessages.size > 0 || this._pendingImagesByChat.size > 0;
  }

  // Include work before a chat enters _processing, such as image downloads.
  public async trackUpdateAsync(work: () => Promise<void>): Promise<void> {
    this._activeUpdates++;
    try {
      await work();
    } finally {
      this._activeUpdates--;
    }
  }

  public setBot(bot: Bot): void {
    this._bot = bot;
  }

  public getKnownChatIds(): string[] {
    return Array.from(this._knownChatIds);
  }

  public async handleMessageAsync(ctx: Context): Promise<void> {
    const message = ctx.message;

    if (!message || !message.text) {
      return;
    }

    const chatId: string = String(message.chat.id);

    if (!(await this._isAuthorizedAsync(chatId))) {
      return;
    }

    await this._maybeNotifyPromptUpdateAsync(ctx, chatId);

    if (isCancelCommand(message.text)) {
      await this.handleCancelCommandAsync(ctx);
      return;
    }

    const queueCommandText: string | null = _parseQueueCommand(message.text);
    let promptText: string = queueCommandText !== null ? queueCommandText : message.text;

    if (queueCommandText !== null && promptText.length === 0) {
      const pendingImages: IPendingTelegramImage | undefined = this._pendingImagesByChat.get(chatId);
      if (!pendingImages || pendingImages.imageAttachments.length === 0) {
        await this._safeReplyOrQueueAsync(ctx, chatId, "Usage: /queue <message>");
        return;
      }
    }

    let pendingImageAttachments: IChatImageAttachment[] = [];
    const pendingImage: IPendingTelegramImage | undefined = this._pendingImagesByChat.get(chatId);
    if (pendingImage) {
      clearTimeout(pendingImage.timer);
      this._pendingImagesByChat.delete(chatId);
      pendingImageAttachments = pendingImage.imageAttachments;
    }

    // Auto-register channel if not exists
    if (!this._channelRegistry.hasChannel("telegram", chatId)) {
      await this._channelRegistry.registerChannelAsync("telegram", chatId, {
        permission: "full",
        receiveNotifications: true,
      });
      this._logger.info("Auto-registered Telegram channel", { chatId });
    }

    // Prevent concurrent processing per chat. Mid-run text is steered into the
    // current run by default; /queue opts into the old queue-after-run behavior.
    if (this._processing.has(chatId)) {
      const shouldQueueExplicitly: boolean = queueCommandText !== null;
      const isSlashCommand: boolean = _isSlashCommand(promptText);
      const canSteer: boolean =
        !shouldQueueExplicitly &&
        !isSlashCommand &&
        pendingImageAttachments.length === 0 &&
        promptText.trim().length > 0;

      if (canSteer) {
        const steered: boolean = this._mainAgent.steerChat(chatId, promptText.trim());

        if (steered) {
          this._logger.info("Auto-steered Telegram message into active run", {
            chatId,
            messageLength: promptText.length,
          });
          await this._safeReplyOrQueueAsync(ctx, chatId, "↪️ Steering the current run.");
          return;
        }
      }

      const pendingForChat: IPendingTelegramMessage[] = this._pendingMessages.get(chatId) ?? [];
      pendingForChat.push({
        text: promptText,
        messageId: message.message_id,
        imageAttachments: pendingImageAttachments,
      });
      this._pendingMessages.set(chatId, pendingForChat);

      this._logger.info("Queued Telegram message while previous one is still processing", {
        chatId,
        queuedCount: pendingForChat.length,
        explicitQueue: shouldQueueExplicitly,
      });

      if (shouldQueueExplicitly) {
        await this._safeReplyOrQueueAsync(ctx, chatId, "Queued. It will run after the current task finishes.");
      }

      return;
    }

    this._processing.add(chatId);

    // Progress message state
    let progressMsgId: number | null = null;
    let heartbeat: ReturnType<typeof _startTelegramProgressHeartbeat> | undefined;
    const stepLogs: string[] = [];
    const existingCompactionEvent = StatusService.getInstance().getChatCompaction(chatId);
    const compactionState: { lastSeenAt: number } = {
      lastSeenAt: existingCompactionEvent?.at ?? 0,
    };

    const progress = createChatProgress(chatId, stepLogs);
    const buildProgressText = progress.render;

    try {
      const incoming: IIncomingMessage = {
        id: generateId(),
        platform: "telegram",
        text: promptText,
        userId: chatId,
        userName: message.from?.username ?? message.from?.first_name ?? null,
        timestamp: message.date * 1000,
        raw: message,
      };

      this._logger.info("Received Telegram message", {
        chatId,
        userName: incoming.userName,
        textLength: incoming.text.length,
      });

      // Initialize the main agent with a sender bound to this chat
      const sender = this._messagingService.createSenderForChat("telegram", chatId);
      const photoSender = this._messagingService.createPhotoSenderForChat("telegram", chatId);
      const fileSender = this._messagingService.createFileSenderForChat("telegram", chatId);

      // Send initial progress message
      try {
        const progressMsg = await ctx.reply("⚙️ Working...", { parse_mode: "HTML" });
        progressMsgId = progressMsg.message_id;
        this._inFlightMessageIdByChat.set(chatId, progressMsgId);
      } catch (progressError: unknown) {
        this._logger.warn("Failed to send initial Telegram progress message", {
          chatId,
          error: progressError instanceof Error ? progressError.message : String(progressError),
        });
        // Continue without progress message
      }

      if (progressMsgId !== null) {
        heartbeat = _startTelegramProgressHeartbeat(
          progressMsgId, ctx.api, chatId, this._logger, buildProgressText,
        );
      }

      this._logger.debug("Telegram progress callback setup", {
        chatId,
        hasProgressMessage: progressMsgId !== null,
      });

      const onStepAsync: OnStepCallback | undefined =
        heartbeat
          ? createProgressOnStep(
              chatId,
              stepLogs,
              heartbeat.step,
              (stepNumber: number, toolCalls: IToolCallSummary[]): void => {
                this._logger.debug("Telegram onStep callback invoked", {
                  chatId, stepNumber, toolCallsCount: toolCalls.length,
                  toolNames: toolCalls.map((tc: IToolCallSummary): string => tc.name),
                  stepLogsCountBefore: stepLogs.length,
                });
              },
              (stepNumber: number, toolCalls: IToolCallSummary[], formatted: string | null): void => {
                if (formatted !== null) {
                  this._logger.debug("Telegram tool step appended to progress trace", {
                    chatId, stepNumber, formattedLength: formatted.length,
                    stepLogsCountAfter: stepLogs.length, formattedPreview: formatted.slice(0, 180),
                  });
                } else if (toolCalls.length === 0) {
                  this._logger.debug("Telegram onStep received empty toolCalls", { chatId, stepNumber, stepLogsCount: stepLogs.length });
                }
              },
              compactionState,
            )
          : undefined;

      await this._mainAgent.initializeForChatAsync(chatId, sender, photoSender, onStepAsync, "telegram", fileSender);

      // Start typing indicator
      const typingInterval: ReturnType<typeof setInterval> = setInterval(async () => {
        try {
          await this._messagingService.sendChatActionAsync("telegram", chatId, "typing");
        } catch {
          // Silently ignore typing indicator failures
        }
      }, 5000);

      await this._messagingService.sendChatActionAsync("telegram", chatId, "typing").catch(() => {});

      try {
        const result: IAgentResult = await this._processWithContextRecoveryAsync(
          chatId,
          async (): Promise<IAgentResult> => await this._mainAgent.processMessageForChatAsync(
            chatId,
            incoming.text,
            pendingImageAttachments.length > 0 ? pendingImageAttachments : undefined,
          ),
          progress,
          "telegram_message",
        );

        // Prevent a slow heartbeat edit from overwriting the final status.
        await heartbeat?.stop();

        // Update progress message to done
        if (progressMsgId !== null) {
          const stepWord: string = result.stepsCount === 1 ? "step" : "steps";
          _appendCompactionIfNew(stepLogs, compactionState, chatId);
          const label: string = result.incomplete ? "⚠️ Incomplete" : "✅ Done";
          const doneProgressText: string = buildProgressText(`${label} (${result.stepsCount} ${stepWord})`);
          const edited: boolean = await _tryEditMessageTextAsync(
            ctx.api,
            this._logger,
            chatId,
            progressMsgId,
            doneProgressText,
            "HTML",
            result.incomplete ? "progress-incomplete" : "progress-done",
          );
          if (edited) {
            this._logger.debug(result.incomplete ? "Telegram progress marked incomplete" : "Telegram progress marked done", {
              chatId,
              stepsCount: result.stepsCount,
              progressLength: doneProgressText.length,
              hasTrace: stepLogs.length > 0,
            });
          }
        }

        // Send response
        if (result.text) {
          const thinkLeakInfo: { hasThinkTags: boolean; hasReasoningPhrases: boolean } =
            _detectThinkLeakInModelText(result.text);

          if (thinkLeakInfo.hasThinkTags || thinkLeakInfo.hasReasoningPhrases) {
            this._logger.info("Potential model thinking text detected in Telegram final reply", {
              chatId,
              hasThinkTags: thinkLeakInfo.hasThinkTags,
              hasReasoningPhrases: thinkLeakInfo.hasReasoningPhrases,
              responseLength: result.text.length,
              preview: result.text.slice(0, 180),
            });
          }

          const renderedText: string = result.text.trimStart().startsWith("<think>") && !result.text.includes("</think>")
            ? "The model did not finish generating an answer. Previous tool results are preserved; send continue to resume."
            : result.text;
          if (getTelegramRichMarkdown(renderedText) !== null) {
            // Use the same adapter and durable retry path as scheduled and queued replies.
            await this._messagingService.sendMessageAsync({
              text: renderedText,
              platform: "telegram",
              userId: chatId,
              replyToMessageId: String(message.message_id),
            });
          } else {
            const htmlText: string = markdownToTelegramHtml(_withSplitNotice(renderedText));
            const chunks: string[] = splitTelegramMessage(htmlText);
            for (let i: number = 0; i < chunks.length; i++) {
              const options: Record<string, unknown> = {
                parse_mode: "HTML",
              };
              if (i === 0) {
                options.reply_parameters = { message_id: message.message_id };
              }
              try {
                await ctx.reply(chunks[i], options);
              } catch (replyError: unknown) {
                const errorMsg: string = replyError instanceof Error ? replyError.message : String(replyError);

                // If the replied-to message was deleted (e.g. by /cancel), retry without reply_parameters
                if (errorMsg.includes("message to be replied not found") && options.reply_parameters) {
                  delete options.reply_parameters;
                  try {
                    await ctx.reply(chunks[i], options);
                  } catch {
                    // Last resort: try plain text without reply
                    const plainText: string = stripAllHtml(chunks[i]);
                    await this._queueTelegramMessageFallbackAsync(chatId, plainText, "final-response-reply-missing");
                  }
                } else {
                  // HTML parse error or other issue — fall back to plain text
                  this._logger.warn("Telegram HTML parse error, falling back to plain text", {
                    error: errorMsg,
                  });
                  const plainText: string = stripAllHtml(chunks[i]);
                  const fallbackOptions: Record<string, unknown> =
                    i === 0 ? { reply_parameters: { message_id: message.message_id } } : {};
                  try {
                    await ctx.reply("⚠️ Formatting error, showing plain text:", fallbackOptions);
                    await ctx.reply(plainText, fallbackOptions);
                  } catch {
                    // If even fallback fails (deleted message), send without reply
                    await this._queueTelegramMessageFallbackAsync(
                      chatId,
                      "⚠️ Formatting error, showing plain text:",
                      "formatting-fallback-notice",
                    );
                    await this._queueTelegramMessageFallbackAsync(chatId, plainText, "formatting-fallback-plain");
                  }
                }
              }
            }
          }
        }

        this._logger.info("Telegram message processed", {
          chatId,
          stepsCount: result.stepsCount,
          responseLength: result.text.length,
        });
      } finally {
        clearInterval(typingInterval);
      }
    } catch (error: unknown) {
      await heartbeat?.stop();
      // Update progress message to error state
      if (progressMsgId !== null) {
        _appendCompactionIfNew(stepLogs, compactionState, chatId);
        const errorProgressText: string = buildProgressText("❌ Error");
        const edited: boolean = await _tryEditMessageTextAsync(
          ctx.api,
          this._logger,
          chatId,
          progressMsgId,
          errorProgressText,
          "HTML",
          "progress-error",
        );
        if (edited) {
          this._logger.debug("Telegram progress marked error", {
            chatId,
            progressLength: errorProgressText.length,
            hasTrace: stepLogs.length > 0,
          });
        }
      }

      const errorDetails: IAiErrorDetails = extractAiErrorDetails(error);
      const logMessage: string = formatAiErrorForLog(errorDetails);

      this._logger.error("Error processing Telegram message", {
        chatId,
        error: logMessage,
        statusCode: errorDetails.statusCode,
        provider: errorDetails.provider,
        model: errorDetails.model,
        retryable: errorDetails.isRetryable,
      });

      try {
        const userMessage: string = formatAiErrorForUser(errorDetails);
        await ctx.reply(userMessage);
      } catch (replyError: unknown) {
        this._logger.error("Failed to send error reply", {
          chatId,
          error: replyError instanceof Error ? replyError.message : String(replyError),
        });
        const userMessage: string = formatAiErrorForUser(errorDetails);
        await this._queueTelegramMessageFallbackAsync(chatId, userMessage, "error-reply");
      }
    } finally {
      await heartbeat?.stop();
      await this._drainQueuedMessagesAsync(chatId);
      this._processing.delete(chatId);
      this._inFlightMessageIdByChat.delete(chatId);
    }
  }

  public async handleImageMessageAsync(ctx: Context): Promise<void> {
    const message = ctx.message;
    if (!message) {
      return;
    }

    const chatId: string = String(message.chat.id);

    try {
      if (!(await this._isAuthorizedAsync(chatId))) {
        return;
      }

      await this._maybeNotifyPromptUpdateAsync(ctx, chatId);

      if (!this._channelRegistry.hasChannel("telegram", chatId)) {
        await this._channelRegistry.registerChannelAsync("telegram", chatId, {
          permission: "full",
          receiveNotifications: true,
        });
        this._logger.info("Auto-registered Telegram channel", { chatId });
      }

      if (!AiProviderService.getInstance().getSupportsVision()) {
        await this._safeReplyOrQueueAsync(
          ctx,
          chatId,
          "Image analysis is currently unavailable because the active model does not support vision. " +
            "Switch to a vision-capable model/provider and try again.",
        );
        return;
      }

      const extraction = await this._extractTelegramImageAsync(ctx);
      if (!extraction) {
        return;
      }

      const maxImageBytes: number = 10 * 1024 * 1024;
      let imageBuffer: Buffer = extraction.imageBuffer;
      let resolvedMediaType: string = extraction.mediaType;

      if (imageBuffer.length > maxImageBytes) {
        const compressed: Buffer = await compressImageToLimitAsync(imageBuffer, maxImageBytes);
        if (compressed !== imageBuffer) {
          imageBuffer = compressed;
          resolvedMediaType = "image/jpeg";
        }
      }

      if (imageBuffer.length > maxImageBytes) {
        await this._safeReplyOrQueueAsync(
          ctx,
          chatId,
          `Image is too large (${imageBuffer.length} bytes) and could not be compressed below ${maxImageBytes} bytes.`,
        );
        return;
      }

      const uploadsDir: string = getUploadsDir();
      await ensureDirectoryExistsAsync(uploadsDir);

      const now: Date = new Date();
      const extension: string = getImageExtensionForMimeType(resolvedMediaType);
      const preferredName: string = extraction.originalFileName
        ? sanitizeImageFileName(extraction.originalFileName)
        : `telegram_${chatId}_${now.getTime()}${extension}`;

      const fileNameWithExt: string = preferredName.includes(".")
        ? preferredName
        : `${preferredName}${extension}`;

      const uniquePath: string = await getUniqueUploadPathAsync(fileNameWithExt);
      await writeFile(uniquePath, imageBuffer);
      const imageAttachment: IChatImageAttachment = {
        imageBuffer,
        mediaType: resolvedMediaType,
      };
      let combinedImageAttachments: IChatImageAttachment[] = [imageAttachment];

      const previousPending: IPendingTelegramImage | undefined = this._pendingImagesByChat.get(chatId);
      if (previousPending) {
        clearTimeout(previousPending.timer);
        this._pendingImagesByChat.delete(chatId);
        combinedImageAttachments = [...previousPending.imageAttachments, imageAttachment];
      }

      const captionText: string = extraction.captionText ?? "";

      if (captionText.length > 0) {
        await this._enqueueOrProcessPromptAsync(chatId, captionText, null, combinedImageAttachments);
        return;
      }

      const timer: NodeJS.Timeout = setTimeout((): void => {
        void this._autoAnalyzePendingImageAsync(chatId).catch((error: unknown): void => {
          this._logger.error("Failed to auto-analyze pending image", {
            chatId,
            error: extractErrorMessage(error),
          });
        });
      }, 2000);

      this._pendingImagesByChat.set(chatId, {
        imageAttachments: combinedImageAttachments,
        timer,
      });

      this._logger.info("Telegram image saved and queued for normal multimodal processing", {
        chatId,
        savedPath: uniquePath,
        mediaType: resolvedMediaType,
        hasCaption: false,
        pendingImageCount: combinedImageAttachments.length,
      });
    } catch (error: unknown) {
      this._logger.error("Failed to handle Telegram image message", {
        chatId,
        error: extractErrorMessage(error),
      });
      await this._queueTelegramMessageFallbackAsync(
        chatId,
        `Failed to process image: ${extractErrorMessage(error)}`,
        "image-error",
      );
    }
  }

  public async handleCancelCommandAsync(ctx: Context): Promise<void> {
    const message = ctx.message;

    if (!message || !("chat" in message)) {
      return;
    }

    const chatId: string = String(message.chat.id);

    const pendingImage: IPendingTelegramImage | undefined = this._pendingImagesByChat.get(chatId);
    if (pendingImage) {
      clearTimeout(pendingImage.timer);
      this._pendingImagesByChat.delete(chatId);
    }

    const stopped: boolean = this._mainAgent.stopChat(chatId);
    let deletedInFlightMessage: boolean = false;
    let droppedQueuedMessages: number = 0;

    const inFlightMessageId: number | undefined = this._inFlightMessageIdByChat.get(chatId);
    if (inFlightMessageId !== undefined) {
      deletedInFlightMessage = await this._tryDeleteTelegramMessageAsync(ctx, chatId, inFlightMessageId);
      this._inFlightMessageIdByChat.delete(chatId);
    }

    // Clear ALL queued messages (not just drop the latest)
    const pendingForChat: IPendingTelegramMessage[] = this._pendingMessages.get(chatId) ?? [];
    if (pendingForChat.length > 0) {
      // Delete all queued prompt messages best-effort
      for (const queuedMessage of pendingForChat) {
        if (queuedMessage.messageId === null) {
          continue;
        }
        const deleted = await this._tryDeleteTelegramMessageAsync(ctx, chatId, queuedMessage.messageId);
        if (deleted) {
          droppedQueuedMessages++;
        }
      }
      // Clear the entire queue
      this._pendingMessages.delete(chatId);
    }

    this._logger.info("Cancel processed", {
      chatId,
      stopped,
      deletedInFlightMessage,
      droppedQueuedMessages,
    });

    const responseText: string = _buildCancelResponseText(stopped, deletedInFlightMessage, droppedQueuedMessages);
    await this._safeReplyOrQueueAsync(ctx, chatId, responseText);
  }

  //#endregion Public Methods

  //#region Private Methods

  private async _loadKnownChatIdsAsync(): Promise<void> {
    try {
      if (existsSync(this._chatIdsFilePath)) {
        const data = await readFile(this._chatIdsFilePath, "utf-8");
        const chatIds: string[] = JSON.parse(data);
        this._knownChatIds = new Set(chatIds);
        this._logger.info(`Loaded ${chatIds.length} known Telegram chat IDs`);
      }
    } catch (error) {
      this._logger.warn("Failed to load known Telegram chat IDs", {
        error: extractErrorMessage(error),
      });
    }
  }

  private async _saveKnownChatIdsAsync(): Promise<void> {
    try {
      const dir = dirname(this._chatIdsFilePath);
      if (!existsSync(dir)) {
        await mkdir(dir, { recursive: true });
      }
      const chatIds = Array.from(this._knownChatIds);
      await writeFile(this._chatIdsFilePath, JSON.stringify(chatIds, null, 2));
    } catch (error) {
      this._logger.warn("Failed to save known Telegram chat IDs", {
        error: extractErrorMessage(error),
      });
    }
  }

  private async _maybeNotifyPromptUpdateAsync(ctx: Context, chatId: string): Promise<void> {
    if (this._config?.ownerId !== chatId || this._promptUpdateNoticeSentToChatIds.has(chatId)) {
      return;
    }

    try {
      const shouldNotify: boolean = await PromptService.getInstance().isPromptUpdateRecommendedAsync();
      if (!shouldNotify) {
        return;
      }

      this._promptUpdateNoticeSentToChatIds.add(chatId);
      await this._safeReplyOrQueueAsync(ctx, chatId, PROMPT_UPDATE_NOTICE_TEXT);
    } catch (error: unknown) {
      this._logger.warn("Failed to evaluate prompt update recommendation", {
        chatId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async _safeReplyOrQueueAsync(
    ctx: Context,
    chatId: string,
    message: string,
    options?: Record<string, unknown>,
  ): Promise<void> {
    try {
      await ctx.reply(message, options);
    } catch {
      await this._queueTelegramMessageFallbackAsync(chatId, message, "safe-reply");
    }
  }

  private async _queueTelegramMessageFallbackAsync(
    chatId: string,
    message: string,
    source: string,
  ): Promise<void> {
    try {
      const fallbackMessageId: string | null = await this._messagingService.sendMessageAsync({
        text: message,
        platform: "telegram",
        userId: chatId,
        replyToMessageId: null,
      });

      const queuedForRetry: boolean =
        typeof fallbackMessageId === "string" && fallbackMessageId.startsWith("tgout-");

      if (queuedForRetry) {
        this._logger.warn("Direct Telegram reply failed; queued for retry", {
          chatId,
          source,
          queuedId: fallbackMessageId,
        });
      } else {
        this._logger.info("Direct Telegram reply failed; fallback sent immediately", {
          chatId,
          source,
          messageId: fallbackMessageId,
        });
      }
    } catch (queueError: unknown) {
      this._logger.error("Failed to queue Telegram fallback message", {
        chatId,
        source,
        error: extractErrorMessage(queueError),
      });
    }
  }


  private async _processWithContextRecoveryAsync(
    chatId: string,
    runAsync: () => Promise<IAgentResult>,
    progress: ReturnType<typeof createChatProgress>,
    source: "telegram_message" | "merged_queue_text" | "merged_queue_image",
  ): Promise<IAgentResult> {
    try {
      return await progress.active.run(runAsync);
    } catch (processingError: unknown) {
      const isContextExceeded: boolean = isContextExceededTelegramError(processingError);
      if (!isContextExceeded) {
        throw processingError;
      }

      this._logger.warn("Telegram processing hit context limit, attempting recovery compaction", {
        chatId,
        source,
        error: processingError instanceof Error ? processingError.message : String(processingError),
      });

      const compactResult = await this._mainAgent.compactSessionMessagesForChatAsync(chatId);
      if (!compactResult.compacted) {
        throw processingError;
      }

      this._logger.info("Retrying Telegram processing after session compaction", {
        chatId,
        source,
      });

      return await progress.active.run(runAsync);
    }
  }

  private async _processMergedQueuedMessageAsync(
    chatId: string,
    queuedMessages: IPendingTelegramMessage[],
  ): Promise<void> {
    if (queuedMessages.length === 0) {
      return;
    }

    let progressMsgId: number | null = null;
    let heartbeat: ReturnType<typeof _startTelegramProgressHeartbeat> | undefined;
    const stepLogs: string[] = [];
    const existingCompactionEvent = StatusService.getInstance().getChatCompaction(chatId);
    const compactionState: { lastSeenAt: number } = {
      lastSeenAt: existingCompactionEvent?.at ?? 0,
    };

    const progress = createChatProgress(chatId, stepLogs);
    const buildProgressText = progress.render;

    const hasAnyImageAttachment: boolean = queuedMessages.some(
      (queuedMessage: IPendingTelegramMessage): boolean => queuedMessage.imageAttachments.length > 0,
    );
    const mergedText: string = hasAnyImageAttachment
      ? ""
      : queuedMessages.map((queuedMessage: IPendingTelegramMessage): string => queuedMessage.text).join("\n");
    const bot: Bot | null = this._bot;

    try {
      this._logger.info("Processing merged queued Telegram messages", {
        chatId,
        mergedLength: mergedText.length,
      });

      const sender = this._messagingService.createSenderForChat("telegram", chatId);
      const photoSender = this._messagingService.createPhotoSenderForChat("telegram", chatId);
      const fileSender = this._messagingService.createFileSenderForChat("telegram", chatId);

      if (bot) {
        try {
          const progressMessage = await bot.api.sendMessage(chatId, "⚙️ Working...", { parse_mode: "HTML" });
          progressMsgId = progressMessage.message_id;
        } catch (progressError: unknown) {
          this._logger.warn("Failed to send queued Telegram progress message", {
            chatId,
            error: progressError instanceof Error ? progressError.message : String(progressError),
          });
        }
      }

      if (progressMsgId !== null && bot) {
        heartbeat = _startTelegramProgressHeartbeat(
          progressMsgId, bot.api, chatId, this._logger, buildProgressText,
        );
      }

      const onStepAsync: OnStepCallback | undefined =
        heartbeat
          ? createProgressOnStep(chatId, stepLogs, heartbeat.step, undefined, undefined, compactionState)
          : undefined;

      await this._mainAgent.initializeForChatAsync(chatId, sender, photoSender, onStepAsync, "telegram", fileSender);

      await this._messagingService.sendChatActionAsync("telegram", chatId, "typing").catch(() => {});

      if (!hasAnyImageAttachment) {
        const result: IAgentResult = await this._processWithContextRecoveryAsync(
          chatId,
          async (): Promise<IAgentResult> => await this._mainAgent.processMessageForChatAsync(chatId, mergedText),
          progress,
          "merged_queue_text",
        );

        await heartbeat?.stop();
        if (result.text) {
          await sender(result.text);
        }

        if (progressMsgId !== null && bot) {
          const stepWord: string = result.stepsCount === 1 ? "step" : "steps";
          await _tryEditMessageTextAsync(
            bot.api,
            this._logger,
            chatId,
            progressMsgId,
            ((): string => {
              _appendCompactionIfNew(stepLogs, compactionState, chatId);
              return buildProgressText(`✅ Done (${result.stepsCount} ${stepWord})`);
            })(),
            "HTML",
            "queue-progress-done",
          );
        }

        this._logger.info("Merged queued Telegram messages processed", {
          chatId,
          stepsCount: result.stepsCount,
          responseLength: result.text.length,
        });
        return;
      }

      let processedCount: number = 0;
      let totalStepsCount: number = 0;
      for (const queuedMessage of queuedMessages) {
        const result: IAgentResult = await this._processWithContextRecoveryAsync(
          chatId,
          async (): Promise<IAgentResult> => await this._mainAgent.processMessageForChatAsync(
            chatId,
            queuedMessage.text,
            queuedMessage.imageAttachments.length > 0 ? queuedMessage.imageAttachments : undefined,
          ),
          progress,
          "merged_queue_image",
        );

        if (result.text) {
          await sender(result.text);
        }

        processedCount++;
        totalStepsCount += result.stepsCount;
      }

      await heartbeat?.stop();
      if (progressMsgId !== null && bot) {
        const stepWord: string = totalStepsCount === 1 ? "step" : "steps";
        await _tryEditMessageTextAsync(
          bot.api,
          this._logger,
          chatId,
          progressMsgId,
          ((): string => {
            _appendCompactionIfNew(stepLogs, compactionState, chatId);
            return buildProgressText(`✅ Done (${totalStepsCount} ${stepWord})`);
          })(),
          "HTML",
          "queue-progress-done-images",
        );
      }

      this._logger.info("Merged queued Telegram messages processed", {
        chatId,
        queuedCount: queuedMessages.length,
        processedCount,
        includedImages: hasAnyImageAttachment,
      });
    } catch (error: unknown) {
      await heartbeat?.stop();
      const errorDetails: IAiErrorDetails = extractAiErrorDetails(error);
      const logMessage: string = formatAiErrorForLog(errorDetails);

      this._logger.error("Error processing merged queued Telegram messages", {
        chatId,
        error: logMessage,
        statusCode: errorDetails.statusCode,
        provider: errorDetails.provider,
        model: errorDetails.model,
        retryable: errorDetails.isRetryable,
      });

      if (progressMsgId !== null && bot) {
        await _tryEditMessageTextAsync(
          bot.api,
          this._logger,
          chatId,
          progressMsgId,
          ((): string => {
            _appendCompactionIfNew(stepLogs, compactionState, chatId);
            return buildProgressText("❌ Error");
          })(),
          "HTML",
          "queue-progress-error",
        );
      }
    } finally {
      await heartbeat?.stop();
    }
  }

  private async _autoAnalyzePendingImageAsync(chatId: string): Promise<void> {
    const pending: IPendingTelegramImage | undefined = this._pendingImagesByChat.get(chatId);
    if (!pending) {
      return;
    }

    this._pendingImagesByChat.delete(chatId);

    await this._enqueueOrProcessPromptAsync(chatId, "", null, pending.imageAttachments);
  }

  private async _extractTelegramImageAsync(
    ctx: Context,
  ): Promise<{ imageBuffer: Buffer; mediaType: string; originalFileName: string | null; captionText: string | null } | null> {
    const message = ctx.message;
    if (!message) {
      return null;
    }

    let fileId: string | null = null;
    let mediaType: string = "image/jpeg";
    let originalFileName: string | null = null;

    if ("photo" in message && Array.isArray(message.photo) && message.photo.length > 0) {
      const largestPhoto = message.photo[message.photo.length - 1];
      fileId = largestPhoto.file_id;
      mediaType = "image/jpeg";
      originalFileName = null;
    } else if ("document" in message && message.document) {
      const doc = message.document;
      const mimeType: string = doc.mime_type ?? "";
      if (!mimeType.startsWith("image/")) {
        return null;
      }
      fileId = doc.file_id;
      mediaType = mimeType;
      originalFileName = doc.file_name ?? null;
    }

    if (!fileId || !this._config) {
      return null;
    }

    const file = await ctx.api.getFile(fileId);
    if (!file.file_path) {
      throw new Error("Telegram API did not return file_path for image.");
    }

    const url: string = `https://api.telegram.org/file/bot${this._config.botToken}/${file.file_path}`;
    const response: Response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Failed to download Telegram image (${response.status} ${response.statusText}).`);
    }

    const arrayBuffer: ArrayBuffer = await response.arrayBuffer();
    const imageBuffer: Buffer = Buffer.from(arrayBuffer);

    return {
      imageBuffer,
      mediaType,
      originalFileName,
      captionText: ("caption" in message && typeof message.caption === "string") ? message.caption : null,
    };
  }

  private async _enqueueOrProcessPromptAsync(
    chatId: string,
    promptText: string,
    messageId: number | null,
    imageAttachments: IChatImageAttachment[],
  ): Promise<void> {
    const queueCommandText: string | null = _parseQueueCommand(promptText);
    const effectivePromptText: string = queueCommandText !== null ? queueCommandText : promptText;

    if (this._processing.has(chatId)) {
      const pendingForChat: IPendingTelegramMessage[] = this._pendingMessages.get(chatId) ?? [];
      pendingForChat.push({
        text: effectivePromptText,
        messageId,
        imageAttachments,
      });
      this._pendingMessages.set(chatId, pendingForChat);
      return;
    }

    this._processing.add(chatId);

    try {
      await this._processMergedQueuedMessageAsync(chatId, [{
        text: effectivePromptText,
        messageId,
        imageAttachments,
      }]);
      await this._drainQueuedMessagesAsync(chatId);
    } finally {
      this._processing.delete(chatId);
    }
  }

  private async _drainQueuedMessagesAsync(chatId: string): Promise<void> {
    while (true) {
      const pendingForChat: IPendingTelegramMessage[] | undefined = this._pendingMessages.get(chatId);

      if (!pendingForChat || pendingForChat.length === 0) {
        return;
      }

      this._pendingMessages.delete(chatId);
      await this._processMergedQueuedMessageAsync(chatId, pendingForChat);
    }
  }

  private async _tryDeleteTelegramMessageAsync(
    ctx: Context,
    chatId: string,
    messageId: number,
  ): Promise<boolean> {
    try {
      await ctx.api.deleteMessage(chatId, messageId);
      return true;
    } catch (error: unknown) {
      this._logger.warn("Failed to delete Telegram message during /cancel", {
        chatId,
        messageId,
        error: extractErrorMessage(error),
      });
      return false;
    }
  }

  private async _isAuthorizedAsync(chatId: string): Promise<boolean> {
    if (!this._config) return false;

    const allowedUsers = this._config.allowedUsers;

    if (allowedUsers && allowedUsers.length > 0) {
      return allowedUsers.includes(chatId);
    }

    if (this._knownChatIds.size === 0) {
      this._knownChatIds.add(chatId);
      await this._saveKnownChatIdsAsync();
      this._logger.info(`Registered first Telegram user: ${chatId}`);
      return true;
    }

    return this._knownChatIds.has(chatId);
  }

  //#endregion Private Methods
}

//#endregion TelegramHandler

//#region Private Functions

const RESPONSE_TRUNCATE_LENGTH: number = 5000;
const TOOL_ARG_LIMIT = 500;
const MAX_BLOCKQUOTE_LENGTH: number = 3000;

function _compactStepLogs(stepLogs: string[], maxLength: number): string[] {
  if (stepLogs.length === 0) return [];
  
  const result: string[] = [];
  let currentBlock = "";
  
  for (const log of stepLogs) {
    if (currentBlock.length + log.length + 1 > maxLength && currentBlock.length > 0) {
      result.push(currentBlock);
      currentBlock = log;
    } else {
      currentBlock = currentBlock.length === 0 ? log : currentBlock + "\n" + log;
    }
  }
  
  if (currentBlock.length > 0) {
    result.push(currentBlock);
  }
  
  return result;
}

// Show the kind of limit without putting tool output into the chat.
function _outputNotices(name: string, result: unknown): string[] {
  const labels: string[] = [];
  let value = result;
  if (name.startsWith("mcp.") && Array.isArray(result)) {
    if (result.some(part => typeof part?.text === "string" && part.text.startsWith("[Page limit reached at "))) labels.push("[page limit reached]");
    value = result[0]?.text;
  }
  if (name === "inspect_variable" && typeof value === "string" && /^\[variable [^\n]+; nextOffset: \d+;/.test(value)) {
    return ["[more saved text]"];
  }
  if (typeof value === "string" && value.startsWith('{"variable":')) {
    try { value = JSON.parse(value); } catch { return labels; }
  }
  if (!value || typeof value !== "object") return labels;
  if ("previewOnly" in value && value.previewOnly === true && "savedToVariable" in value) {
    labels.push("[result preview]");
  }
  if (name === "run_code" && "truncated" in value && value.truncated === true) {
    labels.push("fullOutputVariable" in value ? "[print preview]" : "[print truncated]");
  }
  return labels;
}

export function _formatProgressCall({ name, input, result }: IToolCallSummary): string {
  const key = TOOL_PRIMARY_KEY[name];
  const parts = [name];
  if (key && key in input) {
    const val = input[key];
    const arg = typeof val === "object" && val !== null ? JSON.stringify(val, null, 2) : String(val ?? "");
    parts.push(shortenForDisplay(arg, TOOL_ARG_LIMIT));
  }
  parts.push(..._outputNotices(name, result), _formatReasoningSuffix(input));
  return parts.filter(Boolean).join(" ");
}

function _withSplitNotice(text: string): string {
  if (text.length <= RESPONSE_TRUNCATE_LENGTH) {
    return text;
  }

  const notice: string = `\n\n<i>⚠️ Response split into multiple messages (${text.length} chars)</i>`;
  return text + notice;
}

function _buildCancelResponseText(
  stopped: boolean,
  deletedInFlightMessage: boolean,
  droppedQueuedMessages: number,
): string {
  if (!stopped && !deletedInFlightMessage && droppedQueuedMessages === 0) {
    return "Nothing to cancel.";
  }

  const details: string[] = [];
  if (stopped) {
    details.push("stopped current generation");
  }
  if (deletedInFlightMessage) {
    details.push("deleted progress message");
  }
  if (droppedQueuedMessages > 0) {
    details.push(`cleared ${droppedQueuedMessages} queued message${droppedQueuedMessages > 1 ? "s" : ""}`);
  }

  return `Cancelled: ${details.join(", ")}.`;
}

function _escapeTelegramHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function _formatReasoningSuffix(input: Record<string, unknown>): string {
  const reasoningValue: unknown = input.reasoning;

  if (typeof reasoningValue !== "string") {
    return "";
  }

  const trimmed: string = reasoningValue.trim();

  if (trimmed.length === 0) {
    return "";
  }

  const preview: string = shortenForDisplay(trimmed, 60);

  return `[reasoning: ${preview}]`;
}

function _detectThinkLeakInModelText(text: string): { hasThinkTags: boolean; hasReasoningPhrases: boolean } {
  const hasThinkTags: boolean = /<\/?(think|thinking|reasoning)>/i.test(text) ||
    /<\|channel>(thought|reasoning)/i.test(text) || /<channel\|>/i.test(text);
  const hasReasoningPhrases: boolean =
    /\b(the user is asking|i should|let me think|i need to|my approach)\b/i.test(text);

  return {
    hasThinkTags,
    hasReasoningPhrases,
  };
}

export async function _tryEditMessageTextAsync(
  editApi: { editMessageText: (chatId: string, messageId: number, text: string, options?: Record<string, unknown>) => Promise<unknown> },
  logger: LoggerService,
  chatId: string,
  messageId: number,
  text: string,
  parseMode: "HTML" | undefined,
  source: string,
  onRateLimit?: (seconds: number) => void,
): Promise<boolean> {
  try {
    await editApi.editMessageText(chatId, messageId, text, { parse_mode: parseMode });
    return true;
  } catch (error: unknown) {
    const errorMessage: string = error instanceof Error ? error.message : String(error);
    if (onRateLimit && error instanceof GrammyError && error.error_code === 429) {
      onRateLimit(error.parameters.retry_after ?? 30);
      return false;
    }
    // Telegram reports `MESSAGE_TOO_LONG` (underscored) in grammY errors, so
    // normalize separators before matching prose-style messages.
    const lowerError: string = errorMessage.toLowerCase().replaceAll("_", " ");

    if (lowerError.includes("message is not modified") || lowerError.includes("message not modified")) {
      logger.debug("Telegram editMessageText skipped (not modified)", {
        chatId,
        messageId,
        source,
      });
      return true;
    }

    if (lowerError.includes("message too long") || lowerError.includes("too long")) {
      const truncated: string = _truncateForEdit(text, TELEGRAM_EDIT_MAX_LENGTH);
      if (truncated !== text) {
        try {
          await editApi.editMessageText(chatId, messageId, truncated, { parse_mode: parseMode });
          logger.debug("Telegram editMessageText succeeded after truncation", {
            chatId,
            messageId,
            source,
            originalLength: text.length,
            truncatedLength: truncated.length,
          });
          return true;
        } catch (retryError: unknown) {
          const retryMessage: string = retryError instanceof Error ? retryError.message : String(retryError);
          if (retryMessage.toLowerCase().includes("message is not modified") || retryMessage.toLowerCase().includes("message not modified")) {
            logger.debug("Telegram editMessageText skipped after truncation (not modified)", {
              chatId,
              messageId,
              source,
            });
            return true;
          }
          logger.warn("Telegram editMessageText failed even after truncation", {
            chatId,
            messageId,
            source,
            error: retryMessage,
          });
          return false;
        }
      }
      logger.warn("Telegram editMessageText failed: message too long (truncation gave same result)", {
        chatId,
        messageId,
        source,
        textLength: text.length,
      });
      return false;
    }

    logger.warn("Telegram editMessageText failed", {
      chatId,
      messageId,
      source,
      error: errorMessage,
    });
    return false;
  }
}

function _truncateForEdit(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }

  const notice: string = " [truncated]";
  const noticeLength: number = notice.length;
  const availableLength: number = maxLength - noticeLength;

  if (availableLength <= 0) {
    return text.slice(0, Math.max(0, maxLength - 1)) + "…";
  }

  return text.slice(0, availableLength) + notice;
}

//#endregion Private Functions
