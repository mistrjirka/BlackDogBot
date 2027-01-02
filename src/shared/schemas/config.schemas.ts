import { z } from "zod";
import { getLanceDbDir } from "../../utils/paths.js";
import { ALLOWED_INSTALL_KINDS, DEFAULT_ALLOWED_INSTALL_KINDS, DEFAULT_SKILL_INSTALL_TIMEOUT_MS } from "../constants.js";

//#region Config Schemas

const rateLimitSchema = z.object({
  rpm: z.number()
    .int()
    .positive()
    .describe("Requests per minute"),
  tpm: z.number()
    .int()
    .positive()
    .describe("Tokens per minute"),
  maxConcurrent: z.number()
    .int()
    .positive()
    .optional()
    .describe("Maximum number of concurrent requests"),
});

const structuredOutputModeSchema = z.enum(["auto", "native_json_schema", "tool_emulated", "tool_auto"])
  .default("auto")
  .describe("Structured output strategy: auto, native JSON schema, tool-emulated (forced tool call), or tool-auto (best-effort tool call)");

const openRouterSchema = z.object({
  apiKey: z.string()
    .min(1)
    .describe("OpenRouter API key"),
  model: z.string()
    .min(1)
    .describe("Model identifier (e.g. anthropic/claude-sonnet-4)"),
  rateLimits: rateLimitSchema
    .default({ rpm: 60, tpm: 100000 }),
  contextWindow: z.number()
    .int()
    .positive()
    .optional()
    .describe("Model context window size (optional, auto-detected for known models)"),
  structuredOutputMode: structuredOutputModeSchema
    .optional(),
  activeProfile: z.string()
    .min(1)
    .optional()
    .describe("Active model profile name (built-in or user-defined YAML profile)"),
  profilesDir: z.string()
    .min(1)
    .optional()
    .describe("Directory containing YAML model profiles. Defaults to ~/.blackdogbot/model-profiles"),
});

const openAiCompatibleSchema = z.object({
  baseUrl: z.string()
    .url()
    .describe("Base URL of the OpenAI-compatible endpoint"),
  // Older installers serialized the optional key as YAML null.
  apiKey: z.preprocess(value => value == null || value === "" ? "local" : value, z.string().min(1))
    .describe("API key for the endpoint"),
  model: z.string()
    .min(1)
    .describe("Model identifier"),
  contextWindow: z.number()
    .int()
    .positive()
    .optional()
    .describe("Context window size in tokens. Required for accurate context management."),
  rateLimits: rateLimitSchema
    .default({ rpm: 120, tpm: 200000, maxConcurrent: 1 }),
  supportsStructuredOutputs: z.boolean()
    .optional()
    .describe("Whether the endpoint supports response_format: json_schema"),
  structuredOutputMode: structuredOutputModeSchema
    .optional(),
  requestTimeout: z.number()
    .int()
    .positive()
    .optional()
    .describe("Per-request timeout in milliseconds. On timeout, retries once at 2x. Default: 600000 (600s)."),
  activeProfile: z.string()
    .min(1)
    .optional()
    .describe("Active model profile name (built-in or user-defined YAML profile)"),
  profilesDir: z.string()
    .min(1)
    .optional()
    .describe("Directory containing YAML model profiles. Defaults to ~/.blackdogbot/model-profiles"),
});

const lmStudioSchema = z.object({
  baseUrl: z.string()
    .url()
    .describe("Base URL of the LM Studio endpoint (e.g., http://localhost:1234)"),
  apiKey: z.string()
    .optional()
    .default("lm-studio")
    .describe("API key for LM Studio (usually 'lm-studio')"),
  model: z.string()
    .min(1)
    .describe("Model identifier"),
  rateLimits: rateLimitSchema
    .default({ rpm: 120, tpm: 200000, maxConcurrent: 1 }),
  supportsStructuredOutputs: z.boolean()
    .optional()
    .describe("Whether LM Studio supports response_format: json_schema"),
  structuredOutputMode: structuredOutputModeSchema
    .optional(),
  contextWindow: z.number()
    .int()
    .positive()
    .optional()
    .describe("Context window size. If not set, auto-detected from LM Studio via SDK."),
  requestTimeout: z.number()
    .int()
    .positive()
    .optional()
    .describe("Per-request timeout in milliseconds. On timeout, retries once at 2x. Default: 600000 (600s)."),
  activeProfile: z.string()
    .min(1)
    .optional()
    .describe("Active model profile name (built-in or user-defined YAML profile)"),
  profilesDir: z.string()
    .min(1)
    .optional()
    .describe("Directory containing YAML model profiles. Defaults to ~/.blackdogbot/model-profiles"),
});

