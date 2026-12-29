import { tool, type ToolSet } from "ai";
import TurndownService from "turndown";
import { isDeepStrictEqual } from "node:util";
import type { z } from "zod";

import { Client } from "@modelcontextprotocol/sdk/client";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

import type {
  IMcpServerEntry,
  IMcpServerToolsResult,
} from "../shared/types/mcp.types.js";
import { McpRegistryService } from "./mcp-registry.service.js";
import { LoggerService } from "./logger.service.js";
import { jsonSchemaToZod } from "../utils/json-schema-to-zod.js";
import { extractErrorMessage } from "../utils/error.js";

//#region Types

/** Internal state for a connected MCP server */
interface IMcpServerConnection {
  client: Client;
  transport: Transport;
  tools: ToolSet;
  serverId: string;
  /** Used to detect edited server configuration without a daemon restart. */
  configSignature: string;
}

type TModelOutputPart =
  | { type: "text"; text: string }
  | { type: "file"; data: { type: "data"; data: string }; mediaType: string };

//#endregion Types

//#region Constants

/** Delays before each reconnect retry during the initial connection attempt. */
const CONNECT_RETRY_DELAYS_MS: readonly number[] = [1000, 3000];

/**
 * Minimum time between on-demand reconnect attempts for a server that is
 * configured but not connected. Prevents every agent build from stalling on
 * the retry backoff while an MCP server is down.
 */
const RECONNECT_COOLDOWN_MS: number = 30_000;

//#endregion Constants

//#region McpService

/**
 * Manages MCP client connections and exposes MCP tools as AI SDK ToolSet.
 *
 * McpService connects to configured MCP servers, discovers their tools,
 * converts them to AI SDK tool format (with proper inputSchema/execute/toModelOutput),
 * and namespaces them as mcp.<serverId>.<toolName>.
 *
 * Used by MainAgent to merge MCP tools into its tool set.
 */
export class McpService {
  //#region Singleton

  private static _instance: McpService | null = null;

  public static getInstance(): McpService {
    if (!McpService._instance) {
      McpService._instance = new McpService();
    }
    return McpService._instance;
  }

  //#endregion Singleton

  //#region Data Members

  private _logger: LoggerService;
  private _registry: McpRegistryService;
  private _connections: Map<string, IMcpServerConnection>;
  private _combinedTools: ToolSet;
  private _serverResults: Map<string, IMcpServerToolsResult>;
  private _refreshPromise: Promise<void> | null;
  private _ensurePromise: Promise<void> | null;
  private _lastConnectAttemptAt: Map<string, number>;

  //#endregion Data Members

  //#region Constructor

  private constructor() {
    this._logger = LoggerService.getInstance();
    this._registry = McpRegistryService.getInstance();
    this._connections = new Map();
    this._combinedTools = {};
    this._serverResults = new Map();
    this._refreshPromise = null;
    this._ensurePromise = null;
    this._lastConnectAttemptAt = new Map();
  }

  //#endregion Constructor

  //#region Public Methods

  /**
   * Connect to all enabled MCP servers and discover their tools.
   * Only reconnects servers whose config has changed or are new.
   * Existing connections with the same config are reused.
   */
  public async refreshAsync(): Promise<void> {
    if (this._refreshPromise) {
      this._logger.warn("MCP refresh already in progress, waiting for it to complete");
      return this._refreshPromise;
    }

    this._refreshPromise = this._doRefreshAsync();

    try {
      await this._refreshPromise;
    } finally {
      this._refreshPromise = null;
    }
  }

