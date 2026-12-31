import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { chmod, link, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	DefaultPackageManager,
	DefaultResourceLoader,
	parseFrontmatter,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	type ClientCommand,
	MicaError,
	type SkillFile,
	type SkillInfo,
	type SkillListResult,
	type SkillSaveResult,
} from "@mica/protocol";
import lockfile from "proper-lockfile";
import { requireDirectory } from "../sessions/git-exec.ts";

async function writeSkillFile(path: string, content: string, mode?: number): Promise<void> {
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
		if (mode === undefined) {
			// A hard link publishes the complete file without replacing an existing target.
			await link(temporary, path);
		} else {
			await chmod(temporary, mode);
			await rename(temporary, path);
		}
	} finally {
		await rm(temporary, { force: true }).catch(() => undefined);
	}
}

type Scope = SkillInfo["scope"];

function invalid(message: string): never {
	throw new MicaError("invalid_request", message);
}

function checkedPath(base: string, root: string, path: string, create = false): string | undefined {
	const withinRoot = relative(root, path);
	if (
		!withinRoot ||
		withinRoot === ".." ||
		withinRoot.startsWith(`..${sep}`) ||
		isAbsolute(withinRoot)
	) {
		return undefined;
	}
	if (!existsSync(base)) return undefined;
	let current = realpathSync.native(base);
	const parts = relative(base, path).split(sep);
	for (const [index, part] of parts.entries()) {
		current = join(current, part);
		const info = lstatSync(current, { throwIfNoEntry: false });
		if (
			index === parts.length - 1
				? create
					? !!info
					: !info?.isFile()
				: (info && !info.isDirectory()) || (!info && !create)
		) {
			return undefined;
		}
	}
	return current;
}

function editablePath(cwd: string | undefined, agentDir: string, scope: Scope, path: string) {
	if (scope === "global") return checkedPath(agentDir, join(agentDir, "skills"), path);
	if (!cwd) return undefined;
	return (
		checkedPath(cwd, join(cwd, ".pi", "skills"), path) ??
		checkedPath(cwd, join(cwd, ".agents", "skills"), path)
	);
}

/** Discover installed resources without installing packages or executing extensions. */
export async function listSkillsForDirectory(
	cwd: string | undefined,
	agentDir: string,
): Promise<SkillListResult> {
	cwd = cwd === undefined ? undefined : await requireDirectory(cwd);
	agentDir = resolve(agentDir);
	const directories = {
		global: join(agentDir, "skills"),
		...(cwd && { project: join(cwd, ".pi", "skills") }),
	};
	const settingsManager = cwd
		? SettingsManager.create(cwd, agentDir)
		: SettingsManager.create(agentDir, agentDir, { projectTrusted: false });
	// The list shows what the folder has, trusted or not, so the folder must not choose what runs.
	settingsManager.applyOverrides({
		npmCommand: settingsManager.getGlobalSettings().npmCommand ?? ["npm"],
	});
	const packages = new DefaultPackageManager({ cwd: cwd ?? agentDir, agentDir, settingsManager });
	const resolved = await packages.resolve(async () => "skip");
	const skillPaths = resolved.skills
		.filter((resource) => resource.enabled)
		.map(({ path, metadata }) => ({
			// Match DefaultResourceLoader's handling of auto-discovered and package skill roots.
			path:
				(metadata.source === "auto" || metadata.origin === "package") &&
				existsSync(join(path, "SKILL.md"))
					? join(path, "SKILL.md")
					: path,
			metadata,
		}));
	const marketplaceDirs: Array<[string, "user" | "project"]> = [[agentDir, "user"]];
	if (cwd) marketplaceDirs.push([join(cwd, ".pi"), "project"]);
	for (const [baseDir, scope] of marketplaceDirs) {
		const path = join(baseDir, "pi-claude-marketplace", "resources", "skills");
		if (existsSync(path)) {
			skillPaths.push({
				path,
				metadata: { source: "marketplace", scope, origin: "top-level", baseDir },
			});
		}
	}
	// reload() normally installs missing packages. Resolve above with skip, and give
	// this loader no package settings. noSkills prevents a second default discovery.
	const loader = new DefaultResourceLoader({
		cwd: cwd ?? agentDir,
		agentDir,
		settingsManager: SettingsManager.inMemory(),
		noSkills: true,
		noExtensions: true,
		noThemes: true,
		noPromptTemplates: true,
		noContextFiles: true,
		systemPrompt: "",
		appendSystemPrompt: [],
		additionalSkillPaths: skillPaths.map(({ path }) => path),
	});
	await loader.reload();
	// Additional paths alone have temporary scope. Restore native package/config
	// metadata and explicit marketplace scope before mapping the wire response.
	loader.extendResources({ skillPaths });
	return {
		directories,
		skills: loader.getSkills().skills.map((skill): SkillInfo => {
			const { origin, source: nativeSource } = skill.sourceInfo;
			const source =
				origin === "package"
					? "package"
					: nativeSource === "marketplace"
						? "marketplace"
						: nativeSource === "auto"
							? "local"
							: "configured";
			const scope = skill.sourceInfo.scope === "project" ? "project" : "global";
			return {
				name: skill.name,
				description: skill.description,
				path: skill.filePath,
				scope,
				source,
				editable: source === "local" && !!editablePath(cwd, agentDir, scope, skill.filePath),
				disableModelInvocation: skill.disableModelInvocation,
			};
		}),
	};
}

