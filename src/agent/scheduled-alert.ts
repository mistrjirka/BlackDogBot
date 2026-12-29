import { z } from "zod";
import type { IScheduledTask } from "../shared/types/index.js";
import { finishSchema } from "../services/task-history.js";
import { deliveryFor } from "../utils/scheduled-policy.js";
import { hasWebResearchTools } from "./web-research-routing.js";

export function usesAlertItems(task: IScheduledTask): boolean {
  return task.schedule.type === "interval" && deliveryFor(task) === "on_match"
    && (task.tools.includes("fetch_rss") || hasWebResearchTools(task.tools));
}

function isSourceLink(raw: string): boolean {
  if (!raw) return true;
  if (!/^https?:\/\/[^/?#]/i.test(raw) || /[\s<>\\]/.test(raw)) return false;
  try {
    const url = new URL(raw);
    return !url.username && !url.password;
  } catch {
    return false;
  }
}

function plainField(max: number, min = 0) {
  return z.string().trim().min(min).max(max).refine(value => !/https?:\/\//i.test(value), "Move the link to url. It is already displayed there.");
}

export const alertSchema = finishSchema.extend({
  message: plainField(120).describe("Short topic OR the requested shared caveat. No results or claims of verification. Empty when silent."),
  items: z.array(z.object({
    text: plainField(200, 1).describe("One new fact or attributed claim from ONE source. No recap, links or verification labels. Show old → new with units when helpful."),
    basis: z.enum(["direct", "snippet", "indirect"]).describe("direct = read the actual content, including a feed. snippet = search preview only. indirect = secondhand claim. Reading a report does not verify its claims."),
    source: plainField(64).optional().describe("Name only the linked publisher, account, listing or seller."),
    when: plainField(48).optional().describe("Only a requested or relevant event time. No scan time."),
    url: z.string().trim().refine(isSourceLink, "Use a direct HTTP(S) URL from evidence or leave empty.")
      .describe("Exact URL for this item from this run, even for search snippets. Empty string only when no URL exists. Never invent one."),
  })).optional().describe("When notifying, supply one item per change. Omit when silent."),
});

// Keep model fields inside their own Markdown block. Links come from the URL field.
function literal(text: string): string {
  return text.replace(/\s+/gu, " ").trim().replace(/[\\`*_~[\]<>|]/g, "\\$&");
}

type AlertItems = NonNullable<z.infer<typeof alertSchema>["items"]>;

// Only link destinations observed during this run. A URL match says nothing
// about the truth of a claim or whether the underlying page was readable.
export class AlertSources {
  private readonly links = new Set<string>();

  record(value: unknown, page?: unknown): void {
    const base = typeof page === "string" && page && isSourceLink(page) ? page : undefined;
    if (base) this.links.add(new URL(base).href);
    const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
    for (const match of text.matchAll(/https?:\/\/[^\s<>"'\\]+|\]\(([^)\s]+)\)/gi)) {
      const raw = match[1] ?? match[0].replace(/[.,;)]+$/, "");
      if (!base && !isSourceLink(raw)) continue;
      try {
        this.links.add(new URL(raw.replaceAll("&amp;", "&"), base).href);
      } catch { /* malformed link in the source */ }
    }
  }

  render(taskName: string, lead: string, items: AlertItems): string {
    const checked = items.map((item): AlertItems[number] => {
      if (item.url && this.links.has(new URL(item.url).href)) return item;
      return { ...item, url: "", basis: item.basis === "snippet" ? "snippet" : "indirect" };
    });
    const heading = checked.every(item => item.basis === "direct") ? lead : taskName;
    return formatAlert(heading, checked);
  }
}

export function formatAlert(lead: string, items: AlertItems): string {
  const bullets = items.map(item => {
    const name = literal(item.source ?? "");
    const url = item.url ? new URL(item.url) : undefined;
    const link = url ? url.href.replace(/\(/g, "%28").replace(/\)/g, "%29") : "";
    const source = url ? `[${name || literal(url.hostname)}](${link})` : name;
    const qualifier = item.basis === "snippet" ? "Search snippet" : item.basis === "indirect" ? "Unconfirmed" : "";
    return "- " + [source, qualifier, literal(item.when ?? ""), literal(item.text)].filter(Boolean).join(" · ");
  });
  return `**${literal(lead)}**\n\n${bullets.join("\n")}`;
}

export function formatTaskProblem(task: IScheduledTask, status: "failed" | "skipped", reason: string, now = new Date()): string {
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: task.schedule.timezone, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZoneName: "short",
  }).format(now);
  const detail = reason === "Scheduled task ended without finish_task"
    ? "The agent stopped before submitting a result."
    : reason === "Scheduled check incomplete: no successful source result this run"
    ? "The agent could not retrieve a fresh result."
    : literal(reason);
  const excerpt = detail.length > 360 ? detail.slice(0, 357) + "…" : detail;
  return `## ${status === "failed" ? "Check failed" : "Check skipped"}\n\n**${literal(task.name)}** · ${time}\n\n${excerpt}`;
}