  private async _doRefreshAsync(): Promise<void> {
    const registryServers = this._registry.getAllServers();
    const enabledIds = new Set<string>();

    // Phase 1: Close connections for removed or disabled servers
    for (const [id] of this._connections) {
      const entry = this._registry.getServer(id);

      const configChanged = !!entry && this._connections.get(id)?.configSignature !== JSON.stringify(entry.config);
      if (!entry || !entry.enabled || configChanged) {
        this._logger.info("Closing MCP server connection", {
          serverId: id,
          reason: !entry ? "removed" : !entry.enabled ? "disabled" : "config changed",
        });
        await this._closeConnectionAsync(id);
      }
    }

    // Phase 2: Connect or reconnect enabled servers
    this._serverResults = new Map();

    for (const entry of registryServers) {
      if (!entry.enabled) {
        continue;
      }

      enabledIds.add(entry.id);

      // Check if already connected — reuse if config matches
      const existing = this._connections.get(entry.id);
      if (existing) {
        // Connection already exists, keep it
        const tools = this._collectToolsForServer(entry.id);
        this._serverResults.set(entry.id, {
          serverId: entry.id,
          loadedToolNames: tools,
          warnings: [],
          error: null,
        });
        continue;
      }

      // New or changed server — connect
      const result = await this._connectServerAsync(entry);
      this._serverResults.set(entry.id, result);
    }

    // Phase 3: Rebuild combined tool set from all active connections
    this._rebuildCombinedTools();

    this._logger.info("MCP service refreshed", {
      totalEnabled: enabledIds.size,
      connectedServers: this._connections.size,
      totalTools: Object.keys(this._combinedTools).length,
    });
  }

  /**
   * Get the combined ToolSet from all connected MCP servers.
   * Tool names are namespaced as mcp.<serverId>.<toolName>.
   */
  public getTools(): ToolSet {
    return { ...this._combinedTools };
  }

  /**
   * Reconnect enabled servers that are configured but not currently connected.
   *
   * This is an on-demand recovery path for transient failures (for example an
   * MCP container that was still starting when the process booted). Attempts
   * are throttled per server so an unavailable server does not add the retry
   * backoff to every agent build.
   */
  public async ensureConnectedAsync(): Promise<void> {
    if (await this._registry.reloadIfChangedAsync()) {
      await this.refreshAsync();
      return;
    }
    if (this._refreshPromise) {
      await this._refreshPromise;
      return;
    }

    if (this._ensurePromise) {
      return this._ensurePromise;
    }

    this._ensurePromise = this._doEnsureConnectedAsync();

    try {
      await this._ensurePromise;
    } finally {
      this._ensurePromise = null;
    }
  }

  private async _doEnsureConnectedAsync(): Promise<void> {
    const now: number = Date.now();
    const pending: IMcpServerEntry[] = this._registry.getAllServers().filter(
      (entry: IMcpServerEntry): boolean => {
        if (!entry.enabled || this._connections.has(entry.id)) {
          return false;
        }

        const lastAttemptAt: number = this._lastConnectAttemptAt.get(entry.id) ?? 0;
        return now - lastAttemptAt >= RECONNECT_COOLDOWN_MS;
      },
    );

    if (pending.length === 0) {
      return;
    }

    for (const entry of pending) {
      const result: IMcpServerToolsResult = await this._connectServerAsync(entry);
      this._serverResults.set(entry.id, result);
    }

    this._rebuildCombinedTools();

    this._logger.info("MCP on-demand reconnect finished", {
      attempted: pending.map((entry: IMcpServerEntry): string => entry.id),
      connectedServers: this._connections.size,
      totalTools: Object.keys(this._combinedTools).length,
    });
  }

  /**
   * Get per-server discovery results (tool counts, warnings, errors).
   */
  public getServerResults(): Map<string, IMcpServerToolsResult> {
    const copy = new Map<string, IMcpServerToolsResult>();

    for (const [key, value] of this._serverResults) {
      copy.set(key, {
        serverId: value.serverId,
        loadedToolNames: [...value.loadedToolNames],
        warnings: [...value.warnings],
        error: value.error,
      });
    }

    return copy;
  }

  /**
   * Disconnect all MCP server clients and release resources.
   */
  public async closeAsync(): Promise<void> {
    const ids = Array.from(this._connections.keys());

    for (const id of ids) {
      await this._closeConnectionAsync(id);
    }

    this._combinedTools = {};
    this._serverResults = new Map();
    this._lastConnectAttemptAt.clear();
  }

  //#endregion Public Methods

  //#region Private Methods - Connection