const aiConfigSchema = z.object({
  provider: z.enum(["openrouter", "openai-compatible", "lm-studio"])
    .describe("Active AI provider"),
  compactionThreshold: z.number()
    .min(0.5)
    .max(0.94)
    .default(0.90)
    .describe("Context-window fraction that triggers checkpoint compaction (single knob). Default: 0.90. Must stay below the internal hard gate."),
  disableThinkingOnStructuredOutput: z.boolean()
    .default(false)
    .describe("When true, structured-output requests disable model thinking (llama.cpp chat_template_kwargs.enable_thinking=false)."),
  compactionThinking: z.boolean()
    .optional()
    .describe("By default, llama.cpp checkpoints reuse the chat reasoning profile. Set false to request a non-thinking summary or true to prefer a plain-text handoff."),
  generationTimeoutMs: z.number()
    .int()
    .positive()
    .min(600_000)
    .optional()
    .describe("Global generation timeout floor in milliseconds. Requests wait at least this long before timing out. Default: 600000 (10 minutes). Minimum: 600000."),
  fallbacks: z.object({
    provider: z.enum(["openrouter", "openai-compatible", "lm-studio"]),
    model: z.string().min(1).optional(),
  }).array().optional()
    .describe("Ordered fallback providers used when the primary provider repeatedly fails"),
  openrouter: openRouterSchema
    .optional(),
  openaiCompatible: openAiCompatibleSchema
    .optional(),
  lmStudio: lmStudioSchema
    .optional(),
});

const telegramConfigSchema = z.object({
  botToken: z.string()
    .min(1)
    .describe("Telegram Bot API token"),
  ownerId: z.string().regex(/^[1-9]\d{0,15}$/).refine(id => Number.isSafeInteger(Number(id)))
    .optional()
    .describe("Explicit Telegram user ID for management in private chat."),
  allowedUsers: z.array(z.string())
    .optional()
    .describe("Allowed chat IDs. Without a list, saved chats or the first chat are used."),
});

const schedulerConfigSchema = z.object({
  historyTokenizerPort: z.number().int().min(1).max(65535).optional()
    .describe("Optional local llama.cpp port for checking the starting history token count."),
  historyTokens: z.number().int().nonnegative().optional()
    .describe("Prior scheduled chat tokens on activation. Default 10000. Zero disables automatic history."),
  enabled: z.boolean()
    .default(true)
    .describe("Whether the scheduler is active"),
  timezone: z.string()
    .optional()
    .describe("Timezone for cron expressions (e.g., 'Europe/Prague', 'UTC', 'America/New_York'). Defaults to server local time."),
  maxParallelCrons: z.number()
    .int()
    .positive()
    .optional()
    .describe("Maximum number of cron tasks running concurrently. Default: 1."),
  cronQueueSize: z.number()
    .int()
    .nonnegative()
    .optional()
    .describe("Maximum tasks queued when concurrency limit is reached. Tasks arriving when queue is full are skipped. Default: 3."),
  telegramOutboxMaxPerChat: z.number()
    .int()
    .positive()
    .default(10)
    .describe("Maximum queued unsent Telegram messages retained per chat before older pending messages are dropped."),
});

