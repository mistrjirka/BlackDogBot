import { createRunCodeTool } from "../tools/run-code.tool.js";
import type { ToolSet, LanguageModel } from "ai";
import type { Tool } from "ai";

import { canonicalToolCatalog, conciseToolDescriptions } from "./tool-descriptions.js";
import { buildScheduledToolGuidance } from "./web-research-routing.js";
import { IntervalRun, intervalPrompt } from "./interval-run.js";
import { BaseAgentBase } from "./base-agent.js";
import type { IAgentResult, IToolCallSummary } from "./base-agent.js";
import type { IScheduledTask, IExecutionContext, ITraceCollector } from "../shared/types/index.js";

import { PROMPT_CRON_AGENT } from "../shared/constants.js";
import { PromptService } from "../services/prompt.service.js";
import { AiProviderService } from "../services/ai-provider.service.js";
import { ConfigService } from "../services/config.service.js";
import { CRON_AGENT_MAX_STEPS } from "../shared/limits.js";
import { McpService } from "../services/mcp.service.js";
import { getCurrentTimeContext } from "../utils/time.js";
import {
  createSendMessageToolWithHistory,
  createGetPreviousMessageTool,
  loadSkillTool,
  listSkillsTool,
  getSkillFileTool,
  createReadImageTool,
  createInspectVariableTool,
  createVerifyClaimEvidenceTool,
  createTableTool,
  FileReadTracker,
} from "../tools/index.js";
import { createAgentBaseToolSet, wrapCreateTableTool } from "./tool-assembly.js";
import type { ICreateTableRebuildInfo } from "../shared/types/tool-rebuild.types.js";
import type { MessageSender, TaskIdProvider } from "../tools/index.js";
import { StatusService } from "../services/status.service.js";
import { buildPerTableToolsAsync, buildUpdateTableToolsAsync } from "../utils/per-table-tools.js";
import { redactSensitiveData } from "../utils/log-redaction.js";
import { attachDelegateAgentTool } from "./delegate-agent.js";
import { VariableStore } from "../utils/variable-store.js";
import { resolveLegacyCronToolName, getMissingCronTools } from "../utils/cron-tool-validation.js";



export class CronAgent extends BaseAgentBase {
  //#region Data members

  private static _instance: CronAgent | null;
  /** Serializes task executions to prevent concurrent corruption of shared state. */
  private _executionMutex: Promise<void> = Promise.resolve();

  //#endregion Data members

  //#region Constructors

  private constructor() {
    super({ maxSteps: CRON_AGENT_MAX_STEPS });
  }

  //#endregion Constructors

  //#region Public methods

  public static getInstance(): CronAgent {
    if (!CronAgent._instance) {
      CronAgent._instance = new CronAgent();
    }

    return CronAgent._instance;
  }

  public async executeTaskAsync(
    task: IScheduledTask,
    messageSender: MessageSender,
    taskIdProvider: TaskIdProvider,
    executionContext: IExecutionContext,
    traceCollector?: ITraceCollector,
  ): Promise<IAgentResult> {
    // Serialize task executions to prevent concurrent corruption of shared state
    // (this._agent, token counters, compaction flags) when run_timed bypasses scheduler.
    let releaseMutex: (() => void) | undefined;
    const previousTask: Promise<void> = this._executionMutex;
    this._executionMutex = new Promise<void>((resolve): void => { releaseMutex = resolve; });
    await previousTask;

    let run: IntervalRun | undefined;
    try {
      const scheduler = ConfigService.getInstance().getConfig().scheduler;
      const activation = "Execute the scheduled task according to your instructions.\n\n" +
        getCurrentTimeContext(scheduler?.timezone);
      if (task.schedule.type === "interval") {
        run = new IntervalRun(task, activation, scheduler?.historyTokens ?? 10_000,
          executionContext.dryRun === true, traceCollector);
        const current = run;
        this.setMessagesSink(messages => { current.messages = messages; });
      }
      return await this._executeTaskInnerAsync(task, messageSender, taskIdProvider, executionContext,
        run?.history.activation ?? activation, run, traceCollector);
    } finally {
      this.setMessagesSink(null);
      releaseMutex!();
      run?.history.close();
    }
  }

