import { createServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  appendFileSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import { getBaseDir } from "../utils/paths.js";
import { MainAgent } from "../agent/main-agent.js";
import { ChannelRegistryService } from "../services/channel-registry.service.js";
import { webRun, type Report } from "./events.js";
import { McpService } from "../services/mcp.service.js";

export async function startWeb(host: string, port: number, model: string) {
  const dir = join(getBaseDir(), "web");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const password = join(dir, "password");
  if (!existsSync(password))
    writeFileSync(password, randomBytes(18).toString("base64url") + "\n", {
      mode: 0o600,
    });
  const secret = readFileSync(password, "utf8").trim();
  if (secret.length < 16) throw Error("Set a longer web password");
  const sessions = new Map<string, number>();

  const agent = MainAgent.getInstance();
  let active = "",
    browserOwner = "",
    draft = "",
    stopped = false;
  const file = (id: string) => join(dir, id + ".jsonl");
  const valid = /^web-[0-9a-f-]{36}$/;
  let cachedId = "";
  let cachedRows: Array<{
    kind: string;
    text: string;
    time: number;
    key?: string;
  }> = [];
  const history = (id: string) => {
    if (cachedId !== id) {
      cachedRows = readFileSync(file(id), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      cachedId = id;
    }
    return cachedRows;
  };
  const list = () =>
    readdirSync(dir)
      .filter((x) => x.endsWith(".jsonl") && valid.test(x.slice(0, -6)))
      .map((x) => {
        const id = x.slice(0, -6),
          rows = history(id);
        return {
          id,
          title: rows[0]?.text.slice(0, 60),
          time: rows.at(-1)?.time ?? 0,
        };
      })
      .sort((a, b) => b.time - a.time);
  async function send(id: string, text: string) {
    active = id;
    stopped = false;
    draft = "";
    const report: Report = (kind, text, key) => {
      if (kind === "draft") {
        draft = text;
        return;
      }
      if (kind === "image") {
        const name =
          randomUUID() + (text.startsWith("iVBOR") ? ".png" : ".jpg");
        writeFileSync(join(dir, name), Buffer.from(text, "base64"));
        text = "/" + name;
      }
      cachedId = "";
      appendFileSync(
        file(id),
        JSON.stringify({ kind, text, key, time: Date.now() }) + "\n",
      );
    };
    try {
      report("user", text);
      if (browserOwner && browserOwner !== id) {
        const tools = McpService.getInstance().getTools();
        const close =
          tools["mcp.stealth.browser_close"] ??
          tools["mcp.playwright.browser_close"];
        await close?.execute?.(
          {},
          { toolCallId: randomUUID(), messages: [], context: undefined },
        );
      }
      browserOwner = id;
      const registry = ChannelRegistryService.getInstance();
      if (!registry.hasChannel("api", id))
        await registry.registerChannelAsync("api", id, {
          permission: "full",
          receiveNotifications: false,
        });
      await agent.initializeForChatAsync(
        id,
        async (msg) => {
          report("message", msg);
          return null;
        },
        async (buf, caption) => {
          report("image", buf.toString("base64"));
          if (caption) report("note", caption);
          return null;
        },
        undefined,
        "api",
      );
      if (stopped) {
        report("note", "Stopped");
        return;
      }
      const result = await webRun.run(report, () =>
        agent.processMessageForChatAsync(id, text),
      );
      if (stopped) report("note", "Stopped");
      else if (result.text) report("answer", result.text);
      else report("note", "Run finished without a final text response.");
    } catch (e) {
      report("error", stopped ? "Stopped" : String(e));
    } finally {
      active = "";
      draft = "";
    }
  }
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    const end = (v: unknown, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(v));
    };
    try {
      if (req.headers.host !== host + ":" + port) return end({}, 403);
      const url = new URL(req.url ?? "/", "http://localhost"),
        p = url.pathname;
      if (p === "/marked.js" || p === "/purify.js") {
        const lib =
          p === "/marked.js"
            ? "marked/lib/marked.esm.js"
            : "dompurify/dist/purify.es.mjs";
        const data = readFileSync(join(process.cwd(), "node_modules", lib));
        res.writeHead(200, { "Content-Type": "text/javascript" });
        res.end(data);
        return;
      }
      if (["/", "/app.js"].includes(p)) {
        const html = p === "/";
        const data = readFileSync(
          join(process.cwd(), "src/web", html ? "index.html" : "app.js"),
        );
        res.writeHead(200, {
          "Content-Type": html ? "text/html; charset=utf-8" : "text/javascript",
        });
        res.end(data);
        return;
      }
      const token =
        req.headers.cookie?.match(/(?:^|; )bdb=([a-f0-9]+)/)?.[1] ?? "";
      const post = req.method === "POST";
      if (
        post &&
        (req.headers.origin !== "http://" + host + ":" + port ||
          req.headers["content-type"] !== "application/json")
      )
        return end({}, 403);
      let body = "";
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 1000000) return end({}, 413);
      }
      const data = JSON.parse(body || "{}");
      if (post && p === "/login" && data.password === secret) {
        for (const [session, expires] of sessions)
          if (expires < Date.now()) sessions.delete(session);
        const key = randomBytes(32).toString("hex");
        sessions.set(key, Date.now() + 30 * 86400000);
        res.setHeader(
          "Set-Cookie",
          "bdb=" + key + "; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000",
        );
        return end({});
      }
      if ((sessions.get(token) ?? 0) < Date.now()) return end({}, 401);
      if (/^\/[a-f0-9-]{36}\.(?:jpg|png)$/.test(p)) {
        const image = readFileSync(join(dir, p.slice(1)));
        res.writeHead(200, {
          "Content-Type": p.endsWith(".png") ? "image/png" : "image/jpeg",
        });
        res.end(image);
        return;
      }
      if (p === "/chats") return end({ chats: list(), active, model });
      const id = url.searchParams.get("id") || "";
      if (!valid.test(id)) return end({}, 400);
      if (p === "/state")
        return end({
          active,
          draft: id === active ? draft : "",
          rows: history(id).slice(Number(url.searchParams.get("from")) || 0),
        });
      const text = typeof data.text === "string" ? data.text.trim() : "";
      if (post && p === "/send" && text && !active) {
        void send(id, text);
        return end({ id });
      }
      if (post && active === id) {
        if (p === "/stop") {
          stopped = true;
          agent.stopChat(id);
          return end({});
        }
        if (p === "/steer" && text && agent.steerChat(id, text)) {
          cachedId = "";
          appendFileSync(
            file(id),
            JSON.stringify({ kind: "user", text, time: Date.now() }) + "\n",
          );
          return end({});
        }
      }
      end({}, 409);
    } catch {
      end({}, 400);
    }
  });
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(port, host, () => {
      server.off("error", fail);
      ok();
    });
  });
}
