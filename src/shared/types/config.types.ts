//#region Config Types

import type { IDiscordConfig } from "./discord.types.js";
import type { AllowedInstallKind } from "../constants.js";

export type EmbeddingDtype = "fp32" | "fp16" | "q8" | "q4" | "q4f16";
export type EmbeddingProvider = "local" | "openrouter";
// Note: @huggingface/transformers ONNX backend only supports "cuda" (NVIDIA) and "cpu".
// AMD ROCm is not exposed as a separate device — ROCm users can try "cuda" if their
// ROCm install provides a CUDA-compatible onnxruntime build.
export type EmbeddingDevice = "auto" | "cpu" | "cuda";

export interface IRateLimitConfig {
  rpm: number;
  tpm: number;
  maxConcurrent?: number;
}

export interface IOpenRouterConfig {
  apiKey: string;
  model: string;
  rateLimits: IRateLimitConfig;
  contextWindow?: number; // Optional, defaults to 128000 if not specified
  structuredOutputMode?: StructuredOutputMode;
  activeProfile?: string;
  profilesDir?: string;
}

export type StructuredOutputMode = "auto" | "native_json_schema" | "tool_emulated" | "tool_auto";
export type ResolvedStructuredOutputMode = "native_json_schema" | "tool_emulated" | "tool_auto";

export interface IOpenAiCompatibleConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  rateLimits: IRateLimitConfig;
  contextWindow?: number; // Optional, defaults to 128000 if not specified
  supportsStructuredOutputs?: boolean; // Whether endpoint supports response_format: json_schema
  structuredOutputMode?: StructuredOutputMode;
  requestTimeout?: number; // Per-request timeout in ms, default 600000. Retries once at 2x on timeout.
  activeProfile?: string;
  profilesDir?: string;
}

export interface ILmStudioConfig {
  baseUrl: string;
  apiKey?: string; // Optional for LM Studio
  model: string;
  rateLimits: IRateLimitConfig;
  contextWindow?: number;
  supportsStructuredOutputs?: boolean; // Whether endpoint supports response_format: json_schema
  structuredOutputMode?: StructuredOutputMode;
  requestTimeout?: number; // Per-request timeout in ms, default 600000. Retries once at 2x on timeout.
  activeProfile?: string;
  profilesDir?: string;
}

export type AiProvider = "openrouter" | "openai-compatible" | "lm-studio";

export interface IAiFallbackEntry {
  provider: AiProvider;
  model?: string;
}

export interface IProviderModelListEntry {
  id: string;
  name: string;
  contextWindow: number | null;
  supportsTools: boolean | null;
  promptPrice: string | null;
  completionPrice: string | null;
}

export interface IProviderCapabilitySummary {
  provider: AiProvider;
  model: string;
  supportsStructuredOutputs: boolean;
  supportsToolCalling: boolean;
  supportsVision: boolean;
  contextWindow: number;
  structuredOutputMode: ResolvedStructuredOutputMode;
}

export interface IAiConfig {
  provider: AiProvider;
  /** Context-window fraction that triggers checkpoint compaction. Default 0.90. */
  compactionThreshold?: number;
  /** Disable model thinking for structured-output requests (llama.cpp). */
  disableThinkingOnStructuredOutput?: boolean;
  /** Enable reasoning during checkpoint summarization (default false for speed/reliability). */
  compactionThinking?: boolean;
  fallbacks?: IAiFallbackEntry[];
  generationTimeoutMs?: number;
  openrouter?: IOpenRouterConfig;
  openaiCompatible?: IOpenAiCompatibleConfig;
  lmStudio?: ILmStudioConfig;
}

export interface ITelegramConfig {
  botToken: string;
  ownerId?: string;
  allowedUsers?: string[];
}

export interface ISchedulerConfig {
  historyTokens?: number;
  historyTokenizerPort?: number;
  enabled: boolean;
  timezone?: string;
  maxParallelCrons?: number; // Max concurrent cron tasks. Default 1.
  cronQueueSize?: number; // Max tasks queued when at concurrency limit. Default 3. Overflow is skipped.
  telegramOutboxMaxPerChat?: number; // Max queued unsent Telegram messages per chat. Default 10.
}

export interface IKnowledgeConfig {
  embeddingProvider?: EmbeddingProvider;
  embeddingModelPath: string;
  embeddingDtype: EmbeddingDtype;
  embeddingDevice: EmbeddingDevice;
  embeddingOpenRouterModel: string;
  embeddingOpenRouterApiKey?: string;
  lancedbPath: string;
}

export interface ISkillsConfig {
  directories: string[];
  autoSetup: boolean;
  autoSetupNotify: boolean;
  installTimeout: number;
  allowedInstallKinds: AllowedInstallKind[];
  skipOsCheck: boolean;
}

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface ILoggingConfig {
  level: LogLevel;
  fullToolArgs?: boolean;
  fullToolArgsMaxBytes?: number;
  llmResponseDiagnostics?: boolean;
}

export interface IServicesConfig {
  /** Deprecated: retained only for parsing historical configs. */
  searxngUrl?: string;
}

export interface IBrainInterfaceConfig {
  jwtSecret: string;
  jwtIssuer: string;
  jwtAudience: string;
}

export interface IConfig {
  ai: IAiConfig;
  telegram?: ITelegramConfig;
  discord?: IDiscordConfig;
  scheduler: ISchedulerConfig;
  knowledge: IKnowledgeConfig;
  skills: ISkillsConfig;
  logging: ILoggingConfig;
  services: IServicesConfig;
  brainInterface: IBrainInterfaceConfig;
}

//#endregion Config Types
