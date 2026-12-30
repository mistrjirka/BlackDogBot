import { afterEach, describe, expect, it, vi } from "vitest";
import type { ISkill } from "../../src/shared/types/index.js";
import { SkillLoaderService } from "../../src/services/skill-loader.service.js";
import { buildSkillCatalogPrompt } from "../../src/agent/skill-catalog.js";

const ready = (name: string, description: string) => ({
  name, frontmatter: { description }, skillFilePath: "/private/skill.instructions",
}) as ISkill;

afterEach(() => vi.restoreAllMocks());

describe("ready skill catalog", () => {
  it("uses only current ready metadata and shortens descriptions without reading instructions", () => {
    const loader = SkillLoaderService.getInstance();
    const list = vi.spyOn(loader, "getAvailableSkills").mockReturnValue([
      ready("z-skill", "line one\nline two"), ready("a-skill", "x".repeat(500)),
    ]);
    const read = vi.spyOn(loader, "loadSkillInstructionsAsync");
    const prompt = buildSkillCatalogPrompt(["load_skill", "list_skills"]);
    expect(prompt).toContain('"name":"a-skill"');
    expect(prompt).toContain('"description":"' + "x".repeat(239) + '…"');
    expect(prompt.indexOf('"name":"a-skill"')).toBeLessThan(prompt.indexOf('"name":"z-skill"'));
    expect(prompt).toContain("line one line two");
    expect(prompt).not.toContain("private/skill.instructions");
    expect(read).not.toHaveBeenCalled();
    list.mockReturnValue([ready("new-skill", "New ready description")]);
    expect(buildSkillCatalogPrompt(["load_skill"])).toContain("new-skill");
    expect(buildSkillCatalogPrompt(["load_skill"])).not.toContain("a-skill");
    expect(buildSkillCatalogPrompt(["list_skills"])).toBe("");
  });

  it("bounds huge catalogs and tells the model about omitted entries", () => {
    const loader = SkillLoaderService.getInstance();
    vi.spyOn(loader, "getAvailableSkills").mockReturnValue(
      Array.from({ length: 200 }, (_, i) => ready("skill-" + i, "x".repeat(500))),
    );
    const prompt = buildSkillCatalogPrompt(["load_skill", "list_skills"]);
    expect(Buffer.byteLength(prompt)).toBeLessThan(12_800);
    expect(prompt).toMatch(/more ready skill\(s\) omitted for context size/);
    expect(prompt).toContain("see omitted entries");
  });
});
