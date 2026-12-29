import { existsSync as webExists, readFileSync as readWebFile } from "node:fs";
import "./env.js";
import { createServer } from "node:http";
import fs from "node:fs/promises";
import crypto from "node:crypto";
import path from "node:path";
import { Server as SocketIOServer } from "socket.io";
import { ConfigService } from "./services/config.service.js";
import { prepareRuntimeDataAsync } from "./migrations/data-migrations.js";
import { assertDatabasePathMigrationReadyAsync } from "./migrations/database-path-migrations.js";
import { StartupActivationGate, validateStartupMessagingAsync } from "./services/startup-activation-gate.js";
import { reportServiceReadiness } from "./utils/service-readiness.js";
import { LoggerService } from "./services/logger.service.js";
import { SkillLoaderService } from "./services/skill-loader.service.js";
import { AiProviderService } from "./services/ai-provider.service.js";
import { PromptService } from "./services/prompt.service.js";
import { EmbeddingService } from "./services/embedding.service.js";
import { VectorStoreService } from "./services/vector-store.service.js";
import { startReleaseNotifications } from "./services/release-notifications.js";
import { SchedulerService } from "./services/scheduler.service.js";
import { MessagingService } from "./services/messaging.service.js";
import { ChannelRegistryService } from "./services/channel-registry.service.js";
import { McpRegistryService } from "./services/mcp-registry.service.js";
import { McpService } from "./services/mcp.service.js";
import * as toolRegistry from "./helpers/tool-registry.js";
import { CronAgent } from "./agent/cron-agent.js";
import { MainAgent } from "./agent/main-agent.js";
import { BrainInterfaceService } from "./brain-interface/service.js";
import { StatusService } from "./services/status.service.js";
import { telegramPlatform } from "./platforms/telegram/index.js";
import { discordPlatform } from "./platforms/discord/index.js";
import type { IPlatformDeps } from "./platforms/types.js";
import type { IConfig, IScheduledTask, IExecutionContext } from "./shared/types/index.js";
import { getBaseDir, getJobLogsDir, getBrainInterfaceTokenFilePath, ensureAllDirectoriesAsync, ensureDirectoryExistsAsync } from "./utils/paths.js";
import { ensureDefaultDatabaseAsync } from "./helpers/litesql.js";
import { executeCronTaskAsync } from "./executors/cron-task-executor.js";
import { extractErrorMessage } from "./utils/error.js";
import { TelegramHandler } from "./platforms/telegram/handler.js";
import { generateJwtToken, type IJwtPayload } from "./utils/jwt.js";
import { notifySchedulerChannelsWithDedupAsync } from "./utils/scheduler-notifications.js";
import { autoSetupSkillsAsync } from "./helpers/skill-auto-setup.js";
import { registerRunTimedExecutor } from "./executors/run-timed-port.js";

const BRAIN_INTERFACE_PORT: number = parseInt(process.env.BRAIN_INTERFACE_PORT ?? "3001", 10);

function createBrainInterfaceJwtSecret(): string {
  return crypto.randomBytes(48).toString("base64url");
}

//#region Main

