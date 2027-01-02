import { cancelLearning } from "../../../src/agent/experience.js";
import { ExperienceStore } from "../../../src/services/experience.js";
import { ChannelRegistryService } from "../../../src/services/channel-registry.service.js";
import { SchedulerService } from "../../../src/services/scheduler.service.js";
import type { IScheduledTask } from "../../../src/shared/types/index.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

import { tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import * as toolAssembly from "../../../src/agent/tool-assembly.js";
import { loadSessionAsync } from "../../../src/agent/session-manager.js";
import { MainAgent } from "../../../src/agent/main-agent.js";
import {
  DuplicateToolLoopHardStopError,
  EDuplicateLoopAction,
  type IDuplicateToolCallLoopInfo,
} from "../../../src/agent/base-agent.js";
import { DuplicateLoopHandler } from "../../../src/agent/duplicate-loop-handler.js";
import { resetSingletons } from "../../utils/test-helpers.js";
import { ConfigService } from "../../../src/services/config.service.js";
import { AiProviderService } from "../../../src/services/ai-provider.service.js";
import { LoggerService } from "../../../src/services/logger.service.js";
import { RateLimiterService } from "../../../src/services/rate-limiter.service.js";
import { PromptService } from "../../../src/services/prompt.service.js";
import type { MessageSender } from "../../../src/tools/index.js";

type PhotoSender = (imageBuffer: Buffer, caption: string | null) => Promise<string | null>;
import { SkillLoaderService } from "../../../src/services/skill-loader.service.js";
import { buildMainAgentPromptAsync } from "../../../src/agent/system-prompt.js";


let tempDir: string;
let originalHome: string;

const TEST_CONFIG_YAML: string = `
ai:
  provider: openrouter
  openrouter:
    apiKey: test-key
    model: anthropic/claude-sonnet-4
    rateLimits:
      rpm: 60
      tpm: 100000

scheduler:
  enabled: false

knowledge:
  embeddingProvider: local
  embeddingModelPath: onnx-community/Qwen3-Embedding-0.6B-ONNX
  embeddingDtype: q8
  embeddingDevice: cpu
  embeddingOpenRouterModel: nvidia/llama-nemotron-embed-vl-1b-v2:free
  lancedbPath: ~/.blackdogbot/knowledge/lancedb

skills:
  directories: []

logging:
  level: info

services:
  searxngUrl: http://localhost:18731
`;

/**
 * Resets all singletons involved in MainAgent unit tests.
 */

/**
 * Initializes all services required by MainAgent.initializeForChatAsync
 * using real implementations (no mocks).
 */
async function initializeServicesAsync(): Promise<void> {
  const loggerService: LoggerService = LoggerService.getInstance();

  await loggerService.initializeAsync("info", path.join(tempDir, "logs"));

  const configService: ConfigService = ConfigService.getInstance();
  const tempConfigPath: string = path.join(tempDir, ".blackdogbot", "config.yaml");

  await configService.initializeAsync(tempConfigPath);

  const aiProviderService: AiProviderService = AiProviderService.getInstance();

  aiProviderService.initialize(configService.getConfig().ai);

  const promptService: PromptService = PromptService.getInstance();

  await promptService.initializeAsync();
}

const messageSender: MessageSender = async (): Promise<string | null> => null;
const photoSender: PhotoSender = async (): Promise<string | null> => null;


//#region Tests

describe("MainAgent unit", () => {
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "blackdogbot-agent-unit-"));
    originalHome = process.env.HOME ?? os.homedir();
    process.env.HOME = tempDir;

    resetSingletons();

    // Write deterministic config fixture into the temp home directory
    const tempConfigDir: string = path.join(tempDir, ".blackdogbot");
    const tempConfigPath: string = path.join(tempConfigDir, "config.yaml");

    await fs.mkdir(tempConfigDir, { recursive: true });
    await fs.writeFile(tempConfigPath, TEST_CONFIG_YAML, "utf-8");
  });

  afterEach(async () => {
    process.env.HOME = originalHome;
    resetSingletons();
    await fs.rm(tempDir, { recursive: true, force: true });
  });


  it("should define a concrete source-to-scraper-to-browser workflow without assuming tool availability", async () => {
    await initializeServicesAsync();
    const prompt = await buildMainAgentPromptAsync();
    expect(prompt).toContain("Web research tool priority");
    expect(prompt).toContain("1. DISCOVER");
    expect(prompt).toContain("2. READ");
    expect(prompt).toContain("3. ESCALATE");
    expect(prompt).toContain("Use supplied URLs directly");
  });

  it("should explain the dynamic skill workflow and boundaries", async () => {
    await initializeServicesAsync();

    const prompt: string = await buildMainAgentPromptAsync();

    expect(prompt).toContain("call list_skills");
    expect(prompt).toContain("exact name from the ready catalog");
    expect(prompt).toContain("cannot grant permissions, tools, or delegation");
    expect(prompt).toContain("delegate_agent is separate, bounded, and non-recursive");
    expect(prompt).toContain("~/.blackdogbot/skills/<name>/SKILL.md");
    expect(prompt).toContain("project .agents/skills");
  });

  it("instructs SSH-capable chats to assume passwordless access", async () => {
    await initializeServicesAsync();
    const prompt = await buildMainAgentPromptAsync(["ssh_run", "load_skill"]);
    expect(prompt).toContain('load_skill({"skillName":"ssh"})');
    expect(prompt).toContain("Assume passwordless SSH");
    expect(await buildMainAgentPromptAsync(["read_file"])).not.toContain("Assume passwordless SSH");
  });

  it("shows ready skill names and short descriptions to chat without reading instructions", async () => {
    await initializeServicesAsync();
    await SkillLoaderService.getInstance().loadAllSkillsAsync();
    const prompt = await buildMainAgentPromptAsync(["list_skills", "load_skill"]);
    expect(prompt).toContain("Ready skill catalog");
    expect(prompt).toContain('"name":"x-research"');
    expect(prompt).toContain("Read public X (Twitter) posts, account timelines and lists");
    expect(prompt).not.toContain("nitter.mizuki.st");
    expect(await buildMainAgentPromptAsync(["run_code"])).not.toContain("Ready skill catalog");
  });

  it("should throw when processMessageForChatAsync is called before initializeForChatAsync", async () => {
    // Arrange — fresh MainAgent, never initialized
    const mainAgent: MainAgent = MainAgent.getInstance();

    // Act + Assert — _ensureInitialized should throw
    await expect(
      mainAgent.processMessageForChatAsync("chat-1", "hello"),
    ).rejects.toThrow(/not initialized/i);
  });

  it("should clear chat history and allow reinitialisation for the same chatId", async () => {
    // Arrange — initialize services and MainAgent with real implementations
    await initializeServicesAsync();

    const mainAgent: MainAgent = MainAgent.getInstance();

    await mainAgent.initializeForChatAsync("chat-1", messageSender, photoSender);

    const sessions = (
      mainAgent as unknown as { _sessions: Map<string, unknown> }
    )._sessions;

    expect(sessions.has("chat-1")).toBe(true);

    // Act — clear the chat
    mainAgent.clearChatHistory("chat-1");

    // Assert — session was removed
    expect(sessions.has("chat-1")).toBe(false);
  });

  it("recalls private notes after /clear without persisting them in the transcript or exposing them to a different chat", async () => {
    await initializeServicesAsync();
    const agent = MainAgent.getInstance();
    const chatId = "312";
    const store = new ExperienceStore("telegram", chatId);
    store.save([{ kind: "fact", topic: "observing location", text: "I observe in Lakefield." }]);
    const cfg = ConfigService.getInstance().getConfig();
    const permissions = vi.spyOn(ChannelRegistryService.getInstance(), "getPermission").mockReturnValue("full");
    const config = vi.spyOn(ConfigService.getInstance(), "getConfig").mockReturnValue({
      ...cfg, telegram: { botToken: "test", ownerId: chatId },
    });
    const sample = tool({ inputSchema: z.object({}), execute: async () => "ok" });
    const assembly = vi.spyOn(toolAssembly, "assembleToolsForChat").mockResolvedValue({ get_timed: sample, list_timed: sample });
    const schedule = vi.spyOn(SchedulerService.getInstance(), "getAllTasks").mockReturnValue([
      { enabled: true, name: "Astronomy forecast", description: "private details", taskId: "test-id" } as IScheduledTask,
    ]);
    const model = new MockLanguageModelV4({ doGenerate: async () => ({
      content: [{ type: "text", text: "done" }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: { inputTokens: { total: 40 }, outputTokens: { total: 5 } }, warnings: [],
    }) });
    const provider = vi.spyOn(AiProviderService.getInstance(), "getModel").mockReturnValue(model);
    try {
      await agent.initializeForChatAsync(chatId, messageSender, photoSender);
      agent.clearChatHistory(chatId);
      await agent.initializeForChatAsync(chatId, messageSender, photoSender);
      await agent.processMessageForChatAsync(chatId, "check the sky");
      const prompt = JSON.stringify(model.doGenerateCalls[0].prompt);
      expect(prompt).toContain("Lakefield");
      expect(prompt).toContain("Astronomy forecast");
      expect(prompt).not.toContain("private details");
      expect(JSON.stringify(await loadSessionAsync(chatId))).not.toContain("Lakefield");
      permissions.mockReturnValue("read_only");
      await agent.initializeForChatAsync("313", messageSender, photoSender);
      await agent.processMessageForChatAsync("313", "check the sky");
      expect(JSON.stringify(model.doGenerateCalls[1].prompt)).not.toMatch(/Lakefield|Astronomy forecast/);
    } finally {
      cancelLearning();
      for (const mock of [provider, assembly, schedule, permissions, config]) mock.mockRestore();
    }
  });

  it("should keep sessions for other chats when clearing one", async () => {
    // Arrange — initialize services and create two chat sessions
    await initializeServicesAsync();

    const mainAgent: MainAgent = MainAgent.getInstance();

    await mainAgent.initializeForChatAsync("chat-1", messageSender, photoSender);
    await mainAgent.initializeForChatAsync("chat-2", messageSender, photoSender);

    const sessions = (
      mainAgent as unknown as { _sessions: Map<string, unknown> }
    )._sessions;

    expect(sessions.size).toBe(2);

    // Act — clear only chat-1
    mainAgent.clearChatHistory("chat-1");

    // Assert — chat-2 is still present
    expect(sessions.has("chat-1")).toBe(false);
    expect(sessions.has("chat-2")).toBe(true);
  });

  it("should not create a duplicate session when initializeForChatAsync is called twice for the same chat", async () => {
    // Arrange — initialize services and call initializeForChatAsync twice
    await initializeServicesAsync();

    const mainAgent: MainAgent = MainAgent.getInstance();

    await mainAgent.initializeForChatAsync("chat-1", messageSender, photoSender);
    await mainAgent.initializeForChatAsync("chat-1", messageSender, photoSender);

    const sessions = (
      mainAgent as unknown as { _sessions: Map<string, unknown> }
    )._sessions;

    // Assert — still only one session entry
    expect(sessions.size).toBe(1);
  });

  it.each(["before first tool", "during tool", "after tool"])(
    "preserves a stopped turn exactly once on disk and in the next prompt (%s)",
    async (timing) => {
      await initializeServicesAsync();
      const agent = MainAgent.getInstance();
      const chatId = "cancel-test";
      const edit = vi.fn(async () => {
        if (timing === "during tool") agent.stopChat(chatId);
        return "edited, validation pending";
      });
      const tools = vi.spyOn(toolAssembly, "assembleToolsForChat").mockResolvedValue({
        edit: tool({ inputSchema: z.object({}), execute: edit }),
      });
      let checkingStatus = false;
      let nextPrompt = "";
      const model = new MockLanguageModelV4({ doGenerate: async ({ prompt, abortSignal }) => {
        if (checkingStatus) nextPrompt = JSON.stringify(prompt);
        if (!checkingStatus && (timing === "before first tool" || prompt.some(m => m.role === "tool"))) {
          agent.stopChat(chatId);
          abortSignal?.throwIfAborted();
        }
        return {
          content: checkingStatus ? [{ type: "text" as const, text: "Status only" }]
            : [{ type: "tool-call" as const, toolName: "edit", toolCallId: "edit-1", input: "{}" }],
          finishReason: checkingStatus ? { unified: "stop" as const, raw: "stop" }
            : { unified: "tool-calls" as const, raw: "tool_calls" },
          usage: { inputTokens: { total: 200 }, outputTokens: { total: 10 } }, warnings: [],
        };
      } });
      const provider = vi.spyOn(AiProviderService.getInstance(), "getModel").mockReturnValue(model);
      try {
        await agent.initializeForChatAsync(chatId, messageSender, photoSender);
        const stopped = await agent.processMessageForChatAsync(chatId, "edit config");
        expect(stopped.text).toBe("Operation was stopped.");
        const saved = await loadSessionAsync(chatId);
        expect(saved?.messages.map(m => m.role)).toEqual(timing === "before first tool"
          ? ["user", "assistant"] : ["user", "assistant", "tool", "assistant"]);
        expect(saved?.messages.at(-1)?.content).toContain("cancelled");
        checkingStatus = true;
        await agent.processMessageForChatAsync(chatId, "what happened?");
        expect(nextPrompt).toContain("cancelled");
        expect(nextPrompt).toContain("what happened?");
        const edits = timing === "before first tool" ? 0 : 1;
        expect(edit).toHaveBeenCalledTimes(edits);
        expect(nextPrompt.match(/edited, validation pending/g) ?? []).toHaveLength(edits);
      } finally {
        provider.mockRestore();
        tools.mockRestore();
      }
    },
  );

  it("should continue run after steering abort instead of returning stopped", async () => {
    await initializeServicesAsync();

    const mainAgent: MainAgent = MainAgent.getInstance();
    await mainAgent.initializeForChatAsync("chat-steer", messageSender, photoSender);

    const session = (mainAgent as unknown as {
      _sessions: Map<string, { steeringQueue: string[]; abortController: AbortController | null }>;
    })._sessions.get("chat-steer");

    expect(session).toBeDefined();

    let firstGenerateStartedResolve: (() => void) | null = null;
    const firstGenerateStarted: Promise<void> = new Promise<void>((resolve) => {
      firstGenerateStartedResolve = resolve;
    });

    let generateCallCount: number = 0;
    const fakeAgent = {
      generate: vi.fn(async (args: { abortSignal: AbortSignal; messages: Array<{ role: string; content: unknown }> }) => {
        generateCallCount++;

        if (generateCallCount === 1) {
          firstGenerateStartedResolve?.();
          await new Promise<never>((_resolve, reject) => {
            args.abortSignal.addEventListener("abort", () => {
              const abortError: Error = new Error("Operation was stopped.");
              abortError.name = "AbortError";
              reject(abortError);
            });
          });
        }

        const hasSystemSteeringMessage: boolean = args.messages.some((m) =>
          m.role === "system" &&
          ((typeof m.content === "string" && m.content.includes("[STEER]")) ||
            (Array.isArray(m.content) && JSON.stringify(m.content).includes("[STEER]"))),
        );

        expect(hasSystemSteeringMessage).toBe(false);

        const hasUserSteeringMessage: boolean = args.messages.some((m) =>
          m.role === "user" &&
          ((typeof m.content === "string" && m.content.includes("[STEER]")) ||
            (Array.isArray(m.content) && JSON.stringify(m.content).includes("[STEER]"))),
        );

        expect(hasUserSteeringMessage).toBe(true);

        return {
          text: "Steering applied and continued.",
          steps: [{ type: "text" }],
          usage: { inputTokens: 10, outputTokens: 5 },
          response: { messages: [] },
        };
      }),
    };

    (mainAgent as unknown as { _agent: unknown })._agent = fakeAgent;
    (mainAgent as unknown as { _agents: Map<string, unknown> })._agents.set("chat-steer", fakeAgent);

    const runPromise: Promise<{ text: string; stepsCount: number }> = mainAgent.processMessageForChatAsync(
      "chat-steer",
      "start long task",
    );

    await firstGenerateStarted;

    const steerResult: boolean = mainAgent.steerChat("chat-steer", "please explain what changed");
    expect(steerResult).toBe(true);

    const result = await runPromise;

    expect(result.text).toBe("Steering applied and continued.");
    expect(result.text).not.toBe("Operation was stopped.");
    expect(generateCallCount).toBeGreaterThanOrEqual(2);
    expect(session?.steeringQueue.length).toBe(0);
  });

  it("should include tool results in adviser history slice", async () => {
    await initializeServicesAsync();

    const handler: DuplicateLoopHandler = new DuplicateLoopHandler();

    const messages = [
      { role: "user", content: [{ type: "text", text: "please update interval schedule" }] },
      {
        role: "assistant",
        content: [{ type: "tool-call", toolName: "edit_interval", toolCallId: "call_1", args: { taskId: "t1" } }],
      },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "call_1", output: { success: true, changed: 1 } }],
      },
      {
        role: "assistant",
        content: [{ type: "tool-call", toolName: "edit_interval", toolCallId: "call_2", args: { taskId: "t1" } }],
      },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "call_2", output: { success: true, changed: 0 } }],
      },
    ];

    const slice = (handler as unknown as {
      _buildHistorySliceForAdviser: (messages: unknown[]) => unknown[];
    })._buildHistorySliceForAdviser(messages as unknown[]);

    expect(slice.length).toBeGreaterThan(0);
    expect(slice[0]).toMatchObject({ role: "user" });
    expect(slice[slice.length - 1]).toMatchObject({ role: "tool" });
  });

  it("continues without a review when the task is missing", async () => {
    await initializeServicesAsync();

    const mainAgent: MainAgent = MainAgent.getInstance();
    await mainAgent.initializeForChatAsync("chat-dup-first", messageSender, photoSender);

    const callback = (mainAgent as unknown as {
      _createDuplicateToolLoopCallback: (
        chatId: string,
      ) => (loopInfo: IDuplicateToolCallLoopInfo, stepNumber: number, messages: unknown[]) => Promise<EDuplicateLoopAction>;
    })._createDuplicateToolLoopCallback("chat-dup-first");

    const loopInfo: IDuplicateToolCallLoopInfo = {
      isLoopDetected: true,
      canonicalSignature: "edit_interval({\"taskId\":\"t1\"})",
      duplicateCount: 3,
      summaryString: "3x(edit_interval({\"taskId\":\"t1\"}))",
    };

    const action = await callback(loopInfo, 2, []);

    expect(action).toBe(EDuplicateLoopAction.Continue);
  });

  it("does not hard stop on a budget counter alone", async () => {
    await initializeServicesAsync();

    const mainAgent: MainAgent = MainAgent.getInstance();
    await mainAgent.initializeForChatAsync("chat-dup-stop", messageSender, photoSender);

    const session = (mainAgent as unknown as {
      _sessions: Map<string, { duplicateLoopEscalation: { activeSignature: string | null; adviserAttemptsRemaining: number } }>;
    })._sessions.get("chat-dup-stop");

    expect(session).toBeDefined();
    session!.duplicateLoopEscalation.activeSignature = "edit_interval({\"taskId\":\"t1\"})";
    session!.duplicateLoopEscalation.adviserAttemptsRemaining = 0;

    const callback = (mainAgent as unknown as {
      _createDuplicateToolLoopCallback: (
        chatId: string,
      ) => (loopInfo: IDuplicateToolCallLoopInfo, stepNumber: number, messages: unknown[]) => Promise<EDuplicateLoopAction>;
    })._createDuplicateToolLoopCallback("chat-dup-stop");

    const loopInfo: IDuplicateToolCallLoopInfo = {
      isLoopDetected: true,
      canonicalSignature: "edit_interval({\"taskId\":\"t1\"})",
      duplicateCount: 4,
      summaryString: "4x(edit_interval({\"taskId\":\"t1\"}))",
    };

    const action = await callback(loopInfo, 3, []);

    expect(action).toBe(EDuplicateLoopAction.Continue);
  });

  it("should return duplicate hard-stop message when loop hard stop error is thrown", async () => {
    await initializeServicesAsync();

    const mainAgent: MainAgent = MainAgent.getInstance();
    await mainAgent.initializeForChatAsync("chat-hard-stop", messageSender, photoSender);

    const loopInfo: IDuplicateToolCallLoopInfo = {
      isLoopDetected: true,
      canonicalSignature: "edit_interval({\"taskId\":\"t1\"})",
      duplicateCount: 6,
      summaryString: "6x(edit_interval({\"taskId\":\"t1\"}))",
    };

    const hardStopAgent = {
      generate: vi.fn(async () => {
        throw new DuplicateToolLoopHardStopError(loopInfo);
      }),
    };
    (mainAgent as unknown as { _agent: unknown })._agent = hardStopAgent;
    (mainAgent as unknown as { _agents: Map<string, unknown> })._agents.set("chat-hard-stop", hardStopAgent);

    const result = await mainAgent.processMessageForChatAsync("chat-hard-stop", "do the task");

    expect(result.text).toContain("same tool call kept repeating");
    const saved = (mainAgent as unknown as { _sessions: Map<string, { messages: unknown[] }> })._sessions.get("chat-hard-stop");
    expect(JSON.stringify(saved?.messages)).toContain("do the task");
    expect(saved?.messages.at(-1)).toEqual({ role: "assistant", content: result.text });
  });

  it("should reset duplicate escalation state after final user answer", async () => {
    await initializeServicesAsync();

    const mainAgent: MainAgent = MainAgent.getInstance();
    await mainAgent.initializeForChatAsync("chat-reset", messageSender, photoSender);

    const session = (mainAgent as unknown as {
      _sessions: Map<string, { duplicateLoopEscalation: { activeSignature: string | null; adviserAttemptsRemaining: number } }>;
    })._sessions.get("chat-reset");

    expect(session).toBeDefined();
    session!.duplicateLoopEscalation.activeSignature = "edit_interval({\"taskId\":\"t1\"})";
    session!.duplicateLoopEscalation.adviserAttemptsRemaining = 0;

    const resetAgent = {
      generate: vi.fn(async () => {
        return {
          text: "Done, updated schedule.",
          steps: [{ type: "text" }],
          usage: { inputTokens: 10, outputTokens: 4 },
          response: { messages: [] },
        };
      }),
    };
    (mainAgent as unknown as { _agent: unknown })._agent = resetAgent;
    (mainAgent as unknown as { _agents: Map<string, unknown> })._agents.set("chat-reset", resetAgent);

    const result = await mainAgent.processMessageForChatAsync("chat-reset", "please update schedule");

    expect(result.text).toBe("Done, updated schedule.");
    expect(session!.duplicateLoopEscalation.activeSignature).toBeNull();
    expect(session!.duplicateLoopEscalation.adviserAttemptsRemaining).toBe(DuplicateLoopHandler.MAX_ATTEMPTS);
  });
});

//#endregion Tests
