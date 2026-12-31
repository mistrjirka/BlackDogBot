import { spawn } from "node:child_process";
import { z } from "zod";

// Let OpenSSH resolve aliases, ports, identity files, jump hosts and the agent.
// A destination is one operand, never a URL, a password, or additional flags.
export const sshHost = z.string().max(320)
  .regex(/^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*|\[[a-fA-F0-9:]+\])$/)
  .describe("SSH alias or [user@]host. Use ~/.ssh/config for ports and keys.");
export const sshSettings = {
  auth: z.enum(["passwordless", "askpass"]).default("passwordless").describe("Default passwordless. Only select askpass when the user explicitly requests password authentication."),
  timeoutSeconds: z.number().int().min(1).max(3600).default(90),
};
export const destination = {
  host: sshHost,
  container: z.string().max(255).regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/).optional().describe("Optional remote Docker container name"),
  ...sshSettings,
};
export const absolutePath = z.string().max(4096).regex(/^\/[^\0\r\n]+$/).describe("Absolute path");
type Settings = { auth: "passwordless" | "askpass"; timeoutSeconds: number };
type Destination = Settings & { host: string; container?: string };
const limit = 64 * 1024;

export function remoteScript(target: Destination, interpreter: "sh" | "bash" | "python3", script: string, signal?: AbortSignal) {
  // Only fixed or schema-constrained tokens go into the remote shell command.
  const command = target.container ? ["docker", "exec", "-i", target.container] : [];
  command.push(interpreter, interpreter === "python3" ? "-" : "-se");
  return runOpenSSH("ssh", ["-T", "--", target.host.replace(/\[([a-fA-F0-9:]+)\]$/, "$1"), ...command], script, target, signal);
}

export async function runOpenSSH(program: "ssh" | "scp", args: string[], input: string, settings: Settings, signal?: AbortSignal) {
  // A missing prompt helper must never block normal key or agent authentication.
  const askpass = settings.auth === "askpass" && Boolean(process.env.SSH_ASKPASS);
  const options = [
    "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=12",
    "-o", "NumberOfPasswordPrompts=1", "-o", askpass ? "BatchMode=no" : "BatchMode=yes",
  ];
  const env = { ...process.env, SSH_ASKPASS_REQUIRE: askpass ? "force" : "never" };
  if (signal?.aborted) return { ok: false, error: "Cancelled before starting SSH." };

  const child = spawn(program, [...options, ...args], { env, detached: true, stdio: "pipe" });
  let stdout = "", stderr = "", truncated = false;
  let stopped: "cancelled" | "timed out" | undefined;
  const stop = (reason: typeof stopped) => {
    if (stopped || !child.pid) return;
    stopped = reason;
    // Include local scp children, proxy commands and password prompts.
    try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
  };
  const cancel = () => stop("cancelled");
  const timer = setTimeout(() => stop("timed out"), settings.timeoutSeconds * 1000);
  signal?.addEventListener("abort", cancel, { once: true });
  function collect(current: string, chunk: string): string {
    if (current.length + chunk.length > limit) truncated = true;
    return current + chunk.slice(0, limit - current.length);
  }
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout = collect(stdout, chunk); });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = collect(stderr, chunk); });
  let failure: string | undefined;
  child.on("error", err => { failure = err.message; });
  child.stdin.on("error", err => { failure = err.message; });
  try {
    const done = new Promise<number | null>(resolve => child.once("close", code => resolve(code)));
    child.stdin.end(input);
    const exitCode = await done;
    let error = stopped ? "SSH " + stopped + ". Remote changes may have occurred. Check before retrying." : failure;
    if (!error && settings.auth === "askpass" && !askpass && exitCode !== 0 && /permission denied \(|authentication failed/i.test(stderr)) {
      error = "Passwordless access failed. Set SSH_ASKPASS on the BDB service to a trusted prompt helper. Never send a password in chat.";
    }
    return { ok: !error && exitCode === 0, exitCode, stdout, stderr, truncated, error };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}
