import { it, expect } from "vitest";
import { encode, matches, saveVerifier } from "../../src/web/passwords.js";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

it("keeps bootstrap logins compatible and saves only a private verifier", async () => {
  const root = mkdtempSync(join(tmpdir(), "bot-password-"));
  try {
    const path = join(root, "password"),
      old = "bootstrap-test-key",
      next = "my test passphrase";
    writeFileSync(path, old);
    expect(await matches(old, old)).toBe(true);
    expect(await matches("", "")).toBe(false);
    saveVerifier(path, await encode(next));
    const saved = readFileSync(path, "utf8").trim();
    expect(saved).not.toContain(next);
    expect(await matches(next, saved)).toBe(true);
    expect(await matches(old, saved)).toBe(false);
    expect(await matches(saved, saved)).toBe(false);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  } finally {
    rmSync(root, { recursive: true });
  }
}, 15000);
