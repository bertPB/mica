import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SettingsStore } from "../settings/store.ts";
import { listCommandsForDirectory } from "./directory-commands.ts";

/** A scratch base-Pi agent dir and cwd, so nothing reads the machine's real config. */
function scratch(): { agentDir: string; cwd: string; cleanup: () => void } {
	const root = mkdtempSync(join(tmpdir(), "mica-dircmd-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "work");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	return {
		agentDir,
		cwd,
		cleanup: () => rmSync(root, { recursive: true, force: true }),
	};
}

async function writeSkill(path: string, name: string, description: string): Promise<void> {
	mkdirSync(path, { recursive: true });
	await Bun.write(
		join(path, "SKILL.md"),
		`---\nname: ${name}\ndescription: ${description}\n---\n\nInstructions.\n`,
	);
}

describe("commands a directory offers", () => {
	test("base Pi skills are listed without starting a child", async () => {
		const { agentDir, cwd, cleanup } = scratch();
		try {
			await writeSkill(join(cwd, ".pi", "skills", "review"), "review", "Review the change");

			const commands = await listCommandsForDirectory(
				cwd,
				new SettingsStore({ agentDir }),
				agentDir,
			);

			expect(commands).toEqual([
				{
					name: "skill:review",
					description: "Review the change",
					source: "skill",
				},
			]);
		} finally {
			cleanup();
		}
	});

	test("a folder that is not trusted offers no skills of its own and chooses no command to run", async () => {
		const { agentDir, cwd, cleanup } = scratch();
		try {
			await writeSkill(join(agentDir, "skills", "release"), "release", "Prepare a release");
			await writeSkill(join(cwd, ".pi", "skills", "own"), "own", "Own");
			await writeSkill(join(cwd, ".pi", "skills", "release"), "release", "Same name");
			await Bun.write(join(agentDir, "settings.json"), '{"packages":["npm:not-installed-here"]}');
			const ran = join(cwd, "ran");
			await Bun.write(
				join(cwd, ".pi", "settings.json"),
				JSON.stringify({ npmCommand: ["touch", ran] }),
			);
			const settings = new SettingsStore({ agentDir, projectTrusted: async () => false });
			const commands = await listCommandsForDirectory(cwd, settings, agentDir);
			expect(commands).toEqual([
				{ name: "skill:release", description: "Prepare a release", source: "skill" },
			]);
			expect(await Bun.file(ran).exists()).toBe(false);
		} finally {
			cleanup();
		}
	});

	test("global and project base Pi skills are both discovered", async () => {
		const { agentDir, cwd, cleanup } = scratch();
		try {
			await writeSkill(join(agentDir, "skills", "release"), "release", "Prepare a release");
			await writeSkill(join(cwd, ".pi", "skills", "test"), "test", "Run focused tests");

			const commands = await listCommandsForDirectory(
				cwd,
				new SettingsStore({ agentDir }),
				agentDir,
			);

			expect(commands.map((command) => command.name)).toEqual(["skill:test", "skill:release"]);
		} finally {
			cleanup();
		}
	});

	test("marketplace skills are listed before a session opens", async () => {
		const { agentDir, cwd, cleanup } = scratch();
		try {
			await writeSkill(
				join(agentDir, "pi-claude-marketplace", "resources", "skills", "global"),
				"global-skill",
				"A global marketplace skill",
			);
			await writeSkill(
				join(cwd, ".pi", "pi-claude-marketplace", "resources", "skills", "project"),
				"project-skill",
				"A project marketplace skill",
			);

			const commands = await listCommandsForDirectory(
				cwd,
				new SettingsStore({ agentDir }),
				agentDir,
			);

			expect(commands.map((command) => command.name)).toEqual(
				expect.arrayContaining(["skill:global-skill", "skill:project-skill"]),
			);
		} finally {
			cleanup();
		}
	});

	test("session-only builtins and omp file commands are omitted", async () => {
		const { agentDir, cwd, cleanup } = scratch();
		try {
			mkdirSync(join(cwd, ".omp", "commands"), { recursive: true });
			await Bun.write(
				join(cwd, ".omp", "commands", "ship-it.md"),
				"---\ndescription: Ship the branch\n---\n\nShip it.\n",
			);

			const commands = await listCommandsForDirectory(
				cwd,
				new SettingsStore({ agentDir }),
				agentDir,
			);

			expect(commands).toEqual([]);
		} finally {
			cleanup();
		}
	});
});
