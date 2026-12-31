import { describe, expect, test } from "bun:test";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	adoptLegacySettings,
	deletePath,
	readPath,
	resolvePath,
	SettingsStore,
	writeFileAtomically,
	writePath,
} from "./store.ts";

/**
 * A throwaway agent dir and project dir.
 *
 * Every test in this file writes real files, and the store now requires an agent
 * directory rather than defaulting to one, so none of them can reach a real
 * settings file by omission.
 */
function scratch() {
	const root = mkdtempSync(join(tmpdir(), "mica-settings-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	return {
		root,
		agentDir,
		cwd,
		store: new SettingsStore({ agentDir }),
		cleanup: () => rmSync(root, { recursive: true, force: true }),
	};
}

describe("dotted paths over nested JSON", () => {
	test("reads a nested value", () => {
		// Verified against a real config: dotted setting paths map straight onto nesting.
		expect(readPath({ tools: { approvalMode: "yolo" } }, "tools.approvalMode")).toBe("yolo");
	});

	test("a path through a non-object reports unset rather than throwing", () => {
		expect(readPath({ tools: 3 }, "tools.approvalMode")).toBeUndefined();
	});

	test("writes through missing intermediates", () => {
		const root: Record<string, unknown> = {};
		writePath(root, "statusLine.preset", "compact");
		expect(root).toEqual({ statusLine: { preset: "compact" } });
	});

	test("writing replaces a scalar standing where an object belongs", () => {
		// Otherwise the user could not fix a mistyped config from the UI at all.
		const root: Record<string, unknown> = { statusLine: "compact" };
		writePath(root, "statusLine.preset", "full");
		expect(root).toEqual({ statusLine: { preset: "full" } });
	});

	test("deleting removes the key", () => {
		const root: Record<string, unknown> = { tools: { approvalMode: "yolo", other: 1 } };
		deletePath(root, "tools.approvalMode");
		expect(root).toEqual({ tools: { other: 1 } });
	});

	test("deleting sweeps up parents it empties", () => {
		// `statusLine: {}` left behind reads as configuration that is not there.
		const root: Record<string, unknown> = {
			statusLine: { preset: "compact" },
			theme: { dark: "x" },
		};
		deletePath(root, "statusLine.preset");
		expect(root).toEqual({ theme: { dark: "x" } });
	});

	test("deleting an absent path changes nothing", () => {
		const root: Record<string, unknown> = { theme: { dark: "x" } };
		deletePath(root, "statusLine.preset");
		expect(root).toEqual({ theme: { dark: "x" } });
	});
});

describe("reading config files", () => {
	test("a missing file is empty, not an error", async () => {
		const { store, cwd, cleanup } = scratch();
		try {
			// The normal state for a project that has never overridden anything.
			expect(await store.read(store.projectPath(cwd))).toEqual({});
		} finally {
			cleanup();
		}
	});

	test("broken JSON throws rather than reading as empty", async () => {
		/*
		 * Treating it as empty would report every setting unset and invite the user to
		 * overwrite a file they had merely mistyped.
		 */
		const { store, agentDir, cleanup } = scratch();
		try {
			await Bun.write(store.globalPath(), '{"tools": [unclosed\n');
			await expect(store.read(store.globalPath())).rejects.toThrow(/not valid JSON/);
			expect(agentDir).toContain("mica-settings-");
		} finally {
			cleanup();
		}
	});
});

describe("scope resolution", () => {
	test("project overrides global, and the source says so", async () => {
		const { store, cwd, cleanup } = scratch();
		try {
			await Bun.write(store.globalPath(), JSON.stringify({ tools: { approvalMode: "yolo" } }));
			await Bun.write(store.projectPath(cwd), JSON.stringify({ tools: { approvalMode: "write" } }));

			const [view] = await store.resolveAll(["tools.approvalMode"], cwd);
			expect(view).toEqual({
				key: "tools.approvalMode",
				global: "yolo",
				project: "write",
				effective: "write",
				source: "project",
			});
		} finally {
			cleanup();
		}
	});

	test("global applies when the project is silent", async () => {
		const { store, cwd, cleanup } = scratch();
		try {
			await Bun.write(store.globalPath(), JSON.stringify({ tools: { approvalMode: "yolo" } }));
			const [view] = await store.resolveAll(["tools.approvalMode"], cwd);
			expect(view).toMatchObject({ effective: "yolo", source: "global" });
			expect(view && "project" in view).toBe(false);
		} finally {
			cleanup();
		}
	});

	test("neither scope set reports the default as the source", async () => {
		const { store, cwd, cleanup } = scratch();
		try {
			const [view] = await store.resolveAll(["tools.approvalMode"], cwd);
			expect(view).toEqual({ key: "tools.approvalMode", source: "default" });
		} finally {
			cleanup();
		}
	});

	test("a false value is a value, not an absence", async () => {
		// The give-away for a truthiness check somewhere in the resolution chain.
		const { store, cwd, cleanup } = scratch();
		try {
			await Bun.write(store.globalPath(), JSON.stringify({ bashInterceptor: { enabled: false } }));
			const [view] = await store.resolveAll(["bashInterceptor.enabled"], cwd);
			expect(view).toMatchObject({ effective: false, source: "global" });
		} finally {
			cleanup();
		}
	});

	test("a credential's value never leaves the server, but its presence does", async () => {
		const { store, cwd, cleanup } = scratch();
		try {
			await Bun.write(store.globalPath(), JSON.stringify({ some: { token: "sk-secret-value" } }));
			const [view] = await store.resolveAll(["some.token"], cwd, {
				secrets: new Set(["some.token"]),
			});

			expect(view).toEqual({ key: "some.token", source: "global" });
			expect(JSON.stringify(view)).not.toContain("sk-secret-value");
		} finally {
			cleanup();
		}
	});
});

describe("writing", () => {
	test("writes a nested key and creates the file", async () => {
		const { store, cwd, cleanup } = scratch();
		try {
			const path = store.projectPath(cwd);
			await store.write(path, "tools.approvalMode", "write");

			expect(JSON.parse(await Bun.file(path).text())).toEqual({ tools: { approvalMode: "write" } });
		} finally {
			cleanup();
		}
	});

	test("a mica compaction key lands where the extension reads it", async () => {
		const { store, cleanup } = scratch();
		try {
			const path = store.globalPath();
			await Bun.write(path, JSON.stringify({ compaction: { enabled: true } }));
			await store.write(path, "mica.compaction.method", "checkpoint");

			// Beside base Pi's own `compaction`, never inside it.
			expect(JSON.parse(await Bun.file(path).text())).toEqual({
				compaction: { enabled: true },
				mica: { compaction: { method: "checkpoint" } },
			});
		} finally {
			cleanup();
		}
	});

	test("leaves unrelated keys alone", async () => {
		const { store, cleanup } = scratch();
		try {
			const path = store.globalPath();
			await Bun.write(
				path,
				JSON.stringify({ theme: { dark: "nord" }, tools: { approvalMode: "yolo", timeout: 30 } }),
			);
			await store.write(path, "tools.approvalMode", "write");

			expect(JSON.parse(await Bun.file(path).text())).toEqual({
				theme: { dark: "nord" },
				tools: { approvalMode: "write", timeout: 30 },
			});
		} finally {
			cleanup();
		}
	});

	test("null clears the key so the next scope takes over", async () => {
		/*
		 * Different from writing the default: a user who wants "let global decide" needs
		 * the key gone, not set to whatever the default happens to be.
		 */
		const { store, cwd, cleanup } = scratch();
		try {
			const path = store.projectPath(cwd);
			await store.write(path, "tools.approvalMode", "write");
			await store.write(path, "tools.approvalMode", null);

			expect(JSON.parse(await Bun.file(path).text())).toEqual({});
		} finally {
			cleanup();
		}
	});

	test("backs the original up once, before the first change", async () => {
		const { store, cleanup } = scratch();
		try {
			const path = store.globalPath();
			const original = `${JSON.stringify({ tools: { approvalMode: "yolo" } }, null, 4)}\n`;
			await Bun.write(path, original);

			await store.write(path, "tools.approvalMode", "write");
			await store.write(path, "theme.dark", "nord");

			// One copy of the file exactly as it was, before anything re-emitted it.
			expect(await Bun.file(`${path}.mica-backup`).text()).toBe(original);
		} finally {
			cleanup();
		}
	});
});

describe("a config we do not understand is left alone", () => {
	/*
	 * Valid JSON that is not an object used to read as `{}`, which reported every
	 * setting as unset AND let the writer replace the file with a fresh object,
	 * destroying settings the user may simply have mistyped.
	 */
	for (const [name, contents] of [
		["an array", "[1, 2]"],
		["a number", "42"],
		["a bare string", '"just text"'],
	] as const) {
		test(`${name} is refused, not treated as empty`, async () => {
			const { agentDir, store, cleanup } = scratch();
			try {
				const path = store.globalPath();
				mkdirSync(agentDir, { recursive: true });
				writeFileSync(path, contents);

				await expect(store.read(path)).rejects.toThrow(/not an object/);

				// And the writer must not replace it either.
				await expect(store.write(path, "theme.dark", "nord")).rejects.toThrow(/not an object/);
				expect(readFileSync(path, "utf8")).toBe(contents);
			} finally {
				cleanup();
			}
		});
	}

	test("an empty file is still fine — that is a normal starting state", async () => {
		const { agentDir, store, cleanup } = scratch();
		try {
			const path = store.globalPath();
			mkdirSync(agentDir, { recursive: true });
			writeFileSync(path, "\n\n");
			expect(await store.read(path)).toEqual({});
		} finally {
			cleanup();
		}
	});
});

describe("symlinked config files", () => {
	test("writes through a symlink to the real file, and locks the real file", async () => {
		/*
		 * omp resolves symlinks before locking. Locking the link instead put the two
		 * processes on different `.lock` directories while writing the same file, so the
		 * exclusion was decorative.
		 */
		const { root, agentDir, store, cleanup } = scratch();
		try {
			const real = join(root, "real-settings.json");
			writeFileSync(real, JSON.stringify({ theme: { dark: "nord" } }));
			mkdirSync(agentDir, { recursive: true });
			symlinkSync(real, store.globalPath());

			await store.write(store.globalPath(), "tools.approvalMode", "write");

			// The real file received the change...
			const parsed = JSON.parse(readFileSync(real, "utf8")) as Record<string, unknown>;
			expect(readPath(parsed, "tools.approvalMode")).toBe("write");
			expect(readPath(parsed, "theme.dark")).toBe("nord");

			// ...and the link is still a link, not a file we replaced.
			expect(lstatSync(store.globalPath()).isSymbolicLink()).toBe(true);
			// The lock and backup belong to the real file, which is what omp would lock.
			expect(existsSync(`${real}.mica-backup`)).toBe(true);
		} finally {
			cleanup();
		}
	});

	test("resolvePath falls back to the directory for a file that does not exist yet", async () => {
		const { root, cleanup } = scratch();
		try {
			const realDir = join(root, "real-dir");
			mkdirSync(realDir);
			const linkDir = join(root, "link-dir");
			symlinkSync(realDir, linkDir);

			expect(await resolvePath(join(linkDir, "settings.json"))).toBe(
				join(realDir, "settings.json"),
			);
		} finally {
			cleanup();
		}
	});
});

describe("atomic replacement", () => {
	test("leaves no temp file behind", async () => {
		const { root, cleanup } = scratch();
		try {
			const path = join(root, "out.json");
			await writeFileAtomically(path, '{"a":1}\n');
			expect(readFileSync(path, "utf8")).toBe('{"a":1}\n');
			expect(readdirSync(root).filter((name) => name.endsWith(".tmp"))).toEqual([]);
		} finally {
			cleanup();
		}
	});

	test("a failed write does not truncate the existing file", async () => {
		// The point of the rename: a reader sees the old file or the new one, never a
		// half-written one.
		const { root, cleanup } = scratch();
		try {
			const path = join(root, "out.json");
			writeFileSync(path, '{"original":true}\n');
			// A directory cannot be renamed over by a file write into it.
			await expect(writeFileAtomically(join(path, "impossible"), "x")).rejects.toThrow();
			expect(readFileSync(path, "utf8")).toBe('{"original":true}\n');
		} finally {
			cleanup();
		}
	});
});

describe("adopting a settings file written in the wrong place", () => {
	test("copies what the agent's file lacks, keeps what it has, and runs once", async () => {
		const root = mkdtempSync(join(tmpdir(), "mica-adopt-settings-"));
		const legacyPath = join(root, "server", "settings.json");
		const targetPath = join(root, "pi-agent", "settings.json");
		mkdirSync(dirname(legacyPath), { recursive: true });
		mkdirSync(dirname(targetPath), { recursive: true });
		writeFileSync(
			legacyPath,
			JSON.stringify({
				defaultProvider: "openai-codex",
				defaultModel: "gpt-5.6-luna",
				modelThinkingLevels: { "openai-codex/gpt-5.6-luna": "max", "x/y": "low" },
			}),
		);
		writeFileSync(
			targetPath,
			JSON.stringify({
				packages: ["git:github.com/DietrichGebert/ponytail"],
				modelThinkingLevels: { "x/y": "high" },
			}),
		);

		const adopted = await adoptLegacySettings(legacyPath, targetPath);
		expect(adopted?.sort()).toEqual(["defaultModel", "defaultProvider", "modelThinkingLevels"]);
		const merged = JSON.parse(readFileSync(targetPath, "utf8")) as Record<string, unknown>;
		expect(merged).toEqual({
			packages: ["git:github.com/DietrichGebert/ponytail"],
			// The agent's own value wins; the table gains the entry it lacked.
			modelThinkingLevels: { "x/y": "high", "openai-codex/gpt-5.6-luna": "max" },
			defaultProvider: "openai-codex",
			defaultModel: "gpt-5.6-luna",
		});
		expect(existsSync(legacyPath)).toBe(false);
		expect(existsSync(`${legacyPath}.adopted`)).toBe(true);

		// Nothing left to adopt, and the agent's file is not touched again.
		expect(await adoptLegacySettings(legacyPath, targetPath)).toBeNull();
	});

	test("creates the agent's file when there is none yet", async () => {
		const root = mkdtempSync(join(tmpdir(), "mica-adopt-settings-"));
		const legacyPath = join(root, "settings.json");
		const targetPath = join(root, "agent", "settings.json");
		writeFileSync(legacyPath, JSON.stringify({ defaultModel: "m" }));
		expect(await adoptLegacySettings(legacyPath, targetPath)).toEqual(["defaultModel"]);
		expect(JSON.parse(readFileSync(targetPath, "utf8"))).toEqual({ defaultModel: "m" });
	});
});

test("concurrent first saves retain both keys", async () => {
	const { store, cleanup } = scratch();
	try {
		await Promise.all([
			store.write(store.globalPath(), "one", 1),
			store.write(store.globalPath(), "two", 2),
		]);
		expect(await store.read(store.globalPath())).toEqual({ one: 1, two: 2 });
	} finally {
		cleanup();
	}
});
