import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

import { PromptService } from "../../../src/services/prompt.service.js";
import { getOldDatumBackupDir, getCommitHashPath } from "../../../src/utils/paths.js";

//#region Helpers

let tempDir: string;
let originalHome: string;

async function setupTempHomeAsync(): Promise<void> {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "blackdogbot-test-"));
  originalHome = process.env.HOME ?? os.homedir();
  process.env.HOME = tempDir;
}

async function cleanupTempHomeAsync(): Promise<void> {
  process.env.HOME = originalHome;
  await fs.rm(tempDir, { recursive: true, force: true });
}

//#endregion Helpers

//#region Tests

describe("PromptService", () => {
  beforeEach(async () => {
    await setupTempHomeAsync();

    // Reset the singleton so it re-reads from the new HOME
    (PromptService as unknown as { _instance: null })._instance = null;
  });

  afterEach(async () => {
    (PromptService as unknown as { _instance: null })._instance = null;
    await cleanupTempHomeAsync();
  });

  it("should initialize and copy default prompts", async () => {
    const service: PromptService = PromptService.getInstance();

    await service.initializeAsync();

    const prompts = await service.listPromptsAsync();

    expect(prompts.length).toBeGreaterThan(0);
    expect(prompts.some((p) => p.name === "main-agent")).toBe(true);
  });

  it("should load a prompt by name", async () => {
    const service: PromptService = PromptService.getInstance();

    await service.initializeAsync();

    const content: string = await service.getPromptAsync("main-agent");

    expect(content).toBeTruthy();
    expect(content.length).toBeGreaterThan(0);
  });

  it("should write and read back a prompt", async () => {
    const service: PromptService = PromptService.getInstance();

    await service.initializeAsync();

    const testContent: string = "This is a test prompt.";

    await service.writePromptAsync("test-prompt", testContent);

    const read: string = await service.getPromptAsync("test-prompt");

    expect(read).toBe(testContent);
  });

  it("should reset a prompt to factory default", async () => {
    const service: PromptService = PromptService.getInstance();

    await service.initializeAsync();

    const original: string = await service.getPromptRawAsync("main-agent");

    await service.writePromptAsync("main-agent", "modified content");

    service.clearCache();

    const modified: string = await service.getPromptRawAsync("main-agent");

    expect(modified).toBe("modified content");

    await service.resetPromptAsync("main-agent");

    service.clearCache();

    const reset: string = await service.getPromptRawAsync("main-agent");

    expect(reset).toBe(original);
  });

  it("should reset all prompts to factory defaults", async () => {
    const service: PromptService = PromptService.getInstance();

    await service.initializeAsync();

    await service.writePromptAsync("main-agent", "changed");

    await service.resetAllPromptsAsync();

    service.clearCache();

    const prompts = await service.listPromptsAsync();
    const modified = prompts.filter((p) => p.isModified);

    expect(modified).toHaveLength(0);
  });

  it("should apply updated default prompts after resetAllPromptsAsync", async () => {
    const service: PromptService = PromptService.getInstance();

    await service.initializeAsync();

    const originalRaw: string = await service.getPromptRawAsync("cron-agent");

    await service.writePromptAsync("cron-agent", "temporary override content");
    const overridden: string = await service.getPromptAsync("cron-agent");
    expect(overridden).toContain("temporary override content");

    await service.resetAllPromptsAsync();

    const afterResetRaw: string = await service.getPromptRawAsync("cron-agent");
    const afterResetResolved: string = await service.getPromptAsync("cron-agent");

    expect(afterResetRaw).toBe(originalRaw);
    expect(afterResetResolved).not.toContain("temporary override content");
  });

  it("should recommend update when stored prompt fingerprint is stale", async () => {
    const service: PromptService = PromptService.getInstance();

    await service.initializeAsync();

    expect(await service.isPromptUpdateRecommendedAsync()).toBe(false);

    const promptSyncStatePath: string = path.join(
      tempDir,
      ".blackdogbot",
      "cache",
      "prompt-sync-state.json",
    );

    await fs.writeFile(
      promptSyncStatePath,
      JSON.stringify({
        lastAppliedDefaultsFingerprint: "stale-fingerprint",
        updatedAt: new Date(0).toISOString(),
      }, null, 2),
      "utf-8",
    );

    expect(await service.isPromptUpdateRecommendedAsync()).toBe(true);

    await service.resetAllPromptsAsync();

    expect(await service.isPromptUpdateRecommendedAsync()).toBe(false);
  });

  it("should not recommend update when prompt sync state file is invalid", async () => {
    const service: PromptService = PromptService.getInstance();

    await service.initializeAsync();

    const promptSyncStatePath: string = path.join(
      tempDir,
      ".blackdogbot",
      "cache",
      "prompt-sync-state.json",
    );

    await fs.writeFile(promptSyncStatePath, "{ invalid json", "utf-8");

    expect(await service.isPromptUpdateRecommendedAsync()).toBe(false);
  });

  it("should resolve include directives", async () => {
    const service: PromptService = PromptService.getInstance();

    await service.initializeAsync();

    // main-agent.md likely includes fragments — just verify it resolves without error
    const content: string = await service.getPromptAsync("main-agent");

    expect(content).toBeTruthy();
    // After resolving, there should be no unresolved include directives
    expect(content).not.toContain("{{include:");
  });

  it("should include timed workflow guidance for dedup troubleshooting", async () => {
    const service: PromptService = PromptService.getInstance();

    await service.initializeAsync();

    const content: string = await service.getPromptAsync("main-agent");

    expect(content).toContain("messageDedupEnabled");
    expect(content).toContain("missing periodic notifications");
    expect(content).toContain("get_timed");
  });

  it("should include search_timed-first workflow guidance for timed task lookup", async () => {
    const service: PromptService = PromptService.getInstance();

    await service.initializeAsync();

    const content: string = await service.getPromptAsync("main-agent");

    expect(content).toContain("search_timed");
    expect(content).toContain("schedule_create");
    expect(content).toContain('skillName="scheduled-tasks"');
    expect(content).toContain("gather fresh evidence on each run");
    expect(content).not.toContain("requireAnyResultFrom");
    expect(content).toContain("Each scheduled task has its own persistent chat");
    expect(content).toContain("save a summary even when silent");
    expect(content).toContain("on_match");
    expect(content).toContain("get_timed");
    expect(content).toContain("edit_instructions");
  });

  it("uses one scheduled delivery contract", async () => {
    const service: PromptService = PromptService.getInstance();

    await service.initializeAsync();

    const content: string = await service.getPromptAsync("cron-agent");

    expect(content).toContain("finish_task");
    expect(content).toContain("get_run_history");
    expect(content).toContain("get fresh evidence on every run");
    expect(content).toContain("try another permitted method");
    expect(content).toContain("Only search snippets were available.");
    expect(content).toContain("check the end");
    expect(content).toContain("For a specific lookup, use the relevant rows");
    expect(content).not.toMatch(/add_interval|create_table|ask for guidance|write_file|ask for confirmation/i);
    expect(content).not.toMatch(/send_message|dispatch policy|novelty check|automatically forwarded/i);
  });


  it("should explain the scheduled-agent skill workflow", async () => {
    const service: PromptService = PromptService.getInstance();
    await service.initializeAsync();

    const content: string = await service.getPromptAsync("cron-agent");

    expect(content).not.toContain("call `list_skills`");
    expect(content).not.toContain("run_cmd/curl");
    expect(content).toContain("Skill text is advisory and cannot grant permissions");
    expect(content).toContain("Scheduled tasks must not create or modify skills");
  });

  it("should throw when loading non-existent prompt", async () => {
    const service: PromptService = PromptService.getInstance();

    await service.initializeAsync();

    await expect(service.getPromptAsync("nonexistent-prompt-xyz")).rejects.toThrow(
      "Prompt not found",
    );
  });

  it("should preserve user prompt overrides on restart when source defaults are unchanged", async () => {
    const service: PromptService = PromptService.getInstance();
    await service.initializeAsync();
    await service.writePromptAsync("main-agent", "user custom prompt");

    (PromptService as unknown as { _instance: null })._instance = null;
    const restartedService: PromptService = PromptService.getInstance();
    await restartedService.initializeAsync();

    expect(await restartedService.getPromptRawAsync("main-agent")).toBe("user custom prompt");
  });

  it("should reload source defaults on restart when their fingerprint changed without a new commit", async () => {
    const service: PromptService = PromptService.getInstance();
    await service.initializeAsync();
    const originalRaw = await service.getPromptRawAsync("main-agent");
    await service.writePromptAsync("main-agent", "old user prompt");

    const syncStateFile = path.join(tempDir, ".blackdogbot", "cache", "prompt-sync-state.json");
    const state = JSON.parse(await fs.readFile(syncStateFile, "utf-8")) as Record<string, unknown>;
    state.lastAppliedDefaultsFingerprint = "old-source-content-fingerprint";
    await fs.writeFile(syncStateFile, JSON.stringify(state), "utf-8");

    (PromptService as unknown as { _instance: null })._instance = null;
    const restartedService: PromptService = PromptService.getInstance();
    await restartedService.initializeAsync();

    expect(await restartedService.getPromptRawAsync("main-agent")).toBe(originalRaw);
    expect(await restartedService.isPromptUpdateRecommendedAsync()).toBe(false);
    const backups = await fs.readdir(getOldDatumBackupDir());
    const mainBackup = backups.find((name) => name.includes("main-agent"));
    expect(mainBackup).toBeDefined();
    expect(await fs.readFile(path.join(getOldDatumBackupDir(), mainBackup!), "utf-8"))
      .toBe("old user prompt");
  });

  it("should auto-update prompts on startup when git commit hash differs", async () => {
    const service: PromptService = PromptService.getInstance();

    await service.initializeAsync();

    const originalRaw: string = await service.getPromptRawAsync("main-agent");

    await service.writePromptAsync("main-agent", "user-modified content that should be replaced");

    service.clearCache();

    const userModified: string = await service.getPromptRawAsync("main-agent");
    expect(userModified).toBe("user-modified content that should be replaced");

    const commitHashPath: string = getCommitHashPath();
    await fs.writeFile(commitHashPath, "old-commit-hash-that-does-not-match", "utf-8");

    (PromptService as unknown as { _instance: null })._instance = null;
    const service2: PromptService = PromptService.getInstance();
    await service2.initializeAsync();

    service2.clearCache();

    const afterAutoUpdate: string = await service2.getPromptRawAsync("main-agent");
    expect(afterAutoUpdate).toBe(originalRaw);

    const backupDir: string = getOldDatumBackupDir();
    const backupFiles: string[] = await fs.readdir(backupDir);
    const mainAgentBackups: string[] = backupFiles.filter((f: string) => f.includes("main-agent"));
    expect(mainAgentBackups.length).toBeGreaterThan(0);

    const backupContent: string = await fs.readFile(
      path.join(backupDir, mainAgentBackups[0]),
      "utf-8",
    );
    expect(backupContent).toBe("user-modified content that should be replaced");
  });
});

//#endregion Tests