async function findEditableSkill(
	cwd: string | undefined,
	agentDir: string,
	scope: Scope,
	path: string,
) {
	const { skills } = await listSkillsForDirectory(cwd, agentDir);
	const skill = skills.find(
		(entry) => entry.scope === scope && entry.path === path && entry.editable,
	);
	if (!skill) invalid("Skill is not editable in this scope");
	return skill;
}

function requireEditablePath(
	cwd: string | undefined,
	agentDir: string,
	scope: Scope,
	path: string,
) {
	return (
		editablePath(cwd, resolve(agentDir), scope, path) ?? invalid("Skill path is no longer editable")
	);
}

async function readSkillFile(path: string): Promise<SkillFile> {
	const bytes = await readFile(path);
	return {
		content: bytes.toString("utf8"),
		revision: createHash("sha256").update(bytes).digest("hex"),
	};
}

export async function readSkillForDirectory(
	{ cwd: directory, scope, path }: Extract<ClientCommand, { command: "readSkillForDirectory" }>,
	agentDir: string,
): Promise<SkillFile> {
	const cwd = directory === undefined ? undefined : await requireDirectory(directory);
	await findEditableSkill(cwd, agentDir, scope, path);
	return readSkillFile(requireEditablePath(cwd, agentDir, scope, path));
}

function validateContent(content: string) {
	const opening = /^\uFEFF?---\r?\n/.exec(content)?.[0];
	const normalized = content.slice((opening?.length ?? 1) - 1).replace(/\r\n?/g, "\n");
	const closing = normalized.indexOf("\n---");
	if (
		!opening ||
		closing === -1 ||
		(normalized.length !== closing + 4 && normalized[closing + 4] !== "\n")
	) {
		invalid("Skill must have YAML frontmatter delimited by lines containing only ---");
	}
	let frontmatter: Record<string, unknown>;
	try {
		({ frontmatter } = parseFrontmatter<Record<string, unknown>>(content));
	} catch {
		invalid("Skill frontmatter is not valid YAML");
	}
	const { description, name } = frontmatter;
	if (typeof description !== "string" || !description.trim()) {
		invalid("Add a description in the skill frontmatter");
	}
	return { opening, name, description };
}

const pendingCreates = new Map<string, Promise<SkillSaveResult>>();

export async function saveSkillForDirectory(
	{ cwd, scope, content, target }: Extract<ClientCommand, { command: "saveSkillForDirectory" }>,
	agentDir: string,
): Promise<SkillSaveResult> {
	cwd = cwd === undefined ? undefined : await requireDirectory(cwd);
	agentDir = resolve(agentDir);
	const saved = async (path: string): Promise<SkillSaveResult> => ({
		path,
		inventory: await listSkillsForDirectory(cwd, agentDir).catch(() => null),
	});
	const { opening, name, description } = validateContent(content);
	if (target.type === "edit") {
		const { path, revision } = target;
		const skill = await findEditableSkill(cwd, agentDir, scope, path);
		const file = requireEditablePath(cwd, agentDir, scope, path);
		const release = await lockfile.lock(file, {
			realpath: false,
			retries: { retries: 10, minTimeout: 25, factor: 1 },
		});
		try {
			if (requireEditablePath(cwd, agentDir, scope, path) !== file) invalid("Skill path changed");
			const current = await readSkillFile(file);
			if (current.revision !== revision)
				invalid("Skill changed on disk. Reopen it before editing again");
			const previous = parseFrontmatter<Record<string, unknown>>(current.content).frontmatter;
			if (description !== previous.description && description.length > 1024) {
				invalid("Skill description must contain at most 1024 characters");
			}
			if (
				typeof previous.name === "string"
					? name !== previous.name
					: name !== undefined && name !== skill.name
			) {
				invalid("Skill name cannot be changed");
			}
			const { mode } = await stat(file);
			if (requireEditablePath(cwd, agentDir, scope, path) !== file) invalid("Skill path changed");
			await writeSkillFile(file, content, mode & 0o777);
		} finally {
			await release();
		}
		return saved(path);
	}

	const slug = target.name;
	if (description.length > 1024) invalid("Skill description must contain at most 1024 characters");
	if (slug.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) invalid("Invalid skill name");
	if (name === undefined) {
		content = `${opening}name: ${JSON.stringify(slug)}${opening.endsWith("\r\n") ? "\r\n" : "\n"}${content.slice(opening.length)}`;
		validateContent(content);
	} else if (name !== slug) {
		invalid("Skill frontmatter name must match the new skill name");
	}
	const previous = pendingCreates.get(slug);
	const operation = (async () => {
		await previous?.catch(() => undefined);
		const base = scope === "global" ? agentDir : (cwd ?? invalid("Project skills require cwd"));
		const { skills } = await listSkillsForDirectory(cwd, agentDir);
		if (skills.some((skill) => skill.name === slug))
			invalid("A skill with this name already exists");
		const root = scope === "global" ? join(base, "skills") : join(base, ".pi", "skills");
		const path = join(root, slug, "SKILL.md");
		if (scope === "global") await mkdir(base, { recursive: true });
		const file =
			checkedPath(base, root, path, true) ??
			invalid("Skill path already exists or is not writable");
		await mkdir(dirname(file), { recursive: true });
		if (checkedPath(base, root, path, true) !== file)
			invalid("Skill path already exists or is not writable");
		await writeSkillFile(file, content);
		return saved(path);
	})();
	pendingCreates.set(slug, operation);
	try {
		return await operation;
	} finally {
		if (pendingCreates.get(slug) === operation) pendingCreates.delete(slug);
	}
}
