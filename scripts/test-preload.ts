import { afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Helpers spawned by tests persist through Pi's default session directory, which is the
// user's real `~/.pi/agent/sessions` and so their sidebar, unless this points elsewhere.
const sessionDir = mkdtempSync(join(tmpdir(), "mica-test-sessions-"));
process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;
afterAll(() => rmSync(sessionDir, { recursive: true, force: true }));