  private async _executeTaskInnerAsync(
    task: IScheduledTask,
    messageSender: MessageSender,
    taskIdProvider: TaskIdProvider,
    executionContext: IExecutionContext,
    activation: string,
    run?: IntervalRun,
    traceCollector?: ITraceCollector,
  ): Promise<IAgentResult> {
    executionContext.taskName = task.name;
    executionContext.taskDescription = task.description;
    executionContext.taskInstructions = task.instructions;

    // Reset stale compaction flag from any previous task execution.
    // CronAgent is a singleton — without this reset, a context-exceeded error
    // in one task would force compaction on the NEXT task even if its context
    // is tiny (e.g. 5k tokens at 5% utilization).
    this._forceCompactionOnNextStep = false;
    
    const basePrompt: string = await PromptService.getInstance().getPromptAsync(
      PROMPT_CRON_AGENT,
    );

    const config = ConfigService.getInstance().getConfig();
    const policy = run ? intervalPrompt(basePrompt, task, run) : basePrompt.replace(/<\/?once_only>/g, "");
    const instructionsFor = (tools: ToolSet): string =>
      [policy, buildScheduledToolGuidance(Object.keys(tools))].filter(Boolean).join("\n\n") +
      `\n\n<task_context>\nTask: ${task.name}\nDescription: ${task.description}\nInstructions: ${task.instructions}\n</task_context>`;
    const appendCurrentTimeContext = (instruction: string): string =>
      `${instruction}\n\n${getCurrentTimeContext(config.scheduler?.timezone)}`;

    let pendingRebuild: ICreateTableRebuildInfo | null = null;
    let rebuildCount: number = 0;
    const maxRebuildRestarts: number = 2;

    const resolveToolsAsync = async (): Promise<ToolSet> => this._resolveTools(
      run ? task.tools.filter(name => name !== "send_message" && name !== "get_previous_message") : task.tools,
      messageSender,
      taskIdProvider,
      executionContext,
      (info: ICreateTableRebuildInfo): void => {
        pendingRebuild = info;
      },
      run,
    );

    let tools: ToolSet = await resolveToolsAsync();
    
    const aiProviderService: AiProviderService = AiProviderService.getInstance();
    const model: LanguageModel = aiProviderService.getModel();
    const contextWindow: number = aiProviderService.getContextWindow();
    this.updateContextWindow(contextWindow);

    const statusService: StatusService = StatusService.getInstance();

    const onStepAsync = async (
      stepNumber: number,
      toolCalls: IToolCallSummary[],
    ): Promise<void> => {
      // Update spinner label so concurrent user sessions don't leave a stale label
      const toolNames: string = toolCalls.map((tc) => tc.name).join(", ");
      statusService.setStatus("tool_execution", `Cron: ${task.name} — Step ${stepNumber}: ${toolNames}`, {
        stepNumber,
        taskName: task.name,
      });

      // Log token usage at each step to track accumulation during long-running tasks
      if (this._estimatedInputTokens > 0 || this._providerInputTokens !== null) {
        const hardLimit = Math.floor(this._contextWindow * 0.85);
        const utilization = (this._estimatedInputTokens / this._contextWindow) * 100;
        
        this._logger.info(`Step ${stepNumber}: Token usage tracking`, {
          estimatedInputTokens: this._estimatedInputTokens,
          providerInputTokens: this._providerInputTokens,
          contextWindow: this._contextWindow,
          utilization: `${utilization.toFixed(1)}%`,
          hardLimit: hardLimit,
          remainingTokens: Math.max(0, hardLimit - this._estimatedInputTokens),
        });
      }

      for (const tc of toolCalls) {
        const argsStr = JSON.stringify(tc.input).slice(0, 500);
        const resultStr = tc.result !== undefined 
          ? JSON.stringify(tc.result).slice(0, 500) 
          : "(pending)";
        this._logger.debug(`Step ${stepNumber}: tool_call ${tc.name} ${argsStr}`);
        this._logger.debug(`Step ${stepNumber}: tool_result ${tc.name} ${resultStr}`);

        const loggingConfig = ConfigService.getInstance().getLoggingConfig();
        if (loggingConfig.fullToolArgs) {
          const maxBytes: number = loggingConfig.fullToolArgsMaxBytes ?? 200000;
          const redactedInput: unknown = redactSensitiveData(tc.input);
          const redactedOutput: unknown = redactSensitiveData(tc.result);
          const serializedPayload: string = JSON.stringify({ input: redactedInput, output: redactedOutput });
          const truncated: boolean = Buffer.byteLength(serializedPayload, "utf-8") > maxBytes;

          this._logger.logStructured("tool", {
            scope: "cron",
            taskName: task.name,
            taskId: task.taskId,
            stepNumber,
            toolName: tc.name,
            isError: tc.isError ?? false,
            truncated,
            maxBytes,
            input: truncated ? JSON.stringify(redactedInput).slice(0, maxBytes) : redactedInput,
            output: truncated ? JSON.stringify(redactedOutput).slice(0, maxBytes) : redactedOutput,
          });
        }

        if (traceCollector && !run) {
          traceCollector.addTrace({
            step: stepNumber,
            name: tc.name,
            input: tc.input,
            output: tc.result,
            isError: tc.isError ?? false,
          });
        }
      }
    };

    const build = (available: ToolSet): void => this._buildAgent(
      model, instructionsFor(tools), available, onStepAsync,
      undefined, undefined, undefined, undefined, undefined,
      () => pendingRebuild !== null || !!run?.finish,
    );
    build(tools);

    let currentInstruction = activation;

    // Shared store across the rebuild-restart loop: re-entering processMessageAsync
    // per restart would otherwise lose pre-restart variables (the dominant
    // RSS -> create_table -> write_table relay). Created before while(true) so it
    // outlives every restart; processMessageAsync borrows it (ownsStore=false).
    const variableStore = run?.variables ?? new VariableStore();
    while (true) {
      const result = await this.processMessageAsync(currentInstruction, undefined, variableStore, run);
      if (run?.finish) return run.complete(messageSender);

      if (pendingRebuild !== null && rebuildCount < maxRebuildRestarts) {
        const info: ICreateTableRebuildInfo = pendingRebuild;
        pendingRebuild = null;
        rebuildCount++;

        this._logger.info("Cron create_table triggered tool rebuild, restarting run", {
          taskId: task.taskId,
          taskName: task.name,
          toolName: info.toolName,
          tableName: info.tableName,
          restartCount: rebuildCount,
        });

        tools = await resolveToolsAsync();

        build(tools);

        currentInstruction = appendCurrentTimeContext(
          `[System] A new tool "${info.toolName}" for the "${info.tableName}" table is now available. Continue the task and use it when needed.`,
        );
        continue;
      }

      const pendingToolName: string | undefined = (pendingRebuild as ICreateTableRebuildInfo | null)?.toolName;
      if (pendingToolName && rebuildCount >= maxRebuildRestarts) {
        this._logger.warn("Cron tool rebuild restart budget exhausted", {
          taskId: task.taskId,
          taskName: task.name,
          maxRestarts: maxRebuildRestarts,
          pendingTool: pendingToolName,
        });
        pendingRebuild = null;
      }

      if (run) {
        // Repair a prose-only ending without replaying the task or its side effects.
        build({ finish_task: tools.finish_task });
        await this.processMessageAsync(
          "End now with finish_task only. Use the existing results. Do not repeat any work.",
          undefined, variableStore, run,
        );
        return run.complete(messageSender);
      }
      return result;
    }
  }

