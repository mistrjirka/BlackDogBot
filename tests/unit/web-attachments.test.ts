import { expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { attachmentSender, downloadAttachment } from "../../src/web/attachments.js";

it("delivers a snapshot with the original filename only in the chat that owns it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "web-download-"));
  const rows: { kind: string; text: string; key?: string }[] = [];
  const send = attachmentSender(dir, (kind, text, key) => rows.push({ kind, text, key }));
  const server = createServer((req, res) => {
    const [, chat, id] = req.url!.split("/");
    downloadAttachment(dir, id, chat === "original" ? rows : [], res);
  });
  try {
    const data = Buffer.from([255, 0, 65]);
    const id = await send(data, "čísla (1).bin", "Test");
    expect(rows[0].kind).toBe("file");
    expect(JSON.parse(rows[0].text)).toEqual({ name: "čísla (1).bin", caption: "Test", bytes: 3 });
    data.fill(0);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const response = await fetch(base + "/original/" + id);
    expect(response.headers.get("content-disposition")).toContain("attachment; filename*=UTF-8''%C4%8D%C3%ADsla%20%281%29.bin");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.from([255, 0, 65]));
    expect((await fetch(base + "/other/" + id)).status).toBe(404);
    await rm(join(dir, "attachments", id!));
    expect((await fetch(base + "/original/" + id)).status).toBe(404);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
