import { describe, expect, it, vi } from "vitest";
import type { LanguageModel, Tool, ToolSet } from "ai";

const state = vi.hoisted(() => ({
  workerTools: undefined as ToolSet | undefined,
  workerInstructions: undefined as string | undefined,
  generateOptions: undefined as
    | { prompt: string; abortSignal?: AbortSignal }
    | undefined,
  failWorker: false,
}));

vi.mock("ai", async () => {
  class FakeToolLoopAgent {
    public constructor(options: { tools: ToolSet; instructions?: string }) {
      if (state.failWorker) throw new Error("worker tools unavailable");
      state.workerTools = options.tools;
      state.workerInstructions = options.instructions;
    }

    public async generate(options: {
      prompt: string;
      abortSignal?: AbortSignal;
    }): Promise<{ text: string }> {
      state.generateOptions = options;
      return { text: "worker result" };
    }
  }

  return {
    APICallError: { isInstance: (): boolean => false },
    tool: (definition: unknown): unknown => definition,
    ToolLoopAgent: FakeToolLoopAgent,
    isStepCount: (): unknown => ({}),
  };
});

import { SkillLoaderService } from "../../src/services/skill-loader.service.js";
import type { ISkill } from "../../src/shared/types/index.js";
import { createDelegateAgentTool } from "../../src/agent/delegate-agent.js";

describe("delegate agent tool", () => {
  it("includes ready skill descriptions only when the worker inherits load_skill", async () => {
    const loader = SkillLoaderService.getInstance();
    const list = vi.spyOn(loader, "getAvailableSkills").mockReturnValue([
      { name: "test-skill", frontmatter: { description: "Test discovery metadata" } } as ISkill,
    ]);
    try {
      const delegateTool = createDelegateAgentTool({ model: {} as LanguageModel,
        tools: { load_skill: {} as Tool } });
      await delegateTool.execute?.({ task: "do the work" }, { toolCallId: "skill", messages: [] });
      expect(state.workerInstructions).toContain("Ready skill catalog");
      expect(state.workerInstructions).toContain("Test discovery metadata");
      const restricted = createDelegateAgentTool({ model: {} as LanguageModel, tools: {} });
      await restricted.execute?.({ task: "restricted" }, { toolCallId: "restricted", messages: [] });
      expect(state.workerInstructions).not.toContain("Ready skill catalog");
    } finally { list.mockRestore(); }
  });

  it("removes recursive delegation and forwards the abort signal", async () => {
    const abortController = new AbortController();
    const delegateTool = createDelegateAgentTool({
      model: {} as LanguageModel,
      tools: {
        think: {} as Tool,
        delegate_agent: {} as Tool,
      },
    });

    const result = await delegateTool.execute?.(
      { task: "do the work" },
      {
        abortSignal: abortController.signal,
        toolCallId: "call-1",
        messages: [],
      },
    );

    expect(result).toEqual({
      success: true,
      output: "worker result",
      error: null,
    });
    expect(state.workerTools).toMatchObject({
      think: expect.anything(),
      inspect_variable: expect.anything(),
      run_code: expect.anything(),
    });
    expect(state.workerTools).not.toHaveProperty("delegate_agent");
    expect(state.generateOptions?.prompt).toBe("do the work");
    expect(state.generateOptions?.abortSignal).toBe(abortController.signal);
  });

  it("returns worker failures as structured tool errors", async () => {
    const delegateTool = createDelegateAgentTool({
      model: {} as LanguageModel,
      tools: {
        think: {} as Tool,
      },
    });

    state.failWorker = true;
    const result = await delegateTool.execute?.(
      { task: "do the work" },
      { toolCallId: "call-2", messages: [] },
    );

    expect(result).toEqual({
      success: false,
      output: "",
      error: "worker tools unavailable",
    });
  });
});