async function mainAsync(): Promise<void> {
  // Validate stored data before any service can rewrite files or execute tasks.
  const stopDuringStartup = (): never => process.exit(1);
  process.on("SIGINT", stopDuringStartup);
  process.on("SIGTERM", stopDuringStartup);
  const webFile = path.join(getBaseDir(), "web-chat.json");
  const webSettings = webExists(webFile) ? JSON.parse(readWebFile(webFile, "utf8")) : {};
  const webHost = process.env.WEB_CHAT_HOST || webSettings.host;
  const webPort = Number(process.env.WEB_CHAT_PORT || webSettings.port || 7011);
  if (webHost && (!Number.isInteger(webPort) || webPort < 1024 || webPort > 65535)) throw Error("Invalid web port");
  const activation = await StartupActivationGate.createAsync(getBaseDir());
  await assertDatabasePathMigrationReadyAsync(getBaseDir());
  await prepareRuntimeDataAsync(getBaseDir());

  // 1. Load config
  const configService: ConfigService = ConfigService.getInstance();

  await configService.initializeAsync();

  let config: IConfig = configService.getConfig();

  let brainJwtSecret: string = config.brainInterface.jwtSecret;
  const brainJwtIssuer: string = config.brainInterface.jwtIssuer;
  const brainJwtAudience: string = config.brainInterface.jwtAudience;

  if (brainJwtSecret === "replace-with-generated-secret") {
    brainJwtSecret = createBrainInterfaceJwtSecret();
    await configService.updateConfigAsync({
      brainInterface: {
        jwtSecret: brainJwtSecret,
        jwtIssuer: brainJwtIssuer,
        jwtAudience: brainJwtAudience,
      },
    });
    config = configService.getConfig();
  }

  // 2. Initialize logger
  const logger: LoggerService = LoggerService.getInstance();

  await logger.initializeAsync(config.logging.level);

  // Ensure runtime directories exist (including sessions/) before agents start.
  await ensureAllDirectoriesAsync();

  const tokenFilePath: string = getBrainInterfaceTokenFilePath();
  const tokenDirPath: string = path.dirname(tokenFilePath);
  const nowEpochSeconds: number = Math.floor(Date.now() / 1000);
  const adminPayload: IJwtPayload = {
    iss: config.brainInterface.jwtIssuer,
    aud: config.brainInterface.jwtAudience,
    sub: "brain-interface-ui",
    iat: nowEpochSeconds,
    exp: nowEpochSeconds + (60 * 60 * 24 * 365),
  };
  const adminToken: string = generateJwtToken(adminPayload, brainJwtSecret);

  await ensureDirectoryExistsAsync(tokenDirPath);
  await fs.writeFile(tokenFilePath, `${adminToken}\n`, {
    encoding: "utf-8",
    mode: 0o600,
  });

  // Enable CLI status output (spinner/status line)
  const statusService: StatusService = StatusService.getInstance();
  statusService.enableCliOutput(true);

  // 2.5. Ensure default database exists (single database architecture)
  await ensureDefaultDatabaseAsync();

  logger.info("Default database ensured.");

  logger.info("BlackDogBot daemon starting...");
  logger.info("BrainInterface JWT token is ready for UI login", {
    tokenFilePath,
    hint: "Paste this token into the Brain Interface auth field. It is persisted in browser localStorage.",
  });

  // 2.5. Catch unhandled promise rejections
  process.on("unhandledRejection", (reason: unknown): void => {
    logger.error("Unhandled promise rejection", {
      reason: reason instanceof Error ? reason.message : String(reason),
    });
  });

  // 3. Initialize prompt service
  const promptService: PromptService = PromptService.getInstance();

  await promptService.initializeAsync();

  logger.info("Prompt service initialized.");

  // 4. Initialize AI provider
  const aiProviderService: AiProviderService = AiProviderService.getInstance();

  await aiProviderService.initializeAsync(config.ai);

  logger.info("AI provider initialized.", { 
    provider: config.ai.provider,
    contextWindow: aiProviderService.getContextWindow(),
  });

  // 5. Initialize embeddings and vector store (only if embeddingProvider is explicitly configured)
  const embeddingProvider = config.knowledge.embeddingProvider;

  if (embeddingProvider) {
    const embeddingService: EmbeddingService = EmbeddingService.getInstance();
    const embeddingOpenRouterApiKey: string | undefined =
      config.knowledge.embeddingOpenRouterApiKey ?? config.ai.openrouter?.apiKey;

    await embeddingService.initializeAsync(
      config.knowledge.embeddingModelPath,
      config.knowledge.embeddingDtype,
      config.knowledge.embeddingDevice,
      embeddingProvider,
      config.knowledge.embeddingOpenRouterModel,
      embeddingOpenRouterApiKey,
    );

    logger.info("Embedding service initialized.");

    const vectorStoreService: VectorStoreService = VectorStoreService.getInstance();

    await vectorStoreService.initializeAsync(
      config.knowledge.lancedbPath,
      embeddingService.getDimension(),
    );

    logger.info("Vector store initialized.");

    logger.info("Knowledge helpers initialized.");
  } else {
    logger.info("Knowledge features disabled (embeddingProvider not configured).");
  }

  // Bind the real listening port during validation, but reject connections.
  // No message update is fetched or acknowledged until approval is durable.
  const httpServer = createServer();
  const io: SocketIOServer = new SocketIOServer(httpServer, {
    cors: { origin: "*", methods: ["GET", "POST"] },
  });
  let processingEnabled = false;
  io.use((_socket, next): void => {
    next(processingEnabled ? undefined : new Error("BlackDogBot is starting. Retry after activation completes."));
  });
  await new Promise<void>((resolve, reject): void => {
    httpServer.once("error", reject);
    const ready = (): void => {
      httpServer.off("error", reject);
      resolve();
    };
    if (webHost) httpServer.listen(BRAIN_INTERFACE_PORT, "127.0.0.1", ready);
    else httpServer.listen(BRAIN_INTERFACE_PORT, ready);
  });
  logger.info("BrainInterface port bound.", { port: BRAIN_INTERFACE_PORT });

  if (activation.isPending()) {
    await validateStartupMessagingAsync(config);
    await activation.markReadyAsync();
    await activation.waitForAcceptanceAsync();
  }

  // Everything below may run code, consume incoming messages, or send output.
  // Keep this entire section after the guarded-activation barrier.
  // 6. Initialize skill loader
  const skillLoaderService: SkillLoaderService = SkillLoaderService.getInstance();
  const skipOsCheck = config.skills.skipOsCheck;
  const skillDependencyConfig: Record<string, unknown> = { ...config };

  await skillLoaderService.loadAllSkillsAsync(
    config.skills.directories,
    skipOsCheck,
    config.skills.allowedInstallKinds,
    skillDependencyConfig,
    config.skills.installTimeout,
  );
  await skillLoaderService.startWatching();

  logger.info("Skill loader initialized.", {
    skillCount: skillLoaderService.getAllSkills().length,
  });

  // 7. Initialize messaging service
  const messagingService: MessagingService = MessagingService.getInstance();
  await messagingService.initializeTelegramOutboxAsync(config.scheduler.telegramOutboxMaxPerChat ?? 10);

  logger.info("Messaging service initialized.");

  // 7.5. Initialize channel registry (for permissions and notifications)
  const channelRegistry = ChannelRegistryService.getInstance();
  await channelRegistry.initializeAsync();

  logger.info("Channel registry initialized.", {
    channelCount: channelRegistry.getAllChannels().length,
    notificationChannelCount: channelRegistry.getNotificationChannels().length,
  });

  // 7.6. Initialize MCP server registry and connect to servers
  const mcpRegistry = McpRegistryService.getInstance();
  await mcpRegistry.initializeAsync();

  const mcpService = McpService.getInstance();
  await mcpService.refreshAsync();

  const mcpResults = mcpService.getServerResults();
  for (const [serverId, result] of mcpResults) {
    if (result.error) {
      logger.warn("MCP server connection failed", { serverId, error: result.error });
    } else {
      logger.info("MCP server connected", {
        serverId,
        tools: result.loadedToolNames.length,
        warnings: result.warnings.length,
      });
    }
  }

  const notifyAllChannelsAsync = async (
    message: string,
    errorPrefix: string,
  ): Promise<void> => {
    const notificationChannels = channelRegistry.getNotificationChannels();

    for (const channel of notificationChannels) {
      try {
        const sender = messagingService.createSenderForChat(channel.platform, channel.channelId);
        await sender(message);
      } catch (sendError: unknown) {
        logger.error(`${errorPrefix} ${channel.platform}:${channel.channelId}`, {
          error: extractErrorMessage(sendError),
        });
      }
    }
  };

  const notifySchedulerChannelsAsync = async (
    message: string,
    errorPrefix: string,
    taskId?: string,
    fallbackSuccessMessage?: string,
    fallbackFailureMessage?: string,
    logInvalidChannelWarning?: boolean,
  ): Promise<void> => {
    const notificationChannels = channelRegistry.getNotificationChannels();

    await notifySchedulerChannelsWithDedupAsync(
      notificationChannels,
      message,
      {
        errorPrefix,
        taskId,
        fallbackSuccessMessage,
        fallbackFailureMessage,
        logInvalidChannelWarning,
      },
      {
        hasAdapter: (platform) => messagingService.hasAdapter(platform),
        sendToChannelAsync: async (platform, channelId, outgoingMessage): Promise<void> => {
          const sender = messagingService.createSenderForChat(platform, channelId);
          await sender(outgoingMessage);
        },
        getKnownTelegramChatIds: (): string[] => TelegramHandler.getInstance().getKnownChatIds(),
        logger,
      },
    );
  };

  await autoSetupSkillsAsync(config, logger, notifyAllChannelsAsync);

  // 8. Initialize platform dependencies
  const platformDeps: IPlatformDeps = {
    mainAgent: MainAgent.getInstance(),
    channelRegistry,
    messagingService,
    toolRegistry,
    logger,
  };

  // 8.5. Initialize Telegram bot (if configured)
  if (config.telegram && telegramPlatform.isEnabled?.(config.telegram)) {
    await telegramPlatform.initialize(config.telegram, platformDeps);
    logger.info("Telegram bot initialized.");
  } else {
    logger.warn("Telegram not configured. Bot will not start.");
    reportServiceReadiness("telegram", "disabled");
  }

  // 8.6. Initialize Discord bot (if configured)
  if (config.discord && discordPlatform.isEnabled?.(config.discord)) {
    await discordPlatform.initialize(config.discord, platformDeps);
    logger.info("Discord bot initialized.");
  } else {
    logger.info("Discord not configured. Bot will not start.");
  }

  // 9. Initialize scheduler (if enabled)
  const schedulerService: SchedulerService = SchedulerService.getInstance();

  if (config.scheduler.enabled) {
    const cronAgent: CronAgent = CronAgent.getInstance();
    registerRunTimedExecutor(cronAgent.executeTaskAsync.bind(cronAgent));

    schedulerService.setTaskExecutor(async (task: IScheduledTask): Promise<void> => {
      // Helper: broadcast to all channels with receiveNotifications=true
      const broadcastToNotificationChannelsAsync = async (message: string): Promise<void> => {
        const notificationChannels = channelRegistry.getNotificationChannels();

        if (notificationChannels.length === 0) {
          throw new Error(
            "No notification channels configured. " +
            "Use /notifications_enable in a Telegram or Discord channel, " +
            "or manually configure ~/.blackdogbot/channels.yaml"
          );
        }

        await notifySchedulerChannelsAsync(
          message,
          "Failed to send cron message to",
          task.taskId,
          "Sent notification via fallback chat ID",
          "Fallback send also failed",
          true,
        );
      };

      const executionContext: IExecutionContext = {
        toolCallHistory: [],
        taskName: task.name,
        taskDescription: task.description,
        taskInstructions: task.instructions,
        messageDedupEnabled: task.messageDedupEnabled,
      };

      await executeCronTaskAsync(task, {
        broadcastToNotificationChannelsAsync,
        broadcastCronMessage: (name: string, msg: string) =>
          BrainInterfaceService.getInstance().broadcastCronMessage(name, msg),
        logInfo: (msg: string, meta?: Record<string, unknown>) => logger.info(msg, meta),
        executeTaskAsync: (t, sender, taskIdProvider) =>
          cronAgent.executeTaskAsync(t, sender, taskIdProvider, executionContext),
        openJobLogAsync: (key, path) => logger.openJobLogAsync(key, path),
        closeJobLog: (key) => logger.closeJobLog(key),
        getJobLogPath: (name, ts) =>
          `${getJobLogsDir()}/${name.replace(/[^a-zA-Z0-9_-]/g, "_")}-${ts}.log`,
      });
    });

    schedulerService.setOnTaskFailure(async (task, error) => {
      const timestamp = new Date().toISOString();
      const message =
        `❌ **Task Failed**: \`${task.name}\`\n\n` +
        `**Time:** ${timestamp}\n` +
        `**Task ID:** \`${task.taskId}\`\n\n` +
        `**Error:**\n\`\`\`\n${error}\n\`\`\``;

      await notifySchedulerChannelsAsync(
        message,
        "Failed to send failure notification to",
        task.taskId,
        "Sent failure notification via fallback chat ID",
        "Fallback send also failed",
        true,
      );
    });

    schedulerService.setOnTaskSkipped(async (task, reason) => {
      const timestamp: string = new Date().toISOString();
      const message: string =
        `**Task Skipped**: \`${task.name}\`\n\n` +
        `**Time:** ${timestamp}\n` +
        `**Task ID:** \`${task.taskId}\`\n\n` +
        `**Reason:** ${reason}`;

      await notifySchedulerChannelsAsync(
        message,
        "Failed to send task-skipped notification to",
        task.taskId,
        undefined,
        "Fallback send for task-skipped notification failed",
        false,
      );
    });

    await schedulerService.startAsync();

    logger.info("Scheduler started.");
  } else {
    logger.info("Scheduler disabled in config.");
  }

  // Processing remains unavailable through the Brain Interface until all
  // accepted-startup services have been initialized.
  const brainInterface: BrainInterfaceService = BrainInterfaceService.getInstance();
  brainInterface.initialize(
    io,
    brainJwtSecret,
    config.brainInterface.jwtIssuer,
    config.brainInterface.jwtAudience,
  );
  processingEnabled = true;
  if (webHost) {
    const { startWeb } = await import("./web/server.js");
    const model = config.ai.provider === "openai-compatible" ? config.ai.openaiCompatible?.model
      : config.ai.provider === "openrouter" ? config.ai.openrouter?.model : config.ai.lmStudio?.model;
    await startWeb(webHost, webPort, model || config.ai.provider);
  }
  await activation.markActiveAsync();
  logger.info("BlackDogBot daemon is running.");
  reportServiceReadiness("daemon", "ready");

  const stopReleaseNotifications = messagingService.hasAdapter("telegram")
    ? startReleaseNotifications({
        statePath: path.join(getBaseDir(), "release-notifications.json"),
        channels: () => channelRegistry.getNotificationChannels(),
        knownChats: () => TelegramHandler.getInstance().getKnownChatIds(),
        send: (chat, text) => messagingService.createSenderForChat("telegram", chat)(text),
        warn: message => logger.warn(message),
      })
    : undefined;

  // 11. Graceful shutdown
  const shutdownAsync = async (): Promise<void> => {
    logger.info("Shutdown signal received. Stopping BlackDogBot...");
    stopReleaseNotifications?.();
    skillLoaderService.stopWatching();

    await MainAgent.getInstance().shutdownAsync().catch(() => {});

    await McpService.getInstance().closeAsync().catch(() => {});
    messagingService.shutdownTelegramOutbox();
    await telegramPlatform.stop();
    await discordPlatform.stop();

    if (config.scheduler.enabled) {
      await schedulerService.stopAsync();
    }

    await new Promise<void>((resolve): void => {
      io.close((): void => {
        resolve();
      });
    });

    logger.info("BlackDogBot stopped. Goodbye.");
    process.exit(0);
  };

  process.off("SIGINT", stopDuringStartup);
  process.off("SIGTERM", stopDuringStartup);

  process.on("SIGTERM", (): void => {
    void shutdownAsync();
  });

  process.on("SIGINT", (): void => {
    void shutdownAsync();
  });
}

mainAsync().catch((error: unknown): void => {
  console.error("Fatal error starting BlackDogBot:", error);
  process.exit(1);
});
//#endregion Main