  private async _connectServerAsync(entry: IMcpServerEntry): Promise<IMcpServerToolsResult> {
    this._lastConnectAttemptAt.set(entry.id, Date.now());

    const maxAttempts: number = CONNECT_RETRY_DELAYS_MS.length + 1;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const result: IMcpServerToolsResult = await this._connectServerOnceAsync(entry);

      if (!result.error) {
        return result;
      }

      if (attempt < maxAttempts) {
        const delayMs: number = CONNECT_RETRY_DELAYS_MS[attempt - 1];
        this._logger.warn("Retrying MCP server connection", {
          serverId: entry.id,
          attempt,
          maxAttempts,
          delayMs,
          error: result.error,
        });
        await new Promise<void>((resolve: () => void): void => {
          setTimeout(resolve, delayMs);
        });
        continue;
      }

      return result;
    }

    // Unreachable, but keeps the compiler satisfied.
    return {
      serverId: entry.id,
      loadedToolNames: [],
      warnings: [],
      error: "MCP connection attempts exhausted",
    };
  }

  private async _connectServerOnceAsync(entry: IMcpServerEntry): Promise<IMcpServerToolsResult> {
    const result: IMcpServerToolsResult = {
      serverId: entry.id,
      loadedToolNames: [],
      warnings: [],
      error: null,
    };

    let client: Client | null = null;
    let transport: Transport | null = null;

    try {
      transport = this._createTransport(entry);
      client = new Client({ name: "blackdogbot", version: "0.1.0" });

      await client.connect(transport);

      const { tools: mcpTools } = await client.listTools();
      const tools: ToolSet = {};

      const { kept, warnings } = filterMcpToolsForServer(entry, mcpTools);

      for (const warning of warnings) {
        result.warnings.push(warning);
        this._logger.warn(warning, { serverId: entry.id });
      }

      for (const mcpTool of kept) {
        const namespacedName = `mcp.${entry.id}.${mcpTool.name}`;
        const aiSdkTool = convertMcpToolToAiSdk(client, mcpTool, entry.id);
        tools[namespacedName] = aiSdkTool;
        result.loadedToolNames.push(namespacedName);
      }

      // Only add to connections after full success (connect + listTools + convert)
      this._connections.set(entry.id, {
        client,
        transport,
        tools,
        serverId: entry.id,
        configSignature: JSON.stringify(entry.config),
      });

      this._logger.info("Connected to MCP server", {
        serverId: entry.id,
        transport: entry.transport,
        toolCount: result.loadedToolNames.length,
        skippedCount: result.warnings.length,
      });
    } catch (error) {
      result.error = extractErrorMessage(error);
      this._logger.error("Failed to connect to MCP server", {
        serverId: entry.id,
        error: result.error,
      });

      // Clean up partially created resources on failure
      if (client) {
        try {
          await client.close();
        } catch {
          // Best-effort cleanup
        }
      }
    }

    return result;
  }

  private _createTransport(entry: IMcpServerEntry): Transport {
    if (entry.transport === "stdio") {
      if (!entry.config.command) {
        throw new Error(`MCP server "${entry.id}" is missing its stdio command`);
      }

      const inheritedEnv: Record<string, string> = Object.fromEntries(
        Object.entries(process.env).filter(
          (entry: [string, string | undefined]): entry is [string, string] => entry[1] !== undefined,
        ),
      );

      return new StdioClientTransport({
        command: entry.config.command,
        args: entry.config.args ?? [],
        env: { ...inheritedEnv, ...entry.config.env },
        stderr: "pipe",
      });
    }

    if (!entry.config.url) {
      throw new Error(`MCP server "${entry.id}" is missing its URL`);
    }

    const url = new URL(entry.config.url);
    const headers = entry.config.headers ?? {};

    // SSE transport for servers that only expose an SSE endpoint (e.g.
    // Crawl4AI at /mcp/sse). Configured headers are passed via requestInit:
    // the SDK merges them into both the initial SSE GET (via _commonHeaders)
    // and the follow-up MCP POSTs, so Authorization propagates on both legs.
    if (entry.transport === "sse") {
      return new SSEClientTransport(url, {
        requestInit: { headers },
      });
    }

    // Default HTTP transport using StreamableHTTP
    return new StreamableHTTPClientTransport(url, {
      requestInit: { headers },
    });
  }

  private async _closeConnectionAsync(id: string): Promise<void> {
    const connection = this._connections.get(id);

    if (!connection) {
      return;
    }

    this._connections.delete(id);
    this._lastConnectAttemptAt.delete(id);

    try {
      // Add timeout to prevent hung servers from blocking shutdown
      const closePromise = connection.client.close();
      const timeout = new Promise<void>((resolve) => setTimeout(resolve, 5000));
      await Promise.race([closePromise, timeout]);
    } catch (error) {
      this._logger.warn("Error closing MCP server connection", {
        serverId: id,
        error: extractErrorMessage(error),
      });
    }
  }

  private _collectToolsForServer(serverId: string): string[] {
    const connection = this._connections.get(serverId);

    if (!connection) {
      return [];
    }

    return Object.keys(connection.tools);
  }

  private _rebuildCombinedTools(): void {
    this._combinedTools = {};

    // Stable ordering regardless of reconnect sequence (preserves cached prefix).
    const connections = [...this._connections.entries()].sort(([a], [b]) => a.localeCompare(b, "en"));
    for (const [, connection] of connections) {
      for (const [name, def] of Object.entries(connection.tools).sort(([a], [b]) => a.localeCompare(b, "en"))) {
        this._combinedTools[name] = def;
      }
    }
  }

  //#endregion Private Methods - Connection
}