  //#endregion Public methods

  //#region Private methods

  private async _resolveTools(
    toolNames: string[],
    messageSender: MessageSender,
    taskIdProvider: TaskIdProvider,
    executionContext: IExecutionContext,
    onCreateTableRebuild?: (info: ICreateTableRebuildInfo) => void,
    run?: IntervalRun,
  ): Promise<ToolSet> {
    const readTracker: FileReadTracker = new FileReadTracker();
    const supportsVision: boolean = AiProviderService.getInstance().getSupportsVision();

    const availableTools: Record<string, Tool> = {
      ...createAgentBaseToolSet(messageSender, readTracker),
      send_message: createSendMessageToolWithHistory(messageSender, taskIdProvider, executionContext),
      get_previous_message: createGetPreviousMessageTool(executionContext),
      create_table: wrapCreateTableTool(createTableTool, onCreateTableRebuild),
      inspect_variable: createInspectVariableTool(() => this._currentVariableStore),
      verify_claim_evidence: createVerifyClaimEvidenceTool(() => this._currentVariableStore),
    };

    if (supportsVision) {
      availableTools.read_image = createReadImageTool(readTracker);
    }

    // Merge per-table write tools
    const [writeResult, updateResult] = await Promise.all([
      buildPerTableToolsAsync(),
      buildUpdateTableToolsAsync(),
    ]);

    if (writeResult.dbStatus === "corrupt" || updateResult.dbStatus === "corrupt") {
      this._logger.error("Database corrupt - per-table tools unavailable", {
        writeDbStatus: writeResult.dbStatus,
        updateDbStatus: updateResult.dbStatus,
      });
      try {
        const { MessagingService } = await import("../services/messaging.service.js");
        await MessagingService.getInstance().sendMessageAsync({
          platform: "telegram",
          userId: "SYSTEM",
          text: "⚠️ Database is corrupted. Per-table tools are unavailable until the database is repaired.",
          replyToMessageId: null,
        });
      } catch {
        // Don't fail if notification fails
      }
    }

    for (const [name, toolDef] of Object.entries(writeResult.tools)) {
      availableTools[name] = toolDef;
    }
    for (const [name, toolDef] of Object.entries(updateResult.tools)) {
      availableTools[name] = toolDef;
    }

    availableTools.list_skills = listSkillsTool;
    availableTools.load_skill = loadSkillTool;
    availableTools.get_skill_file = getSkillFileTool;

    // Recover MCP servers that failed to connect earlier. Throttled internally.
    await McpService.getInstance().ensureConnectedAsync();

    // Merge every tool discovered from connected MCP servers. Each server
    // contributes its current mcp.<serverId>.<toolName> tools; missing servers
    // simply leave no such entries, and unknown task tool names are skipped below.
    const mcpTools = McpService.getInstance().getTools();
    for (const [name, toolDef] of Object.entries(mcpTools)) {
      availableTools[name] = toolDef as Tool;
    }

    const missingTools = getMissingCronTools(toolNames, availableTools);
    if (missingTools.length > 0) {
      throw new Error(`Scheduled task cannot run: required tools unavailable: ${missingTools.join(", ")}. Check MCP status and task tool configuration.`);
    }

    const resolvedTools: ToolSet = {};
    const effectiveToolNames: string[] = toolNames;
    for (const toolName of effectiveToolNames) {
      // Deprecated scheduled tasks remain functional, but the actual tool is
      // discovered over MCP rather than backed by a hardcoded HTTP client.
      const tool: Tool | undefined = availableTools[resolveLegacyCronToolName(toolName)];

      // Every requested tool was verified above. Preserve the legacy name
      // only as an invocation alias when executing older persisted schedules.
      resolvedTools[toolName] = tool!;
    }

    // inspect_variable is infrastructure for reading captured stubs; expose it
    // even when older task definitions do not list it explicitly.
    resolvedTools.inspect_variable = createInspectVariableTool(() => this._currentVariableStore);
    resolvedTools.run_code = createRunCodeTool(() => this._currentVariableStore);
    resolvedTools.verify_claim_evidence = createVerifyClaimEvidenceTool(() => this._currentVariableStore);

    if (run) Object.assign(resolvedTools, run.tools());

    if (effectiveToolNames.includes("delegate_agent")) {
      attachDelegateAgentTool(resolvedTools, AiProviderService.getInstance().getModel());
    }

    return conciseToolDescriptions(canonicalToolCatalog(resolvedTools));
  }

  //#endregion Private methods
}
