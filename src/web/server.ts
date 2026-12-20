import { attachmentSender, downloadAttachment } from "./attachments.js";
import { matches, encode, saveVerifier } from "./passwords.js";
import { streamText, type ModelMessage } from "ai";
import { AiProviderService } from "../services/ai-provider.service.js";
import { createServer, type ServerResponse } from "node:http";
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
import {
  webRun,
  effortScope,
  efforts,
  webStream,
  type Report,
} from "./events.js";
import { McpService } from "../services/mcp.service.js";

const minimumPasswordLength = 5;

export async function startWeb(host: string, port: number, model: string) {
  const dir = join(getBaseDir(), "web");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const password = join(dir, "password");
  if (!existsSync(password))
    writeFileSync(password, randomBytes(18).toString("base64url") + "\n", {
      mode: 0o600,
    });
  const secret = readFileSync(password, "utf8").trim();
  if (secret.length < minimumPasswordLength) throw Error("Set a longer web password");
  const sessions = new Map<string, { account: Account; expires: number }>();

  const guestDir = join(dir, "guest");
  const guestFile = join(guestDir, "password");
  const ownerRoutes = workspace(dir, "owner", model);
  const guestRoutes = workspace(guestDir, "guest", model);
  const guestSecret = existsSync(guestFile)
    ? readFileSync(guestFile, "utf8").trim()
    : "";
  if (
    existsSync(guestFile) &&
    (guestSecret.length < minimumPasswordLength || guestSecret === secret)
  )
    throw Error("Invalid guest password");
  const keys = { owner: secret, guest: guestSecret };
  let checking = 0;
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
      if (p === "/logo.svg" || p === "/favicon.ico") {
        const logo = readFileSync(join(process.cwd(), "src/web/logo.svg"));
        res.writeHead(200, { "Content-Type": "image/svg+xml" });
        res.end(logo);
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
      if (post && p === "/login") {
        if (checking >= 3) return end({}, 429);
        const snapshot = { ...keys };
        checking++;
        let account: Account | null = null;
        try {
          if (await matches(data.password, snapshot.owner)) account = "owner";
          else if (await matches(data.password, snapshot.guest))
            account = "guest";
        } finally {
          checking--;
        }
        if (!account || keys[account] !== snapshot[account])
          return end({}, 401);
        sessions.delete(token);
        for (const [session, expires] of sessions)
          if (expires.expires < Date.now()) sessions.delete(session);
        const key = randomBytes(32).toString("hex");
        sessions.set(key, { account, expires: Date.now() + 30 * 86400000 });
        res.setHeader(
          "Set-Cookie",
          "bdb=" + key + "; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000",
        );
        return end({});
      }
      const session = sessions.get(token);
      if (!session || session.expires < Date.now()) return end({}, 401);
      if (post && p === "/logout") {
        sessions.delete(token);
        res.setHeader(
          "Set-Cookie",
          "bdb=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0",
        );
        return end({});
      }
      const routes = session.account === "owner" ? ownerRoutes : guestRoutes;
      if (
        p === "/events" &&
        url.searchParams.get("account") !== session.account
      )
        return end({}, 401);
      if (
        req.headers["x-chat-account"] &&
        req.headers["x-chat-account"] !== session.account
      )
        return end({}, 401);
      if (post && p === "/password") {
        const { current, next } = data;
        if (
          typeof next !== "string" ||
          next.trim().length < minimumPasswordLength ||
          next.length > 256
        )
          return end({}, 422);
        if (checking >= 3) return end({}, 429);
        checking++;
        try {
          const role = session.account;
          const before = { ...keys };
          if (!(await matches(current, before[role]))) return end({}, 403);
          if (
            next === current ||
            (await matches(next, before[role === "owner" ? "guest" : "owner"]))
          )
            return end({}, 422);
          const verifier = await encode(next);
          if (
            sessions.get(token) !== session ||
            before.owner !== keys.owner ||
            before.guest !== keys.guest
          )
            return end({}, 409);
          saveVerifier(role === "owner" ? password : guestFile, verifier);
          keys[role] = verifier;
          for (const [key, entry] of sessions)
            if (entry.account === role && key !== token) sessions.delete(key);
          return end({ changed: true });
        } finally {
          checking--;
        }
      }
      return routes(
        p,
        url,
        post,
        data,
        end,
        res,
        () => sessions.get(token) === session && session.expires > Date.now(),
      );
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
  return server;
}
type Account = "owner" | "guest";
function workspace(dir: string, account: Account, model: string) {
  const guest = account === "guest";
  const agent = MainAgent.getInstance();
  let controller: AbortController | undefined;
  const levels =
    /^qwen4/i.test(model) &&
    AiProviderService.getInstance().getActiveProvider() === "openai-compatible"
      ? efforts
      : [];
  const listeners = new Set<(event: unknown) => void>();
  function broadcast(event: unknown) {
    for (const send of listeners) send(event);
  }
  let thought = "";
  const preparing = new Map<string, string>();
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
  async function send(
    id: string,
    text: string,
    effort: string,
    clientId?: string,
  ) {
    active = id;
    stopped = false;
    draft = "";
    const report: Report = (kind, text, key) => {
      if (
        kind === "textDelta" ||
        kind === "thoughtDelta" ||
        kind === "preparing" ||
        kind === "argument"
      ) {
        if (kind === "textDelta") draft += text;
        if (kind === "thoughtDelta") thought += text;
        if (kind === "preparing" && key) preparing.set(key, text + " ");
        if (kind === "argument" && key)
          preparing.set(key, (preparing.get(key) ?? "") + text);
        broadcast({ kind, text, key });
        return;
      }
      if (kind === "thinking") thought = "";
      if (kind === "tool" && key) preparing.delete(key);
      if (kind === "draft") {
        draft = text;
        preparing.clear();
        broadcast({ kind, text });
        return;
      }
      if (kind === "image") {
        const name =
          randomUUID() + (text.startsWith("iVBOR") ? ".png" : ".jpg");
        writeFileSync(join(dir, name), Buffer.from(text, "base64"));
        text = "/" + name;
      }
      cachedId = "";
      const row = {
        kind,
        text,
        key,
        clientId: kind === "user" ? clientId : undefined,
        time: Date.now(),
      };
      appendFileSync(file(id), JSON.stringify(row) + "\n");
      broadcast({ row });
    };
    try {
      report("user", text, effort);
      if (guest) {
        controller = new AbortController();
        const messages: ModelMessage[] = history(id).flatMap<ModelMessage>(
          (row) => {
            if (row.kind === "user")
              return [{ role: "user", content: row.text }];
            if (row.kind === "answer")
              return [{ role: "assistant", content: row.text }];
            return [];
          },
        );
        // Do not initialize the privileged agent, registry, tools or owner context.
        const stream = streamText({
          model: AiProviderService.getInstance().getModel(),
          messages,
          system:
            "You are a chat assistant. This account has no tools or access to the host.",
          abortSignal: controller.signal,
        });
        const emit = webStream(report);
        for await (const part of stream.fullStream) {
          if (part.type === "error") throw part.error;
          emit(part);
          if (part.type === "finish-step" && part.usage.inputTokens)
            report(
              "context",
              JSON.stringify({
                used: part.usage.inputTokens + (part.usage.outputTokens ?? 0),
                window: AiProviderService.getInstance().getContextWindow(),
              }),
            );
        }
        if (stopped) report("note", "Stopped");
        else if (draft) report("answer", draft);
        else report("error", "No answer returned.");
        return;
      }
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
        attachmentSender(dir, report),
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
      report(
        "error",
        stopped
          ? "Stopped"
          : guest
            ? "Model request failed. Please retry."
            : String(e),
      );
    } finally {
      controller = undefined;
      broadcast({ done: true });
      listeners.clear();
      thought = "";
      preparing.clear();
      active = "";
      draft = "";
    }
  }
  return (
    p: string,
    url: URL,
    post: boolean,
    data: { text?: unknown; effort?: string; clientId?: string },
    end: (value: unknown, status?: number) => void,
    res: ServerResponse,
    authorized: () => boolean,
  ) => {
    if (/^\/[a-f0-9-]{36}\.(?:jpg|png)$/.test(p)) {
      if (guest) return end({}, 403);
      const image = readFileSync(join(dir, p.slice(1)));
      res.writeHead(200, {
        "Content-Type": p.endsWith(".png") ? "image/png" : "image/jpeg",
      });
      res.end(image);
      return;
    }
    if (p === "/chats")
      return end({ chats: list(), active, model, account, levels });
    const id = url.searchParams.get("id") || "";
    if (!valid.test(id)) return end({}, 400);
    if (p === "/download") {
      if (guest || post) return end({}, 403);
      if (!existsSync(file(id))) return end({}, 404);
      return downloadAttachment(dir, url.searchParams.get("file") || "", history(id), res);
    }
    if (p === "/events") {
      const rows = history(id);
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "X-Accel-Buffering": "no",
      });
      const push = (event: unknown) => {
        if (!authorized() || res.writableLength > 2000000) {
          res.end();
          return;
        }
        res.write("data: " + JSON.stringify(event) + "\n\n");
      };
      push({
        rows: rows.slice(Number(url.searchParams.get("from")) || 0),
        active: id === active,
        draft: id === active ? draft : "",
        thought: id === active ? thought : "",
        pending: id === active ? [...preparing] : [],
      });
      if (id !== active) {
        res.end();
        return;
      }
      const onEvent = (event: unknown) => {
        push(event);
        if ((event as { done?: boolean }).done) res.end();
      };
      const timer = setInterval(() => push({ heartbeat: true }), 12000);
      listeners.add(onEvent);
      res.once("close", () => {
        clearInterval(timer);
        listeners.delete(onEvent);
      });
      return;
    }
    if (p === "/state")
      return end({
        active,
        draft: id === active ? draft : "",
        rows: history(id).slice(Number(url.searchParams.get("from")) || 0),
      });
    const text = typeof data.text === "string" ? data.text.trim() : "";
    const clientId =
      typeof data.clientId === "string" && /^[0-9a-f]{32}$/.test(data.clientId)
        ? data.clientId
        : undefined;
    if (post && p === "/send" && text && !active) {
      const effort = levels.includes(data.effort ?? "")
        ? data.effort!
        : levels.length
          ? "high"
          : "";
      void effortScope.run(effort, () => send(id, text, effort, clientId));
      return end({ id });
    }
    if (post && active === id) {
      if (p === "/stop") {
        stopped = true;
        if (guest) controller?.abort();
        else agent.stopChat(id);
        return end({});
      }
      if (!guest && p === "/steer" && text && agent.steerChat(id, text)) {
        cachedId = "";
        const row = { kind: "user", text, clientId, time: Date.now() };
        appendFileSync(file(id), JSON.stringify(row) + "\n");
        broadcast({ row });
        return end({});
      }
    }
    end({}, 409);
  };
}
