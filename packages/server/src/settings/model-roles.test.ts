import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDefaultModel, readModelRoles } from "./model-roles.ts";
import { SettingsStore } from "./store.ts";

/*
 * Roles are mica's, and the `default` role is base Pi's own default rather
 * than a copy of it, so these tests assert against base Pi's three fields and
 * our `modelRoles` map in the same file.
 */

/** Base Pi's settings files: global, and optionally a project one. */
async function settingsFiles(global: unknown, project?: unknown) {
	const root = await mkdtemp(join(tmpdir(), "mica-roles-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "work");
	await mkdir(agentDir, { recursive: true });
	await mkdir(join(cwd, ".pi"), { recursive: true });
	await writeFile(join(agentDir, "settings.json"), JSON.stringify(global, null, 2));
	if (project !== undefined) {
		await writeFile(join(cwd, ".pi", "settings.json"), JSON.stringify(project, null, 2));
	}
	return {
		settings: new SettingsStore({ agentDir }),
		cwd,
		cleanup: () => rm(root, { recursive: true, force: true }),
	};
}

describe("readDefaultModel", () => {
	test("reads base Pi's own default, with its effort", async () => {
		const { settings, cwd, cleanup } = await settingsFiles({
			defaultProvider: "openai-codex",
			defaultModel: "gpt-5.6-sol",
			defaultThinkingLevel: "high",
		});
		try {
			expect(await readDefaultModel(settings, cwd)).toEqual({
				model: { provider: "openai-codex", id: "gpt-5.6-sol" },
				thinkingLevel: "high",
			});
		} finally {
			await cleanup();
		}
	});

	/*
	 * The name that used to need a guess. omp stored one string, so a model whose
	 * id ends in `:max` was indistinguishable from an effort suffix. Two fields
	 * cannot be ambiguous.
	 */
	test("a model id containing a colon survives intact", async () => {
		const { settings, cwd, cleanup } = await settingsFiles({
			defaultProvider: "openrouter",
			defaultModel: "z-ai/glm-4.7:max",
		});
		try {
			expect(await readDefaultModel(settings, cwd)).toEqual({
				model: { provider: "openrouter", id: "z-ai/glm-4.7:max" },
			});
		} finally {
			await cleanup();
		}
	});

	test("no effort configured means no effort claimed", async () => {
		const { settings, cwd, cleanup } = await settingsFiles({
			defaultProvider: "anthropic",
			defaultModel: "claude-opus-5",
		});
		try {
			expect(await readDefaultModel(settings, cwd)).toEqual({
				model: { provider: "anthropic", id: "claude-opus-5" },
			});
		} finally {
			await cleanup();
		}
	});

	test("an unusable effort is dropped rather than passed on", async () => {
		const { settings, cwd, cleanup } = await settingsFiles({
			defaultProvider: "anthropic",
			defaultModel: "claude-opus-5",
			defaultThinkingLevel: "enthusiastic",
		});
		try {
			expect(await readDefaultModel(settings, cwd)).toEqual({
				model: { provider: "anthropic", id: "claude-opus-5" },
			});
		} finally {
			await cleanup();
		}
	});

	test("the project's default wins", async () => {
		const { settings, cwd, cleanup } = await settingsFiles(
			{ defaultProvider: "openai-codex", defaultModel: "gpt-5.6-sol" },
			{ defaultProvider: "anthropic", defaultModel: "claude-opus-5" },
		);
		try {
			expect(await readDefaultModel(settings, cwd)).toEqual({
				model: { provider: "anthropic", id: "claude-opus-5" },
			});
		} finally {
			await cleanup();
		}
	});

	/*
	 * Half a selection is not a selection. A project naming a provider but no
	 * model has not chosen anything, so the global default still stands.
	 */
	test("a project with only half a default falls back to global", async () => {
		const { settings, cwd, cleanup } = await settingsFiles(
			{ defaultProvider: "openai-codex", defaultModel: "gpt-5.6-sol" },
			{ defaultProvider: "anthropic" },
		);
		try {
			expect(await readDefaultModel(settings, cwd)).toEqual({
				model: { provider: "openai-codex", id: "gpt-5.6-sol" },
			});
		} finally {
			await cleanup();
		}
	});

	test("nothing configured is null, not a guess", async () => {
		const { settings, cwd, cleanup } = await settingsFiles({});
		try {
			expect(await readDefaultModel(settings, cwd)).toBeNull();
		} finally {
			await cleanup();
		}
	});
});

describe("readModelRoles", () => {
	test("lists the default alongside the roles a user set", async () => {
		const { settings, cwd, cleanup } = await settingsFiles({
			defaultProvider: "openai-codex",
			defaultModel: "gpt-5.6-luna",
			defaultThinkingLevel: "medium",
			modelRoles: {
				smol: { provider: "openai-codex", modelId: "gpt-5.4-mini" },
				plan: { provider: "anthropic", modelId: "claude-opus-5", thinkingLevel: "high" },
			},
		});
		try {
			expect(await readModelRoles(settings, cwd)).toEqual([
				{
					role: "default",
					model: "openai-codex/gpt-5.6-luna",
					thinking: "medium",
					scope: "global",
				},
				{
					role: "plan",
					model: "anthropic/claude-opus-5",
					thinking: "high",
					scope: "global",
				},
				{ role: "smol", model: "openai-codex/gpt-5.4-mini", scope: "global" },
			]);
		} finally {
			await cleanup();
		}
	});

	/*
	 * There is one place to change the default, and it is base Pi's own fields.
	 * A `default` written into the map is ignored rather than quietly competing.
	 */
	test("a default inside the map does not override base Pi's own", async () => {
		const { settings, cwd, cleanup } = await settingsFiles({
			defaultProvider: "openai-codex",
			defaultModel: "gpt-5.6-luna",
			modelRoles: { default: { provider: "anthropic", modelId: "claude-opus-5" } },
		});
		try {
			const roles = await readModelRoles(settings, cwd);
			expect(roles).toHaveLength(1);
			expect(roles[0]).toEqual({
				role: "default",
				model: "openai-codex/gpt-5.6-luna",
				scope: "global",
			});
		} finally {
			await cleanup();
		}
	});

	test("a role set in both files takes the project's value", async () => {
		const { settings, cwd, cleanup } = await settingsFiles(
			{ modelRoles: { smol: { provider: "openai-codex", modelId: "gpt-5.4-mini" } } },
			{ modelRoles: { smol: { provider: "anthropic", modelId: "claude-haiku-4-5" } } },
		);
		try {
			expect(await readModelRoles(settings, cwd)).toEqual([
				{ role: "smol", model: "anthropic/claude-haiku-4-5", scope: "project" },
			]);
		} finally {
			await cleanup();
		}
	});

	/*
	 * A role with nothing usable behind it is dropped. Offering it would be a
	 * control that looks like it works, because nothing could resolve it.
	 */
	test("an incomplete role is not offered", async () => {
		const { settings, cwd, cleanup } = await settingsFiles({
			modelRoles: {
				noModel: { provider: "openai-codex" },
				noProvider: { modelId: "gpt-5.4-mini" },
				empty: {},
				notAnObject: "openai-codex/gpt-5.4-mini",
				good: { provider: "openai-codex", modelId: "gpt-5.4-mini" },
			},
		});
		try {
			expect((await readModelRoles(settings, cwd)).map((role) => role.role)).toEqual(["good"]);
		} finally {
			await cleanup();
		}
	});

	test("a file that cannot be read costs its roles, not the answer", async () => {
		const { settings, cwd, cleanup } = await settingsFiles({
			modelRoles: { smol: { provider: "openai-codex", modelId: "gpt-5.4-mini" } },
		});
		try {
			await writeFile(join(cwd, ".pi", "settings.json"), "{ not json");
			expect((await readModelRoles(settings, cwd)).map((role) => role.role)).toEqual(["smol"]);
		} finally {
			await cleanup();
		}
	});
});
