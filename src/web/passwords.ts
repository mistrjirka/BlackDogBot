import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { renameSync, writeFileSync, rmSync } from "node:fs";

const prefix = "scrypt-v1:";
function derive(password: string, salt: string) {
  return new Promise<Buffer>((resolve, reject) =>
    scrypt(
      password,
      salt,
      32,
      { N: 65536, r: 8, p: 2, maxmem: 96 * 1024 * 1024 },
      (e, key) => (e ? reject(e) : resolve(key)),
    ),
  );
}
export async function matches(input: unknown, stored: string) {
  if (!stored || typeof input !== "string" || input.length > 1024) return false;
  if (!stored.startsWith(prefix)) return stored === input;
  const [, salt, digest] = stored.split(":");
  if (!salt || !digest) return false;
  const hash = await derive(input, salt),
    expected = Buffer.from(digest, "hex");
  return hash.length === expected.length && timingSafeEqual(hash, expected);
}
export async function encode(password: string) {
  const salt = randomBytes(16).toString("hex");
  return prefix + salt + ":" + (await derive(password, salt)).toString("hex");
}
export function saveVerifier(path: string, value: string) {
  const temp = path + "." + randomBytes(12).toString("hex");
  writeFileSync(temp, value + "\n", { flag: "wx", mode: 0o600 });
  try {
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}
