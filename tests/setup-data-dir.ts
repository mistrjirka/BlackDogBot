import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

// Install a throwaway home before importing services. Some tests override
// HOME, others use the default paths (including the channel registry).
const home = mkdtempSync(join(tmpdir(), "blackdogbot-vitest-"));
process.env.HOME = home;
delete process.env.BLACKDOGBOT_DATA_DIR;
afterAll(() => rmSync(home, { recursive: true, force: true }));
