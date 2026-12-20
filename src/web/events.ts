import { AsyncLocalStorage } from "node:async_hooks";
import type { ToolSet } from "ai";
import { randomUUID } from "node:crypto";

export type Report = (kind: string, text: string, key?: string) => void;
export const webRun = new AsyncLocalStorage<Report>();
function preview(value: unknown) {
  return (
    JSON.stringify(
      value,
      (k, v) =>
        k === "data" && typeof v === "string" && v.length > 5000
          ? "[attachment]"
          : v,
      2,
    ) ?? ""
  ).slice(0, 6000);
}
export function webTools(tools: ToolSet): ToolSet {
  const result: ToolSet = { ...tools };
  for (const [name, def] of Object.entries(tools)) {
    if (!def.execute) continue;
    const run = def.execute;
    result[name] = {
      ...def,
      execute: async (input: unknown, opts: Parameters<typeof run>[1]) => {
        const report = webRun.getStore();
        if (!report) return run(input, opts);
        const key = randomUUID();
        report("tool", name + " " + preview(input), key);
        try {
          const out = await run(input, opts);
          const info = preview(out);
          const failed =
            !!out?.isError ||
            (name.endsWith(".browser_navigate") &&
              /HTTP [45]\d\d/.test(info)) ||
            out?.success === false ||
            (name === "mcp.searxng.web_url_read" &&
              /(?:HTTP|status|Error)\D{0,8}(?:403|429|5\d\d)|access denied|enable javascript|just a moment|captcha/i.test(
                info,
              ));
          report(failed ? "failure" : "result", info, key);
          const stealth = result["mcp.stealth.browser_open"];
          const browser =
            result["mcp.stealth.browser_navigate"] ??
            result["mcp.playwright.browser_navigate"];
          const url = (input as { url?: string })?.url;
          if (
            name === "mcp.searxng.web_url_read" &&
            browser?.execute &&
            url &&
            /^https?:\/\//i.test(url) &&
            (failed || info.length < 120) &&
            !opts.abortSignal?.aborted
          ) {
            report(
              "note",
              "Direct read failed or returned little text. Opening the browser.",
            );
            if (stealth?.execute) await stealth.execute({}, opts);
            const nav = await browser.execute({ url }, opts);
            const read = result["mcp.stealth.browser_read_text"];
            if (
              read?.execute &&
              !nav?.isError &&
              !/HTTP [45]\d\d/.test(preview(nav))
            )
              return await read.execute({}, opts);
            return nav;
          }
          let shot = out;
          if (
            /^mcp\.(?:playwright|stealth)\.browser_(navigate|click|click_at|press_key|navigate_back)$/.test(
              name,
            ) &&
            !failed
          ) {
            try {
              shot = await tools[
                name.replace(/browser_.*$/, "browser_take_screenshot")
              ]?.execute?.(
                name.startsWith("mcp.stealth.") ? {} : { type: "jpeg" },
                opts,
              );
            } catch {
              report("note", "Screenshot unavailable.");
            }
          }
          if (/^mcp\.(stealth|playwright)\./.test(name)) {
            for (const item of shot?.content ?? [])
              if (item.type === "image") report("image", item.data);
          }
          return out;
        } catch (e) {
          report("failure", String(e), key);
          throw e;
        }
      },
    } as typeof def;
  }
  return result;
}