//#endregion McpService

//#region Tool Filtering

/** Minimal shape of a discovered MCP tool needed for filtering decisions. */
export interface IMcpDiscoveredTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
}

/**
 * Decide which discovered MCP tools to expose for a server entry.
 *
 * Pure function (exported for focused unit tests). Rules, in order:
 * 1. When `allowedTools` is set, only listed server-side tool names are kept
 *    (least privilege — e.g. an allowlist of ["md", "crawl"]).
 * 2. When `strictOutputSchema` is true (the default), tools without
 *    outputSchema are skipped. When explicitly false, they load with an
 *    "unstructured results" warning (e.g. Crawl4AI tools define none).
 *
 * Strict mode is never relaxed globally — only per server via explicit config.
 */
export function filterMcpToolsForServer(
  entry: Pick<IMcpServerEntry, "strictOutputSchema" | "allowedTools">,
  mcpTools: IMcpDiscoveredTool[],
): { kept: IMcpDiscoveredTool[]; warnings: string[] } {
  const kept: IMcpDiscoveredTool[] = [];
  const warnings: string[] = [];

  for (const mcpTool of mcpTools) {
    if (entry.allowedTools && !entry.allowedTools.includes(mcpTool.name)) {
      warnings.push(`Skipped tool "${mcpTool.name}" — not in allowedTools allowlist`);
      continue;
    }

    if (entry.strictOutputSchema && !mcpTool.outputSchema) {
      warnings.push(`Skipped tool "${mcpTool.name}" — missing outputSchema (strict mode)`);
      continue;
    }

    if (!mcpTool.outputSchema) {
      warnings.push(`Tool "${mcpTool.name}" has no outputSchema — results may be unstructured`);
    }

    kept.push(mcpTool);
  }

  return { kept, warnings };
}

//#endregion Tool Filtering

//#region Private Functions

