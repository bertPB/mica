import { describe, expect, test } from "bun:test";
import { ompAgentDir, ompBlobsDir } from "./omp-dirs.ts";

/*
 * These paths are still read, because conversations from before the move keep
 * their images in omp's blob directory and their transcripts under its sessions
 * root. Verified against omp's own `getAgentDir` and `getBlobsDir` at the time
 * they were replaced: both agreed for the default and the override.
 */

describe("where omp keeps its state", () => {
	test("PI_CODING_AGENT_DIR wins when set", () => {
		expect(ompAgentDir({ PI_CODING_AGENT_DIR: "/custom/agent" })).toBe("/custom/agent");
	});

	test("falls back to ~/.omp/agent", () => {
		expect(ompAgentDir({})).toMatch(/\.omp\/agent$/);
	});

	test("an empty override is ignored rather than resolving to nothing", () => {
		expect(ompAgentDir({ PI_CODING_AGENT_DIR: "" })).toMatch(/\.omp\/agent$/);
	});

	test("after the container's state was renamed, the old directory is found under the new name", () => {
		const has = (path: string) => path.endsWith("/.mica/agent");
		expect(ompAgentDir({}, has)).toMatch(/\.mica\/agent$/);
		// While the old name still resolves, it is preferred: it is the same bytes.
		expect(ompAgentDir({}, () => true)).toMatch(/\.omp\/agent$/);
		expect(ompAgentDir({}, () => false)).toMatch(/\.omp\/agent$/);
	});

	test("blobs sit inside whichever agent directory applies", () => {
		expect(ompBlobsDir({ PI_CODING_AGENT_DIR: "/custom/agent" })).toBe("/custom/agent/blobs");
		expect(ompBlobsDir({})).toMatch(/\.omp\/agent\/blobs$/);
	});
});
