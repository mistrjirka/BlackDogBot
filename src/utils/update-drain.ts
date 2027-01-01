import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import path from "node:path";

let draining = false;

export function isUpdateDraining(): boolean { return draining; }

// A short-lived request is addressed to the old process only. The new
// daemon must accept work immediately even if the updater is still probing it.
export function startUpdateDrain(root: string, busy: () => boolean): () => void {
  const request = path.join(root, "deploy", "update-request.json");
  const ack = path.join(root, "deploy", "update-ready.json");
  let acknowledged: string | undefined;
  function check(): void {
    if (!existsSync(request)) { draining = false; return; }
    try {
      const { pid, nonce, expires } = JSON.parse(readFileSync(request, "utf8"));
      if (pid !== process.pid || typeof nonce !== "string" || !/^[a-f0-9]{32}$/.test(nonce) ||
          !Number.isSafeInteger(expires) || expires <= Date.now() || expires > Date.now() + 120_000) {
        draining = false;
        return;
      }
      // Once acknowledged, an update can stop us at any time. A transient
      // busy signal must not reopen admission under the same request.
      if (draining && acknowledged === nonce) return;
      if (busy()) { draining = false; return; }
      draining = true;
      writeFileSync(ack + ".tmp", JSON.stringify({ nonce, pid }), { mode: 0o600 });
      renameSync(ack + ".tmp", ack);
      acknowledged = nonce;
    } catch { draining = false; } // The supervisor fails closed without an acknowledgement.
  }
  const timer = setInterval(check, 1000);
  timer.unref();
  // Shutdown is terminal. Keep rejecting updates already fetched by Telegram
  // until polling has stopped and this process exits.
  return () => { clearInterval(timer); draining = true; };
}