// X serves a public embed for individual posts. Profile and list embeds may
// contain just a widget link, so never use them as a post or a search result.
const X_POST = /^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/([a-z0-9_]{1,15})\/status\/([1-9]\d{0,19})\/?(?:[?#][^\s]*)?$/i;

async function readPublicXPostAsync(input: Record<string, unknown>, signal?: AbortSignal): Promise<string | undefined> {
  const match = typeof input.url === "string" && X_POST.exec(input.url);
  if (!match || input.section || input.paragraphRange || input.readHeadings) return;
  const start = input.startChar ?? 0;
  const limit = input.maxLength ?? Number.MAX_SAFE_INTEGER;
  if (typeof start !== "number" || !Number.isSafeInteger(start) || start < 0 ||
      typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1) return;

  // Send only the public path. Do not forward tracking parameters or cookies.
  const endpoint = new URL("https://publish.x.com/oembed");
  endpoint.searchParams.set("url", "https://x.com/" + match[1] + "/status/" + match[2]);
  endpoint.searchParams.set("omit_script", "1");
  try {
    const timeout = AbortSignal.timeout(5000);
    const response = await fetch(endpoint, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: "error", credentials: "omit",
    });
    if (!response.ok) return;
    const post = await response.json() as { url?: string; html?: string; author_name?: string };
    const canonical = typeof post.url === "string" && X_POST.exec(post.url);
    if (!canonical || canonical[2] !== match[2] || typeof post.author_name !== "string" ||
        typeof post.html !== "string" || post.html.length > 128_000) return;

    // Use the existing HTML parser. Only the paragraph contains post text.
    // The attribution link following it supplies the publication date.
    let text = "";
    let date = "";
    const parser = new TurndownService();
    parser.escape = value => value;
    parser.addRule("post", {
      filter: "p",
      replacement: (content, node) => {
        const quote = node.parentElement;
        const link = quote?.lastElementChild;
        const target = X_POST.exec(link?.getAttribute("href") ?? "");
        if (quote?.nodeName === "BLOCKQUOTE" && target?.[2] === match[2]) {
          date = link?.textContent?.trim() ?? "";
          text = content.trim();
        }
        return "";
      },
    });
    parser.turndown(post.html);
    if (!text || !date) return;
    const page = [
      "Public X post via oEmbed. Text may be truncated. Media and replies were not read. Claims unverified.",
      post.author_name + " (@" + canonical[1] + ") · " + date,
      post.url, "", text,
    ].join("\n");
    return page.slice(start, start + limit);
  } catch {
    // A missing embed does not imply the original URL is unavailable.
    signal?.throwIfAborted();
    return;
  }
}

/**
 * Convert an MCP tool to an AI SDK tool with image output handling.
 * Casts only the dynamic input schema; the tool contract remains typed.
 */
export function convertMcpToolToAiSdk(
  client: Pick<Client, "callTool">,
  mcpTool: { name: string; description?: string; inputSchema: Record<string, unknown>; outputSchema?: Record<string, unknown> },
  serverId: string,
) {
  const description = mcpTool.description ?? `MCP tool: ${mcpTool.name} (server: ${serverId})`;
  const inputSchema = jsonSchemaToZod(mcpTool.inputSchema);
  const outputSchema = mcpTool.outputSchema;

  return tool({
    description,
    // MCP schemas are dynamic; jsonSchemaToZod returns a ZodType whose exact
    // generic cannot be inferred at this boundary.
    inputSchema: inputSchema as unknown as z.ZodTypeAny,
    execute: async (input: unknown, options) => {
      try {
        if (typeof input !== "object" || input === null || Array.isArray(input)) {
          return {
            isError: true,
            content: [{ type: "text", text: "MCP tool input must be an object." }],
          };
        }

        if (serverId === "searxng" && mcpTool.name === "web_url_read") {
          const text = await readPublicXPostAsync(input as Record<string, unknown>, options?.abortSignal);
          if (text !== undefined) return { content: [{ type: "text", text }] };
        }
        const result = await client.callTool({
          name: mcpTool.name,
          arguments: input as Record<string, unknown>,
        });
        return result;
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text", text: formatMcpTransportFailure(extractErrorMessage(error)) }],
        };
      }
    },
    toModelOutput: ({ output }: { output: unknown }) => {
      return convertMcpResultToModelOutput(output, outputSchema);
    },
  });
}

/**
 * Convert MCP callTool result to AI SDK model output format.
 *
 * Handles multimodal content:
 * - text → { type: "text", text }
 * - image → { type: "file", data: { type: "data", data }, mediaType }
 * - audio → { type: "file", data: { type: "data", data }, mediaType }
 */
/** Caller-facing transport failure guidance. Never guess whether a timed-out call created a session. */
export function formatMcpTransportFailure(message: string): string {
  const raw = `MCP tool error: ${message}`;
  if (/(-32001|request timed out|ETIMEDOUT|deadline exceeded)/i.test(message)) {
    return `${raw}\nMCP_TRANSPORT_TIMEOUT: Outcome unknown. Check existing session state before opening another. Do not blindly repeat this call; consider a different source if the service stays unavailable.`;
  }
  if (/(ECONNREFUSED|ECONNRESET|EPIPE|connection closed|transport closed)/i.test(message)) {
    return `${raw}\nMCP_CONNECTION_ERROR: Server connection failed. Repeating the same call will not fix an unavailable server; use an alternative tool or report the limitation.`;
  }
  return raw;
}

