import { z } from "zod";
import { isToolAllowed } from "../helpers/tool-registry.js";
import type { IScheduledTask } from "../shared/types/index.js";

export const deliverySchema = z.enum(["on_match", "every_run", "silent"])
  .describe("on_match for conditional alerts, every_run for reports and reminders, silent for private work only.");

export type Delivery = z.infer<typeof deliverySchema>;
export const automaticRunTools = ["finish_task", "get_run_history", "inspect_variable", "run_code", "verify_claim_evidence"];
type StoredDelivery = Pick<IScheduledTask, "notifyUser" | "tools">;

function isDeliveryTool(name: string): boolean {
  return name === "finish_task" || name === "send_message";
}

// Older jobs encode conditional delivery in their tool list. Keep the disk format
// and legacy APIs intact. The chat agent chooses one policy independently of tools.
export function deliveryFor(task: StoredDelivery): Delivery {
  if (task.notifyUser) return "every_run";
  return task.tools.some(isDeliveryTool) ? "on_match" : "silent";
}

export function deliverySettings(delivery: Delivery, selected: readonly string[], observations: readonly string[] = []): StoredDelivery {
  // These are provided after tool resolution, even if the draft lists them.
  const tools = [...new Set(selected.filter(name => !isDeliveryTool(name) && name !== "get_previous_message" && !automaticRunTools.includes(name)))];
  // A read explicitly requested as evidence need not be named twice. Never infer
  // a shell command, browser interaction or write from an observation constraint.
  for (const name of observations) {
    if (name.startsWith("mcp.") && isToolAllowed(name, "read_only") && !tools.includes(name)) tools.push(name);
  }
  if (delivery !== "silent") tools.push("finish_task");
  // The persisted schema requires a nonempty list. History is always available.
  if (!tools.length) tools.push("get_run_history");
  return { tools, notifyUser: delivery === "every_run" };
}

// Both authoring and execution must agree about what the runner already knows.
export function monitoringDefaults(type: IScheduledTask["schedule"]["type"]): string {
  if (type !== "interval") return "";
  return "For change monitoring, unless the task specifies otherwise, start with the latest page or batch on the first run. " +
    "Check the actual records, including unfamiliar names. Treat examples as illustrative. " +
    "Compare stable IDs and values with the last complete summary in task history. Follow real links until that boundary. " +
    "If coverage is incomplete, record the gap and where to resume. Keep the last complete boundary. " +
    "Save coverage and relevant IDs and values in the private summary. Compare alerts with successful deliveries.";
}
