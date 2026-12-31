/**
 * Whether what a repository brings along may load: its extensions, MCP servers, skills
 * and settings.
 *
 * A person answers once per repository. The answers are in Pi's own `trust.json`, outside
 * every repository, so `pi` on the command line knows them too. Until there is a yes,
 * nothing of the repository loads, and a conversation runs without it.
 */
import { mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { projectMcpServers, redactMcpInventory } from "@mica/agent-host/mcp-config";
import type { ProjectTrustPart, ProjectTrustQuestion } from "@mica/protocol";
import { SettingsStore, writeFileAtomically } from "../settings/store.ts";

export const REPOSITORY_NOT_TRUSTED =
	"This comes from a repository you have not trusted. Type /trust in a conversation there.";

const MAX_ITEMS = 30;
const MAX_TEXT = 200;

export type ProjectTrustOptions = {
	agentDir: string;
	/** Says since when a person is asked, and whether the repositories from before are trusted. */
	adoptedPath: string;
	/** Folders in use before that time, and whether all of them could be found. */
	inUse: (before: number) => Promise<{ folders: string[]; complete: boolean }>;
	warn?: (message: string, error: unknown) => void;
};

export class ProjectTrust {
	readonly #options: ProjectTrustOptions;
	readonly #files: SettingsStore;
	#adopted: Promise<void> | undefined;

	constructor(options: ProjectTrustOptions) {
		this.#options = options;
		this.#files = new SettingsStore({ agentDir: options.agentDir });
	}

	async trusted(cwd: string): Promise<boolean> {
		return (await this.#standing(cwd)) === true;
	}

	/** What to ask about this folder, or nothing when it is decided or brings nothing along. */
	async question(cwd: string): Promise<ProjectTrustQuestion | undefined> {
		if ((await this.#standing(cwd)) !== undefined) return undefined;
		const question = await this.describe(cwd);
		return question?.parts.length ? question : undefined;
	}

	/** The question whatever was answered before, for a person who wants to change the answer. */
	async describe(cwd: string): Promise<ProjectTrustQuestion | undefined> {
		const repository = await repositoryOf(cwd);
		if (!repository) return undefined;
		return {
			repository,
			parts: await partsOf(await realpath(cwd), repository, this.#options.agentDir),
		};
	}

	async decide(cwd: string, trusted: boolean): Promise<void> {
		await this.#adoptOnce();
		const repository = await repositoryOf(cwd);
		if (repository) await this.#store(new Map([[repository, trusted]]), true);
	}

	/** The answer, or `undefined` while a person still has to give one. */
	async #standing(cwd: string): Promise<boolean | undefined> {
		await this.#adoptOnce();
		const repository = await repositoryOf(cwd);
		if (!repository) return false;
		try {
			const answer = (await this.#files.read(this.#trustPath()))[repository];
			if (typeof answer === "boolean") return answer;
			const { defaultProjectTrust } = await this.#files.read(this.#files.globalPath());
			if (defaultProjectTrust === "always") return true;
			return defaultProjectTrust === "never" ? false : undefined;
		} catch (error) {
			this.#options.warn?.("could not read which repositories are trusted", error);
			return false;
		}
	}

	#trustPath(): string {
		return join(this.#options.agentDir, "trust.json");
	}

	async #store(answers: Map<string, boolean>, replace: boolean): Promise<void> {
		if (answers.size === 0) return;
		await this.#files.update(this.#trustPath(), (stored) => {
			for (const [repository, trusted] of answers)
				if (replace || typeof stored[repository] !== "boolean") stored[repository] = trusted;
		});
	}

	#adoptOnce(): Promise<void> {
		this.#adopted ??= this.#adopt().catch((error: unknown) => {
			this.#options.warn?.("could not trust the repositories already in use", error);
		});
		return this.#adopted;
	}

	async #adopt(): Promise<void> {
		const path = this.#options.adoptedPath;
		const adopted = await this.#files.read(path);
		if (adopted.done === true) return;
		// Kept from the first try, or a later one would trust what a person was already asked about.
		const before = typeof adopted.before === "number" ? adopted.before : Date.now();
		await mkdir(dirname(path), { recursive: true });
		await writeFileAtomically(path, JSON.stringify({ before }));
		const answers = new Map<string, boolean>();
		const { folders, complete } = await this.#options.inUse(before);
		for (const folder of new Set(folders)) {
			const repository = await repositoryOf(folder);
			if (repository) answers.set(repository, true);
		}
		await this.#store(answers, false);
		if (!complete) throw new Error("some conversations could not be read");
		await writeFileAtomically(path, JSON.stringify({ before, done: true }));
	}
}

/**
 * The folder an answer is about: the main checkout for every worktree of a repository, or
 * the folder itself outside git.
 *
 * A `.git` file only names another repository. It counts as a worktree when that
 * repository names the folder back, since the file can come with anything unpacked here.
 */
