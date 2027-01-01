import { describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { startUpdateDrain, isUpdateDraining } from "../../src/utils/update-drain.js";

describe("Guarded update admission", () => {
  it("only acknowledges the targeted idle process and resumes if the updater disappears", () => {
    const root = mkdtempSync(path.join(tmpdir(), "bot-drain-"));
    const dir = path.join(root, "deploy");
    mkdirSync(dir);
    const ready = path.join(dir, "update-ready.json");
    vi.useFakeTimers();
    let busy = true;
    const stop = startUpdateDrain(root, () => busy);
    try {
      const nonce = "e".repeat(32);
      const request = (pid: number) => writeFileSync(path.join(dir, "update-request.json"),
        JSON.stringify({nonce, pid, expires: Date.now() + 5000}));
      request(process.pid);
      vi.advanceTimersByTime(1000);
      expect(existsSync(ready)).toBe(false);
      busy = false;
      request(process.pid + 1);
      vi.advanceTimersByTime(1000);
      expect(isUpdateDraining()).toBe(false);
      request(process.pid);
      vi.advanceTimersByTime(1000);
      expect(isUpdateDraining()).toBe(true);
      expect(JSON.parse(readFileSync(ready, "utf8"))).toEqual({nonce, pid: process.pid});
      busy = true;
      vi.advanceTimersByTime(1000);
      expect(isUpdateDraining()).toBe(true);
      vi.advanceTimersByTime(6000);
      expect(isUpdateDraining()).toBe(false);
    } finally {
      stop();
      vi.useRealTimers();
      rmSync(root, {recursive:true, force:true});
    }
  });

  it("keeps admission closed for late Telegram updates during teardown", () => {
    const root = mkdtempSync(path.join(tmpdir(), "bot-shutdown-"));
    vi.useFakeTimers();
    const closeAdmission = startUpdateDrain(root, () => false);
    try {
      vi.advanceTimersByTime(1000);
      expect(isUpdateDraining()).toBe(false);
      closeAdmission();
      vi.advanceTimersByTime(348);
      expect(isUpdateDraining()).toBe(true);
      vi.advanceTimersByTime(5000);
      expect(isUpdateDraining()).toBe(true);
    } finally {
      closeAdmission();
      vi.useRealTimers();
      rmSync(root, {recursive:true, force:true});
    }
  });
});
