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
  let fallbackQueue = Promise.resolve();
  const result: ToolSet = { ...tools };
  for (const [name, def] of Object.entries(tools)) {
    if (!def.execute) continue;
    const run = def.execute;
    result[name] = {
      ...def,
      execute: async (input: unknown, opts: Parameters<typeof run>[1]) => {
        const report = webRun.getStore();
        if (!report) return run(input, opts);
        const key = opts.toolCallId || randomUUID();
        report("tool", name + " " + preview(input), key);
        try {
          const out = await run(input, opts);
          const info = preview(out);
          const failed =
            out?.ok === false ||
            (name === "send_file" && out?.sent === false) ||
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
            const fallback = async () => {
              if (opts.abortSignal?.aborted) return out;
              const target = stealth
                ? {
                    browser:
                      "reader" + randomUUID().replaceAll("-", "").slice(0, 8),
                  }
                : {};
              const options = () => ({ ...opts, toolCallId: randomUUID() });
              const opened = await stealth?.execute?.(target, options());
              if (opened?.isError) return opened;
              try {
                const nav = await browser.execute!(
                  { ...target, url },
                  options(),
                );
                const read = result["mcp.stealth.browser_read_text"];
                if (
                  read?.execute &&
                  !nav?.isError &&
                  !/HTTP [45]\d\d/.test(preview(nav))
                )
                  return await read.execute(target, options());
                return nav;
              } finally {
                if (stealth)
                  try {
                    await result["mcp.stealth.browser_close"]?.execute?.(
                      target,
                      { ...options(), abortSignal: undefined },
                    );
                  } catch {
                    report("note", "Could not close the temporary reader.");
                  }
              }
            };
            const task = fallbackQueue.then(fallback);
            fallbackQueue = task.then(
              () => {},
              () => {},
            );
            return await task;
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
                name.startsWith("mcp.stealth.")
                  ? { browser: (input as { browser?: string }).browser }
                  : { type: "jpeg" },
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

export const effortScope = new AsyncLocalStorage<string>();
export const efforts = ["off", "low", "high", "xhigh"];
export function qwenThinking(body: Record<string, unknown>, effort: string) {
  if (!efforts.includes(effort)) return false;
  body.chat_template_kwargs = {
    ...(body.chat_template_kwargs as object),
    enable_thinking: effort !== "off",
    reasoning_effort: effort,
  };
  body.reasoning_format = "deepseek";
  return true;
}
export function webStream(report: Report) {
  let thought = "";
  function flush() {
    if (thought) report("thinking", thought);
    thought = "";
  }
  return (part: {
    type: string;
    text?: string;
    toolName?: string;
    id?: string;
    delta?: string;
  }) => {
    if (part.type === "reasoning-delta") {
      thought += part.text;
      report("thoughtDelta", part.text ?? "");
    }
    if (
      [
        "reasoning-end",
        "finish-step",
        "finish",
        "text-start",
        "tool-input-start",
      ].includes(part.type)
    )
      flush();
    if (part.type === "tool-input-start")
      report("preparing", part.toolName ?? "tool", part.id);
    if (part.type === "tool-input-delta")
      report("argument", part.delta ?? "", part.id);
    if (part.type === "text-delta") report("textDelta", part.text ?? "");
    if (part.type === "start-step") report("draft", "");
  };
}