export async function repositoryOf(cwd: string): Promise<string | undefined> {
	let start: string;
	try {
		start = await realpath(cwd);
	} catch {
		return undefined;
	}
	for (let folder = start; ; folder = dirname(folder)) {
		const marker = join(folder, ".git");
		const info = await stat(marker).catch(() => undefined);
		if (info?.isDirectory()) return folder;
		if (info?.isFile()) return (await mainCheckout(folder, marker)) ?? folder;
		if (dirname(folder) === folder) return start;
	}
}

async function mainCheckout(folder: string, marker: string): Promise<string | undefined> {
	try {
		const line = (await readFile(marker, "utf8")).trim();
		if (!line.startsWith("gitdir:")) return undefined;
		const admin = await realpath(resolve(folder, line.slice("gitdir:".length).trim()));
		if (basename(dirname(admin)) !== "worktrees") return undefined;
		const back = resolve(admin, (await readFile(join(admin, "gitdir"), "utf8")).trim());
		if ((await realpath(back)) !== (await realpath(marker))) return undefined;
		const common = dirname(dirname(admin));
		return basename(common) === ".git" ? dirname(common) : common;
	} catch {
		return undefined;
	}
}

type Item = ProjectTrustPart["items"][number];

async function partsOf(
	cwd: string,
	repository: string,
	agentDir: string,
): Promise<ProjectTrustPart[]> {
	const config = join(cwd, ".pi");
	const settings = await readJson(join(config, "settings.json"));
	const { packages, extensions, ...otherSettings } = settings ?? {};
	const listed = async (folder: string, pattern: RegExp): Promise<Item[]> =>
		(await names(folder)).filter((name) => pattern.test(name)).map((name) => ({ name }));
	const present = async (paths: string[]): Promise<Item[]> => {
		const found = await Promise.all(paths.map((path) => Bun.file(join(config, path)).exists()));
		return paths.filter((_, index) => found[index]).map((name) => ({ name }));
	};

	const skillFolders = [join(config, "skills")];
	for (let folder = cwd; ; folder = dirname(folder)) {
		const skills = join(folder, ".agents", "skills");
		if (skills !== join(homedir(), ".agents", "skills")) skillFolders.push(skills);
		if (folder === repository || dirname(folder) === folder || (await exists(join(folder, ".git"))))
			break;
	}

	const parts: [ProjectTrustPart["kind"], Item[]][] = [
		[
			"extensions",
			[...(await listed(join(config, "extensions"), /^[^.]/u)), ...strings(extensions)],
		],
		["packages", strings(packages)],
		["mcpServers", mcpServers(cwd, agentDir)],
		["plugins", await present(["claude-plugins.json", "claude-plugins.local.json"])],
		[
			"agents",
			[
				...(await listed(join(config, "agents"), /\.md$/u)),
				...(await listed(join(cwd, ".agents", "agents"), /\.md$/u)),
			],
		],
		[
			"workflows",
			[
				...(await listed(join(config, "workflows"), /\.js$/u)),
				...(await listed(join(cwd, ".agents", "workflows"), /\.js$/u)),
			],
		],
		["skills", (await Promise.all(skillFolders.map((folder) => listed(folder, /^[^.]/u)))).flat()],
		["prompts", await listed(join(config, "prompts"), /\.md$/u)],
		[
			"settings",
			[
				...Object.keys(otherSettings).map((name) => ({ name })),
				...(await present([
					...(settings ? [] : ["settings.json"]),
					"subagents.json",
					"SYSTEM.md",
					"APPEND_SYSTEM.md",
					"agent-tool-description.md",
				])),
			],
		],
	];
	return parts
		.filter(([, items]) => items.length > 0)
		.map(([kind, items]) => ({
			kind,
			items: items.slice(0, MAX_ITEMS).map(({ name, runs }) => ({
				name: plain(name),
				...(runs ? { runs: plain(runs) } : {}),
			})),
			...(items.length > MAX_ITEMS ? { more: items.length - MAX_ITEMS } : {}),
		}));
}

function mcpServers(cwd: string, agentDir: string): Item[] {
	try {
		return redactMcpInventory(projectMcpServers({ cwd, agentDir })).map(([name, server]) => {
			const runs = server.command ? [server.command, ...(server.args ?? [])].join(" ") : server.url;
			return { name, ...(runs ? { runs } : {}) };
		});
	} catch {
		return [];
	}
}

/** Repository text beside a decision: one line, and no characters that reorder it. */
function plain(text: string): string {
	return text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ").slice(0, MAX_TEXT);
}

function strings(value: unknown): Item[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((entry: unknown) => {
		const name =
			typeof entry === "object" && entry !== null ? (entry as { source?: unknown }).source : entry;
		return typeof name === "string" ? [{ name }] : [];
	});
}

async function names(folder: string): Promise<string[]> {
	return (await readdir(folder).catch(() => [])).sort();
}

const exists = (path: string): Promise<boolean> =>
	stat(path).then(
		() => true,
		() => false,
	);

async function readJson(path: string): Promise<Record<string, unknown> | undefined> {
	try {
		const value: unknown = JSON.parse(await readFile(path, "utf8"));
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}
