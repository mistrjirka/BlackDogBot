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
  if (!/^https?:\/\//i.test(raw) || /[\s<>\\]/.test(raw)) return false;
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
  message: plainField(120).describe("Topic and count in 2–6 words or a shared caveat. No individual results. Empty when silent."),
  items: z.array(z.object({
    text: plainField(320, 1).describe("One brief change. Show old → new with units when helpful. Label uncertain claims. Omit links, source, date and repeated context."),
    source: plainField(64).optional().describe("Short link label such as publisher, listing title or seller."),
    when: plainField(48).optional().describe("Only a requested or relevant event time. No scan time."),
    url: z.string().trim().refine(isSourceLink, "Use a direct HTTP(S) URL from evidence or leave empty.").optional()
      .describe("Direct source URL from this run. Omit only if unavailable."),
  })).optional().describe("When notifying, supply one item per change. Omit when silent."),
});

// Keep model fields inside their own Markdown block. Links come from the URL field.
function literal(text: string): string {
  return text.replace(/\s+/gu, " ").trim().replace(/[\\`*_~[\]<>|]/g, "\\$&");
}

export function formatAlert(lead: string, items: NonNullable<z.infer<typeof alertSchema>["items"]>): string {
  const bullets = items.map(item => {
    const name = literal(item.source ?? "");
    const url = item.url ? new URL(item.url) : undefined;
    const link = url ? url.href.replace(/\(/g, "%28").replace(/\)/g, "%29") : "";
    const source = url ? `[${name || literal(url.hostname)}](${link})` : name;
    return "- " + [source, literal(item.when ?? ""), literal(item.text)].filter(Boolean).join(" · ");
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