const knowledgeConfigSchema = z.object({
  embeddingProvider: z.enum(["local", "openrouter"])
    .optional()
    .describe("Embedding backend provider: local Transformers.js model or OpenRouter embeddings API"),
  embeddingModelPath: z.string()
    .default("onnx-community/Qwen3-Embedding-0.6B-ONNX")
    .describe("HuggingFace model identifier for local embeddings"),
  embeddingDtype: z.enum(["fp32", "fp16", "q8", "q4", "q4f16"])
    .default("q8")
    .describe("Model quantization dtype. q8 is recommended for CPU (3x faster, ~95-98% quality). fp16 is recommended for GPU."),
  embeddingDevice: z.enum(["auto", "cpu", "cuda"])
    .default("auto")
    .describe("Compute device: auto (detect best available), cpu, cuda (NVIDIA). AMD ROCm users may try cuda if using a ROCm-built onnxruntime."),
  embeddingOpenRouterModel: z.string()
    .default("https://openrouter.ai/nvidia/llama-nemotron-embed-vl-1b-v2:free")
    .describe("OpenRouter embedding model identifier or URL used when embeddingProvider=openrouter"),
  embeddingOpenRouterApiKey: z.string()
    .optional()
    .describe("Optional OpenRouter API key override for embeddings. Falls back to ai.openrouter.apiKey."),
  lancedbPath: z.string()
    .default(getLanceDbDir)
    .describe("Absolute path to the LanceDB data directory in the selected data root"),
});

const skillsConfigSchema = z.object({
  directories: z.string()
    .trim()
    .min(1)
    .array()
    .default(["~/.blackdogbot/skills"])
    .describe("Directories to scan for skills"),
  autoSetup: z.boolean()
    .default(true)
    .describe("Automatically set up skills with missing dependencies at boot"),
  autoSetupNotify: z.boolean()
    .default(true)
    .describe("Send notifications when skill setup completes or fails"),
  installTimeout: z.number()
    .int()
    .positive()
    .default(DEFAULT_SKILL_INSTALL_TIMEOUT_MS)
    .describe("Timeout in milliseconds for each install step"),
  allowedInstallKinds: z.enum(ALLOWED_INSTALL_KINDS)
    .array()
    .default(DEFAULT_ALLOWED_INSTALL_KINDS)
    .describe("Whitelist of allowed install kinds. pacman, apt, and download require manual steps."),
  skipOsCheck: z.boolean()
    .default(false)
    .describe("Skip OS compatibility check for skills"),
});

const loggingConfigSchema = z.object({
  level: z.enum(["debug", "info", "warn", "error"])
    .default("info")
    .describe("Minimum log level"),
  fullToolArgs: z.boolean()
    .default(false)
    .describe("Include full tool call input/output in structured tool logs"),
  fullToolArgsMaxBytes: z.number()
    .int()
    .positive()
    .default(200000)
    .describe("Maximum serialized bytes for full tool argument logs before truncation"),
  llmResponseDiagnostics: z.boolean()
    .default(false)
    .describe("Log diagnostics for think tags/reasoning_content in raw LLM responses"),
});

const servicesConfigSchema = z.object({
  // Read legacy config files without exposing a hardcoded search backend.
  // New installs configure SearXNG exclusively in mcp-servers.json.
  searxngUrl: z.string()
    .url()
    .optional()
    .describe("Deprecated compatibility field; no longer used for web search. Configure a search MCP server instead."),
});

const brainInterfaceConfigSchema = z.object({
  jwtSecret: z.string()
    .min(1)
    .default("replace-with-generated-secret")
    .describe("JWT signing secret for BrainInterface WebSocket authentication"),
  jwtIssuer: z.string()
    .min(1)
    .default("blackdogbot")
    .describe("JWT issuer for BrainInterface tokens"),
  jwtAudience: z.string()
    .min(1)
    .default("brain-interface")
    .describe("JWT audience for BrainInterface tokens"),
});

const discordConfigSchema = z.object({
  botToken: z.string().min(1),
  channels: z.array(z.object({
    channelId: z.string().min(1),
    guildId: z.string().min(1),
    permission: z.enum(["ignore", "read_only", "full"]),
    receiveNotifications: z.boolean(),
  })).default([]),
});

export const configSchema = z.object({
  ai: aiConfigSchema,
  telegram: telegramConfigSchema
    .optional(),
  discord: discordConfigSchema
    .optional(),
  scheduler: schedulerConfigSchema
    .default({ enabled: true }),
  knowledge: knowledgeConfigSchema
    .default({}),
  skills: skillsConfigSchema
    .default({}),
  logging: loggingConfigSchema
    .default({}),
  services: servicesConfigSchema
    .default({}),
  brainInterface: brainInterfaceConfigSchema
    .default({}),
});

export type ConfigSchemaType = z.infer<typeof configSchema>;

//#endregion Config Schemas