export function convertMcpResultToModelOutput(
  output: unknown,
  outputSchema?: Record<string, unknown>,
) {
  if (!output || typeof output !== "object") {
    return {
      type: "content" as const,
      value: [{ type: "text" as const, text: JSON.stringify(output ?? null) }],
    };
  }

  const result = output as Record<string, unknown>;
  const isError = result.isError === true;
  const content = result.content as Array<Record<string, unknown>> | undefined;

  if (!Array.isArray(content)) {
    if (isError) {
      return { type: "content" as const, value: [{ type: "text" as const,
        text: `MCP_TOOL_FAILED (isError=true): ${JSON.stringify(result.structuredContent ?? output)}. The operation did not complete successfully.` }] };
    }
    if (result.structuredContent && outputSchema) {
      return {
        type: "content" as const,
        value: [{ type: "text" as const, text: JSON.stringify(result.structuredContent) }],
      };
    }

    return {
      type: "content" as const,
      value: [{ type: "text" as const, text: JSON.stringify(output) }],
    };
  }

  const modelParts: TModelOutputPart[] = [];

  for (const item of content) {
    if (!item || typeof item !== "object" || !("type" in item)) {
      continue;
    }

    switch (item.type) {
      case "text":
        modelParts.push({ type: "text", text: String(item.text ?? "") });
        break;

      case "image":
        modelParts.push({
          type: "file",
          data: { type: "data", data: String(item.data ?? "") },
          mediaType: String(item.mimeType ?? "image/png"),
        });
        break;

      case "audio":
        modelParts.push({
          type: "file",
          data: { type: "data", data: String(item.data ?? "") },
          mediaType: String(item.mimeType ?? "audio/mpeg"),
        });
        break;

      default:
        modelParts.push({
          type: "text",
          text: JSON.stringify(item),
        });
        break;
    }
  }

  // Preserve the fact that a tool reported failure even when it supplied an
  // ordinary-looking text body or an empty result. Do not present it as success.
  if (isError) {
    modelParts.unshift({ type: "text", text: "MCP_TOOL_FAILED (isError=true): This operation did not complete successfully. Read the error details below; check existing browser/session state before retrying." });
  } else {
    // Navigation can succeed while the requested web content is unavailable.
    // A 403/429/5xx must not be mistaken for successful page retrieval.
    const hasHttpFailure = modelParts.some((part) => part.type === "text" &&
      /navigated to https?:\/\/[^\s]+ \(HTTP (?:4\d\d|5\d\d)\)/i.test(part.text));
    if (hasHttpFailure) modelParts.unshift({ type: "text", text: "PAGE_HTTP_ERROR: Navigation completed, but the site returned an HTTP error. Requested content was NOT verified. Switch to another source or report access restrictions instead of repeatedly navigating this URL." });
  }

  // Many MCP servers include the same JSON both as text and structuredContent.
  // Compare parsed values rather than JSON strings (property order is irrelevant).
  const structuredIsDuplicate = result.structuredContent && typeof result.structuredContent === "object" &&
    modelParts.some((part) => {
      if (part.type !== "text") return false;
      try { if (isDeepStrictEqual(JSON.parse(part.text), result.structuredContent)) return true; }
      catch { /* non-JSON plain text */ }
      // Several browser MCP servers return { result: "same human text" }.
      // This is the same payload, not independent supporting evidence.
      const structured = result.structuredContent as Record<string, unknown>;
      return Object.keys(structured).length === 1 && structured.result === part.text;
    });
  if (result.structuredContent && typeof result.structuredContent === "object" && !structuredIsDuplicate) {
    modelParts.push({
      type: "text",
      text: `\n\nStructured output:\n${JSON.stringify(result.structuredContent, null, 2)}`,
    });
  }

  if (modelParts.length === 0) {
    modelParts.push({ type: "text", text: "No content returned." });
  }

  return { type: "content" as const, value: modelParts };
}

//#endregion Private Functions
