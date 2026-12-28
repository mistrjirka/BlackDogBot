import { z } from "zod";
import Database from "better-sqlite3";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { ModelMessage } from "ai";
import { getBaseDir } from "../utils/paths.js";
import { countTokens } from "../utils/token-tracker.js";
import { redactSensitiveData } from "../utils/log-redaction.js";

export const finishSchema = z.object({
  summary: z.string().trim().min(1).max(4000),
  notify: z.boolean(),
  message: z.string().trim(),
});
export type Finish = z.infer<typeof finishSchema>;
const storedFinishSchema = finishSchema.extend({ summary: z.string().min(1) });
function parseFinish(raw: string): Finish {
  const parsed: unknown = JSON.parse(raw);
  return storedFinishSchema.parse(parsed);
}
export interface ImportedEvent {
  kind: "message" | "summary";
  at: string;
  text: string;
}
function journalPath(taskId: string) {
  const key = createHash("sha256").update(taskId).digest("hex");
  return path.join(getBaseDir(), "timed-history", key + ".sqlite");
}

type Delivery = "historical" | "silent" | "pending" | "dispatched" | "failed";
interface Run {
  id: number;
  activation: string;
  finish: string | null;
  delivery: Delivery | null;
}

/** One private journal per schedule. Never load tool traces for ordinary activation. */
export class TaskHistory {
  private readonly db: Database.Database;
  private readonly id: number | null;
  readonly activation: string;

  constructor(taskId: string, activation: string, dryRun: boolean) {
    const dir = path.join(getBaseDir(), "timed-history");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new Database(journalPath(taskId));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS imports (key TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS runs (
        id INTEGER PRIMARY KEY, activation TEXT NOT NULL, finish TEXT, delivery TEXT
      );
      CREATE TABLE IF NOT EXISTS steps (
        run INTEGER NOT NULL, step INTEGER NOT NULL, calls TEXT NOT NULL,
        PRIMARY KEY (run, step)
      );
    `);
    const previous = this.db.prepare("SELECT id FROM runs WHERE finish IS NOT NULL ORDER BY id DESC LIMIT 1").pluck().get();
    const status = previous ? `Continue after completed run #${previous}. Compare with its recorded findings.`
      : "No completed runs yet.";
    this.activation = activation + "\n" + status;
    this.id = dryRun ? null : Number(this.db.prepare(
      "INSERT INTO runs (activation) VALUES (?)"
    ).run(this.activation).lastInsertRowid);
  }

  static hasImported(taskId: string): boolean {
    const file = journalPath(taskId);
    if (!existsSync(file)) return false;
    const db = new Database(file, { readonly: true });
    try {
      return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='imports'").get()
        && !!db.prepare("SELECT 1 FROM imports WHERE key='legacy-v1'").get();
    } finally { db.close(); }
  }

  importEvents(events: ImportedEvent[], seal: boolean): number {
    const mark = this.db.prepare("INSERT OR IGNORE INTO imports (key) VALUES (?)");
    const insert = this.db.prepare("INSERT INTO runs (activation, finish, delivery) VALUES (?, ?, ?)");
    return this.db.transaction(() => {
      let count = 0;
      for (const event of events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
        const at = new Date(event.at).toISOString();
        const key = createHash("sha256").update(JSON.stringify([event.kind, at, event.text])).digest("hex");
        if (!mark.run(key).changes) continue;
        const sent = event.kind === "message";
        const finish: Finish = {
          summary: sent ? "Imported sent notification" : event.text,
          notify: sent, message: sent ? event.text : "",
        };
        insert.run(`Imported ${sent ? "sent notification" : "historical summary"} at ${at}`,
          JSON.stringify(finish), sent ? "dispatched" : "historical");
        count++;
      }
      if (seal) mark.run("legacy-v1");
      return count;
    })();
  }

  close(): void {
    this.db.close();
  }

  record(step: number, calls: unknown[], captured: unknown[] = []): void {
    if (this.id === null || !calls.length) return;
    this.db.prepare("INSERT INTO steps VALUES (?, ?, ?)").run(
      this.id, step, JSON.stringify(redactSensitiveData({ calls, captured })),
    );
  }

  finish(value: Finish, delivery: Delivery): void {
    if (this.id === null) return;
    this.db.prepare("UPDATE runs SET finish = ?, delivery = ? WHERE id = ?")
      .run(JSON.stringify(value), delivery, this.id);
  }

  /** Newest whole turns first for selection, oldest first on the wire. */
  messages(budget: number): ModelMessage[] {
    if (!budget) return [];
    const turns: ModelMessage[][] = [];
    const rows = this.db.prepare<[], Run & { finish: string }>(
      "SELECT * FROM runs WHERE finish IS NOT NULL ORDER BY id DESC"
    );
    for (const row of rows.iterate()) {
      const finish = parseFinish(row.finish);
      const turn: ModelMessage[] = [
        { role: "user", content: row.activation },
        { role: "assistant", content: JSON.stringify({ runId: row.id, finish_task: finish, delivery: row.delivery }) },
      ];
      let size = countTokens(turn);
      if (size > budget && !turns.length) {
        // Keep the latest summary even when a long report exceeds the entire allowance.
        turn[1] = { role: "assistant", content: JSON.stringify({
          runId: row.id, summary: finish.summary.slice(0, 4000), delivery: row.delivery, messageOmitted: true,
        }) };
        size = countTokens(turn);
      }
      if (size > budget) break;
      budget -= size;
      turns.push(turn);
    }
    return turns.reverse().flat();
  }

  /** Keyset pagination, including interrupted runs. Details are read one bounded page at a time. */
  read(before?: number, runId?: number, step?: number, offset = 0) {
    const end = this.id ?? Number.MAX_SAFE_INTEGER;
    if (runId === undefined) {
      const rows = this.db.prepare<[number], Run>(
        "SELECT * FROM runs WHERE id < ? ORDER BY id DESC LIMIT 6"
      ).all(Math.min(before ?? end, end));
      return {
        runs: rows.slice(0, 5).map(row => ({
          runId: row.id, activation: row.activation, delivery: row.delivery ?? "unfinished",
          summary: row.finish && parseFinish(row.finish).summary.slice(0, 4000),
        })),
        nextBefore: rows.length > 5 ? rows[4].id : null,
      };
    }
    if (runId >= end) return { error: "Unknown previous run" };
    const run = this.db.prepare("SELECT id FROM runs WHERE id = ?").get(runId);
    if (!run) return { error: "Unknown previous run" };
    const data = step === undefined
      ? this.db.prepare<[number, number], { page: string | null }>("SELECT substr(finish, ?, 8001) AS page FROM runs WHERE id = ?").get(offset + 1, runId)
      : this.db.prepare<[number, number, number], { page: string }>("SELECT substr(calls, ?, 8001) AS page FROM steps WHERE run = ? AND step = ?")
        .get(offset + 1, runId, step);
    const page = data?.page;
    const steps = this.db.prepare("SELECT step FROM steps WHERE run = ? ORDER BY step").pluck().all(runId);
    // SQLite substr counts Unicode code points, not JS UTF-16 code units.
    const chars = Array.from(page ?? "");
    return {
      runId, steps, page: page ? chars.slice(0, 8000).join("") : null,
      nextOffset: chars.length > 8000 ? offset + 8000 : null,
    };
  }
}
