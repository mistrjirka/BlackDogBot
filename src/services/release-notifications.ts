import { readFile, rename, writeFile } from "node:fs/promises";
import type { IRegisteredChannel } from "../shared/types/channel.types.js";

const project = "mistrjirka/BlackDogBot";
const interval = 6 * 60 * 60 * 1000;

interface ReleaseAlerts {
  statePath: string;
  channels: () => IRegisteredChannel[];
  knownChats: () => string[];
  send: (chat: string, text: string) => Promise<string | null>;
  warn: (message: string) => void;
}

function stableVersion(tag: unknown): number[] | null {
  if (typeof tag !== "string" || !/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag)) return null;
  const parts = tag.replace(/^v/, "").split(".").map(Number);
  return parts.every(Number.isSafeInteger) ? parts : null;
}

function newer(tag: string, installed: string): boolean {
  const a = stableVersion(tag), b = stableVersion(installed);
  if (!a || !b) return false;
  const i = a.findIndex((v, j) => v !== b[j]);
  return i !== -1 && a[i] > b[i];
}

function recipients(options: ReleaseAlerts): Set<string> {
  const known = new Set(options.knownChats());
  return new Set(options.channels()
    .filter(c => c.platform === "telegram" && c.permission === "full" && c.receiveNotifications &&
      /^[1-9]\d*$/.test(c.channelId) && known.has(c.channelId))
    .map(c => c.channelId));
}

export async function checkReleaseAsync(options: ReleaseAlerts, installed: string, signal: AbortSignal): Promise<void> {
  if (!recipients(options).size) return;
  const response = await fetch("https://api.github.com/repos/" + project + "/releases/latest", {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "BlackDogBot-release-check" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  });
  if (!response.ok) throw new Error("Release check HTTP " + response.status);
  const release = await response.json() as { tag_name?: string; draft?: boolean; prerelease?: boolean };
  const tag = release.tag_name;
  if (release.draft !== false || release.prerelease !== false || typeof tag !== "string" ||
      !tag.startsWith("v") || !newer(tag, installed)) return;

  // Persist accepted deliveries per chat. The Telegram outbox owns transport retries.
  let sent: Record<string, string> = {};
  try {
    sent = JSON.parse(await readFile(options.statePath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  for (const chat of recipients(options)) {
    if (signal.aborted) return;
    if (sent[chat] && !newer(tag, sent[chat])) continue;
    const text = "BlackDogBot " + tag + " is available. Installed version " + installed +
      ".\nhttps://github.com/" + project + "/releases/tag/" + tag;
    try {
      if (!await options.send(chat, text)) continue;
    } catch {
      options.warn("Could not send Telegram release notification. Will retry at the next check.");
      continue;
    }
    sent[chat] = tag;
    const temp = options.statePath + ".tmp";
    await writeFile(temp, JSON.stringify(sent), { mode: 0o600 });
    await rename(temp, options.statePath);
  }
}

// Check outside agent scheduling. GitHub outages must never delay startup.
export function startReleaseNotifications(options: ReleaseAlerts): () => void {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  async function check(): Promise<void> {
    try {
      const pkg = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
      await checkReleaseAsync(options, pkg.version, controller.signal);
    } catch {
      if (!controller.signal.aborted) options.warn("Release check failed. Will retry in six hours.");
    }
    if (!controller.signal.aborted) timer = setTimeout(check, interval).unref();
  }
  void check();
  return () => { controller.abort(); clearTimeout(timer); };
}
