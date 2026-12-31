import { expect, spyOn, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DefaultPackageManager } from "@earendil-works/pi-coding-agent";
import { SettingsStore } from "../settings/store.ts";
import { listCommandsForDirectory } from "./directory-commands.ts";
import {
	listSkillsForDirectory,
	readSkillForDirectory,
	saveSkillForDirectory,
} from "./directory-skills.ts";

function write(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

function skill(root: string, name: string, disabled = false): string {
	const path = join(root, name, "SKILL.md");
	write(
		path,
		`---\nname: ${name}\ndescription: ${name} description\ndisable-model-invocation: ${disabled}\n---\nInstructions.\n`,
	);
	return path;
}

test("skills preserve configured and package scope, precedence, and never execute extensions or install", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "mica-skills-"));
	// Simulate listing home: cwd contains the global agent directory.
	const agentDir = join(cwd, ".pi", "agent");
	const outside = mkdtempSync(join(tmpdir(), "mica-external-skills-"));
	const install = spyOn(
		DefaultPackageManager.prototype as unknown as { installParsedSource(): Promise<void> },
		"installParsedSource",
	).mockImplementation(async () => {
		throw new Error("Listing must not install");
	});
	try {
		const expected = new Map<string, { path: string; scope: "global" | "project" }>();
		const add = (root: string, name: string, scope: "global" | "project", disabled = false) => {
			expected.set(name, { path: skill(root, name, disabled), scope });
		};
		add(join(agentDir, "skills"), "global-default", "global");
		add(join(cwd, ".pi", "skills"), "project-default", "project", true);
		add(join(agentDir, "pi-claude-marketplace", "resources", "skills"), "global-market", "global");
		add(
			join(cwd, ".pi", "pi-claude-marketplace", "resources", "skills"),
			"project-market",
			"project",
		);
		// Scope follows configuration, not containment in cwd or agentDir.
		add(join(cwd, "global-configured"), "global-configured", "global");
		add(outside, "project-configured", "project");
		const globalPackage = join(agentDir, "npm", "node_modules", "fixture-global");
		const projectPackage = join(cwd, ".pi", "npm", "node_modules", "fixture-project");
		const localPackage = join(outside, "local-package");
		for (const [root, name, scope] of [
			[globalPackage, "global-package", "global"],
			[projectPackage, "project-package", "project"],
			[localPackage, "local-package", "project"],
		] as const) {
			write(
				join(root, "package.json"),
				JSON.stringify({
					name,
					version: "1.0.0",
					pi: { skills: ["skills"], extensions: ["extension.js"] },
				}),
			);
			add(join(root, "skills"), name, scope);
		}
		const marker = join(cwd, "extension-executed");
		const extension = `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "executed"); export default () => {};`;
		for (const path of [
			join(agentDir, "extensions", "bad.js"),
			join(cwd, ".pi", "extensions", "bad.js"),
			...[globalPackage, projectPackage, localPackage].map((root) => join(root, "extension.js")),
		])
			write(path, extension);
		// Native first-wins ordering: project config/defaults, user config/defaults,
		// packages, then our additional marketplaces.
		skill(join(cwd, ".pi", "skills"), "collision");
		skill(join(agentDir, "skills"), "collision");
		skill(join(projectPackage, "skills"), "collision");
		add(join(outside, "configured"), "collision", "project");
		const hidden = skill(join(cwd, ".pi", "skills"), "hidden");
		write(
			join(agentDir, "settings.json"),
			JSON.stringify({
				skills: [join(cwd, "global-configured")],
				packages: ["npm:fixture-global@1.0.0"],
			}),
		);
		write(
			join(cwd, ".pi", "settings.json"),
			JSON.stringify({
				skills: [
					join(outside, "project-configured"),
					join(outside, "configured"),
					`!${dirname(hidden)}`,
				],
				packages: [
					"npm:fixture-project@1.0.0",
					localPackage,
					"npm:fixture-missing@1.0.0",
					"git:github.com/example/fixture-missing",
				],
			}),
		);
		const { skills, directories } = await listSkillsForDirectory(cwd, agentDir);
		expect(directories).toEqual({
			global: join(agentDir, "skills"),
			project: join(cwd, ".pi", "skills"),
		});
		for (const [name, info] of expected) {
			const source = name.endsWith("-default")
				? "local"
				: name.endsWith("-market")
					? "marketplace"
					: name.endsWith("-package")
						? "package"
						: "configured";
			expect(skills.find((entry) => entry.name === name)).toEqual({
				name,
				description: `${name} description`,
				...info,
				source,
				editable: source === "local",
				disableModelInvocation: name === "project-default",
			});
		}
		expect(skills.filter((entry) => entry.name === "collision")).toHaveLength(1);
		expect(skills.some((entry) => entry.name === "hidden")).toBe(false);
		expect(existsSync(marker)).toBe(false);
		expect(install).not.toHaveBeenCalled();
		const commands = await listCommandsForDirectory(cwd, new SettingsStore({ agentDir }), agentDir);
		expect(commands).toEqual(
			skills.map(({ name, description }) => ({
				name: `skill:${name}`,
				description,
				source: "skill",
			})),
		);
		expect(existsSync(marker)).toBe(false);
		expect(install).not.toHaveBeenCalled();
	} finally {
		install.mockRestore();
		rmSync(cwd, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	}
});

