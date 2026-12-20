import { randomUUID } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { createReadStream, existsSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import type { FileSender } from "../shared/types/messaging.types.js";
import type { Report } from "./events.js";

// Keep a snapshot, so later workspace edits cannot change a delivered file.
export function attachmentSender(dir: string, report: Report): FileSender {
  return async (buffer, name, caption) => {
    const id = randomUUID();
    const root = join(dir, "attachments");
    await mkdir(root, { recursive: true, mode: 0o700 });
    const path = join(root, id);
    await writeFile(path, buffer, { flag: "wx", mode: 0o600 });
    try {
      report("file", JSON.stringify({ name, caption, bytes: buffer.length }), id);
    } catch (error) {
      await unlink(path);
      throw error;
    }
    return id;
  };
}

export function downloadAttachment(
  dir: string,
  id: string,
  rows: { kind: string; key?: string; text: string }[],
  res: ServerResponse,
) {
  const row = rows.find(r => r.kind === "file" && r.key === id);
  const path = join(dir, "attachments", id);
  if (!row || !/^[a-f0-9-]{36}$/.test(id) || !existsSync(path)) {
    res.writeHead(404);
    res.end();
    return;
  }
  const { name, bytes } = JSON.parse(row.text);
  const encoded = encodeURIComponent(name).replace(/['()*]/g, c =>
    "%" + c.charCodeAt(0).toString(16).toUpperCase());
  res.writeHead(200, {
    "Content-Type": "application/octet-stream",
    "Content-Disposition": "attachment; filename*=UTF-8''" + encoded,
    "Content-Length": bytes,
  });
  createReadStream(path).on("error", () => res.destroy()).pipe(res);
}
