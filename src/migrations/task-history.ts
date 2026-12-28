import { stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { TaskHistory, type ImportedEvent } from "../services/task-history.js";
import type { IScheduledTask } from "../shared/types/cron.types.js";

const vectorMessage = z.object({
  collection: z.string().min(1),
  content: z.string().min(1),
  createdAt: z.string().datetime({ offset: true }),
});

type LegacyTask = Pick<IScheduledTask, "taskId" | "messageHistory" | "messageSummary" | "summaryGeneratedAt" | "createdAt">;

async function readArchive(directory: string, pending: Map<string, ImportedEvent[]>) {
  const tableName = "cron-messages";
  try {
    await stat(path.join(directory, tableName + ".lance"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  const { connect } = await import("@lancedb/lancedb");
  const connection = await connect(directory);
  try {
    const table = await connection.openTable(tableName);
    try {
      // Read only the original notification. No embeddings or model calls.
      for await (const batch of table.query().select(["collection", "content", "createdAt"])) {
        for (const raw of batch.toArray()) {
          const row = vectorMessage.parse(raw);
          pending.get(row.collection)?.push({ kind: "message", at: row.createdAt, text: row.content });
        }
      }
    } finally { table.close(); }
  } finally { connection.close(); }
}

/** Run before scheduling. Replays after an interrupted import are safe per task. */
export async function migrateTaskHistory(tasks: Iterable<LegacyTask>, directory: string, seal = true) {
  const pending = new Map<string, ImportedEvent[]>();
  for (const task of tasks) {
    if (TaskHistory.hasImported(task.taskId)) continue;
    const events: ImportedEvent[] = (task.messageHistory ?? []).map(message => ({
      kind: "message", at: message.sentAt, text: message.content,
    }));
    if (task.messageSummary) events.push({
      kind: "summary", at: task.summaryGeneratedAt ?? task.createdAt, text: task.messageSummary,
    });
    pending.set(task.taskId, events);
  }
  if (!pending.size) return 0;
  await readArchive(directory, pending);
  let count = 0;
  for (const [id, events] of pending) {
    const journal = new TaskHistory(id, "", true);
    try { count += journal.importEvents(events, seal); }
    finally { journal.close(); }
  }
  return count;
}