test("skill listing validates absolute, existing directory cwd", async () => {
	const root = mkdtempSync(join(tmpdir(), "mica-skills-invalid-"));
	try {
		const file = join(root, "file");
		write(file, "not a directory");
		for (const cwd of ["relative", join(root, "missing"), file]) {
			await expect(listSkillsForDirectory(cwd, root)).rejects.toThrow();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("create and edit both skill scopes while preserving bytes and checking revisions", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "mica-skill-edit-"));
	const agentDir = join(cwd, "agent");
	const content = "\uFEFF---\r\ndescription: Check code\r\nextra: true\r\n---\r\nBody\r\n";
	const create = {
		command: "saveSkillForDirectory",
		scope: "global",
		content,
		target: { type: "create", name: "review" },
	} as const;
	try {
		expect((await listSkillsForDirectory(undefined, agentDir)).directories).toEqual({
			global: join(agentDir, "skills"),
		});
		const { path, inventory } = await saveSkillForDirectory(create, agentDir);
		expect(path).toBe(join(agentDir, "skills", "review", "SKILL.md"));
		expect(inventory?.skills.find((entry) => entry.path === path)?.editable).toBe(true);
		expect(readFileSync(path, "utf8")).toBe(
			content.replace("---\r\n", '---\r\nname: "review"\r\n'),
		);
		chmodSync(path, 0o640);
		const read = { command: "readSkillForDirectory", scope: "global", path } as const;
		const current = await readSkillForDirectory(read, agentDir);
		const edit = {
			...create,
			target: { type: "edit", path, revision: current.revision },
			content: current.content.replace("Body", "Changed"),
		} as const;
		await expect(saveSkillForDirectory(edit, agentDir)).resolves.toMatchObject({ path });
		expect(statSync(path).mode & 0o777).toBe(0o640);
		await expect(saveSkillForDirectory(edit, agentDir)).rejects.toThrow("changed on disk");
		await expect(
			saveSkillForDirectory({ ...create, cwd, scope: "project" }, agentDir),
		).rejects.toThrow("already exists");
		const project = await saveSkillForDirectory(
			{ ...create, cwd, scope: "project", target: { type: "create", name: "project-review" } },
			agentDir,
		);
		expect(project.path).toBe(join(cwd, ".pi", "skills", "project-review", "SKILL.md"));
		write(join(cwd, ".pi", "skills", ".ignore"), "ignored/\n");
		const ignored = await saveSkillForDirectory(
			{ ...create, cwd, scope: "project", target: { type: "create", name: "ignored" } },
			agentDir,
		);
		expect(existsSync(ignored.path)).toBe(true);
		expect(ignored.inventory?.skills.some((entry) => entry.path === ignored.path)).toBe(false);
		expect(
			(await listSkillsForDirectory(undefined, agentDir)).skills.map(({ name }) => name),
		).toEqual(["review"]);
		const legacy = join(cwd, ".agents", "skills", "Legacy_Name", "SKILL.md");
		write(legacy, content.replace("Check code", "x".repeat(1025)));
		const legacyRead = await readSkillForDirectory(
			{ ...read, cwd, scope: "project", path: legacy },
			agentDir,
		);
		await expect(
			saveSkillForDirectory(
				{
					...create,
					cwd,
					scope: "project",
					content: legacyRead.content.replace("Body", "Changed"),
					target: { type: "edit", path: legacy, revision: legacyRead.revision },
				},
				agentDir,
			),
		).resolves.toMatchObject({ path: legacy });
		await expect(
			saveSkillForDirectory(
				{
					...create,
					target: { type: "create", name: "broken" },
					content: "---\ndescription: Check code\n---invalid\n---\n",
				},
				agentDir,
			),
		).rejects.toThrow("delimited");
		await expect(
			readSkillForDirectory({ ...read, cwd, scope: "project" }, agentDir),
		).rejects.toThrow("not editable");
		const existing = join(agentDir, "skills", "existing", "SKILL.md");
		write(existing, "Incomplete skill");
		await expect(
			saveSkillForDirectory({ ...create, target: { type: "create", name: "existing" } }, agentDir),
		).rejects.toThrow("already exists");
		expect(readFileSync(existing, "utf8")).toBe("Incomplete skill");
	} finally {
		rmSync(cwd, { force: true, recursive: true });
	}
});

test("skill editor rejects symlink hops below either base", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "mica-skill-links-"));
	const agentDir = join(cwd, "agent");
	try {
		const outside = join(cwd, "outside");
		const real = skill(join(outside, "skills"), "linked");
		symlinkSync(outside, join(cwd, ".pi"));
		const create = {
			command: "saveSkillForDirectory",
			cwd,
			scope: "project",
			content: "---\ndescription: Check code\n---\n",
			target: { type: "create", name: "review" },
		} as const;
		await expect(saveSkillForDirectory(create, agentDir)).rejects.toThrow("not writable");
		expect(existsSync(join(outside, "skills", "review"))).toBe(false);
		const leaf = join(agentDir, "skills", "linked", "SKILL.md");
		mkdirSync(dirname(leaf), { recursive: true });
		symlinkSync(real, leaf);
		expect(
			(await listSkillsForDirectory(undefined, agentDir)).skills.every(({ editable }) => !editable),
		).toBe(true);
		await expect(
			readSkillForDirectory(
				{ command: "readSkillForDirectory", scope: "global", path: leaf },
				agentDir,
			),
		).rejects.toThrow("not editable");
	} finally {
		rmSync(cwd, { force: true, recursive: true });
	}
});
