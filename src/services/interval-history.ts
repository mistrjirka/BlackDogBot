import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { ModelMessage } from "ai";
import { getBaseDir } from "../utils/paths.js";
import { countTokens } from "../utils/token-tracker.js";
import { redactSensitiveData } from "../utils/log-redaction.js";

export interface Finish {
  summary: string;
  notify: boolean;
  message: string;
}

type Delivery = "silent" | "pending" | "dispatched" | "failed";
interface Run {
  id: number;
  activation: string;
  finish: string | null;
  delivery: Delivery | null;
}

/** One private journal per schedule. Never load tool traces for ordinary activation. */
export class IntervalHistory {
  private readonly db: Database.Database;
  private readonly id: number | null;
  readonly activation: string;

  constructor(taskId: string, activation: string, dryRun: boolean) {
    const dir = path.join(getBaseDir(), "timed-history");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const key = createHash("sha256").update(taskId).digest("hex");
    this.db = new Database(path.join(dir, key + ".sqlite"));
    this.db.exec(`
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
    const rows = this.db.prepare<[], Run>(
      "SELECT * FROM runs WHERE finish IS NOT NULL ORDER BY id DESC"
    );
    for (const row of rows.iterate()) {
      const finish = JSON.parse(row.finish!);
      const turn: ModelMessage[] = [
        { role: "user", content: row.activation },
        { role: "assistant", content: JSON.stringify({ runId: row.id, finish_task: finish, delivery: row.delivery }) },
      ];
      let size = countTokens(turn);
      if (size > budget && !turns.length) {
        // Keep the latest summary even when a long report exceeds the entire allowance.
        turn[1] = { role: "assistant", content: JSON.stringify({
          runId: row.id, summary: finish.summary, delivery: row.delivery, messageOmitted: true,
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
          summary: row.finish && JSON.parse(row.finish).summary,
        })),
        nextBefore: rows.length > 5 ? rows[4].id : null,
      };
    }
    if (runId >= end) return { error: "Unknown previous run" };
    const run = this.db.prepare("SELECT id FROM runs WHERE id = ?").get(runId);
    if (!run) return { error: "Unknown previous run" };
    const data = step === undefined
      ? this.db.prepare("SELECT substr(finish, ?, 8001) AS page FROM runs WHERE id = ?").get(offset + 1, runId)
      : this.db.prepare("SELECT substr(calls, ?, 8001) AS page FROM steps WHERE run = ? AND step = ?")
        .get(offset + 1, runId, step);
    const page = (data as { page: string | null } | undefined)?.page;
    const steps = this.db.prepare("SELECT step FROM steps WHERE run = ? ORDER BY step").pluck().all(runId);
    // SQLite substr counts Unicode code points, not JS UTF-16 code units.
    const chars = Array.from(page ?? "");
    return {
      runId, steps, page: page ? chars.slice(0, 8000).join("") : null,
      nextOffset: chars.length > 8000 ? offset + 8000 : null,
    };
  }
}
