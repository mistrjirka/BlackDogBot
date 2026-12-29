import { describe, expect, it } from "vitest";
import { VariableStore } from "../../src/utils/variable-store.js";
import { createInspectVariableTool } from "../../src/tools/inspect-variable.tool.js";
import { createRunCodeTool } from "../../src/tools/run-code.tool.js";

function invoke(tool: { execute?: unknown }, input: unknown): Promise<unknown> {
  return (tool.execute as (args: unknown, options: never) => Promise<unknown>)(input, {} as never);
}

describe("large tool results give executable blackboard guidance", () => {
  it("continues from a large browser result without calling the browser again", async () => {
    const store = new VariableStore();
    const html = "<h1>PS4 exploit table</h1>" + " filler".repeat(250) +
      "<table><tr><td>12.50</td><td>userland exploit</td><td>kernel status here</td></tr></table>" +
      " filler".repeat(1100);
    let fetchCount = 0;
    const browserFetch = () => { fetchCount++; return html; };
    const stub = store.maybeCapture("mcp.stealth.browser_read_html", browserFetch(), true) as {
      variable: string; savedToVariable: string; previewOnly: boolean;
      readNextWith: { tool: string; arguments: { name: string; offset: number; maxChars: number } };
      searchWith: { tool: string; arguments: { code: string } };
      preview: string;
    };
    expect(stub.savedToVariable).toBe(stub.variable);
    expect(stub.previewOnly).toBe(true);
    expect(stub.readNextWith.tool).toBe("inspect_variable");
    expect(stub.searchWith.tool).toBe("run_code");
    expect(stub.preview).not.toContain("12.50");

    const read = await invoke(createInspectVariableTool(() => store), stub.readNextWith.arguments) as {
      content: string; totalChars: number; nextOffset: number | null;
    };
    expect(read.content).toContain("12.50");
    expect(read.totalChars).toBe(html.length);
    expect(read.nextOffset).not.toBeNull();
    const run = await invoke(createRunCodeTool(() => store), {
      code: `const s = ${stub.variable}; const p = s.indexOf("12.50"); print(s.slice(p, p+80));`,
    }) as { ok: boolean; display: string };
    expect(run.ok).toBe(true);
    expect(run.display).toContain("12.50");
    expect(fetchCount).toBe(1);
  });
});

describe("complete links across tool output boundaries", () => {
  const url = "https://news.example/article/123456789?edition=cs&topic=trains#board";

  it("uses the stored offset after escaped text and defers the whole URL to both continuations", async () => {
    const store = new VariableStore();
    const prefix = 'Title: "News"\n'.repeat(69) + "URL: ";
    const value = prefix + url + "\n" + "more ".repeat(1000);
    const stub = store.maybeCapture("search", value) as {
      preview: string; readNextWith: { arguments: { offset: number } }; searchWith: { arguments: { code: string } };
    };
    expect(stub.preview).toBe(prefix);
    expect(stub.readNextWith.arguments.offset).toBe(prefix.length);
    const read = await invoke(createInspectVariableTool(() => store), stub.readNextWith.arguments) as { content: string };
    const code = await invoke(createRunCodeTool(() => store), stub.searchWith.arguments) as { display: string };
    expect(read.content.startsWith(url)).toBe(true);
    expect(code.display.startsWith(url)).toBe(true);
  });

  it.each(["array", "object"])("keeps a URL intact in a serialized %s preview", async kind => {
    const store = new VariableStore();
    const row = { title: "a".repeat(1150), url, body: "z".repeat(3600) };
    const value = kind === "array" ? [row] : { row };
    const stub = store.maybeCapture("data", value) as { preview: string; readNextWith: { arguments: object } };
    expect(stub.preview).not.toContain("https:");
    const read = await invoke(createInspectVariableTool(() => store), stub.readNextWith.arguments) as { content: string };
    expect(read.content.startsWith(url)).toBe(true);
    expect(stub.preview + read.content).toBe(JSON.stringify(value));
  });

  it("counts exactly the visible characters when print stops inside a link", async () => {
    const store = new VariableStore();
    const prefix = "A".repeat(480) + "\n";
    const text = prefix + url + "\nend";
    const output = await invoke(createRunCodeTool(() => store), {
      code: "print(" + JSON.stringify(text) + ")", maxOutputChars: 500,
    }) as { display: string; output: object; nextWith: { arguments: { offset: number } } };
    expect(output.display).toBe(prefix);
    expect(output.output).toMatchObject({ shownChars: prefix.length, omittedChars: text.length - prefix.length });
    expect(output.nextWith.arguments.offset).toBe(prefix.length);
    const next = await invoke(createInspectVariableTool(() => store), output.nextWith.arguments) as { content: string };
    expect(output.display + next.content).toBe(text);
  });

  it("avoids a cut in the scheme and reports a too-small page without looping", async () => {
    const store = new VariableStore();
    const { variable: name } = store.maybeCapture("page", "URL: " + url, true) as { variable: string };
    const tool = createInspectVariableTool(() => store);
    expect(await invoke(tool, { name, offset: 0, maxChars: 7 })).toMatchObject({ content: "URL: ", nextOffset: 5 });
    expect(await invoke(tool, { name, offset: 5, maxChars: 8 })).toMatchObject({ error: "link_exceeds_page", offset: 5 });
    expect(await invoke(tool, { name, offset: 5, maxChars: url.length })).toMatchObject({ content: url, nextOffset: null });
  });
});
