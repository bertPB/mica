/**
 * What `pi-web-access` is allowed to do here.
 *
 * The package ships much more than a coding agent needs: video understanding, a
 * human review window, and cookie access to a signed-in Google account. Every one
 * of those has its own switch, so the ones we do not want are named and turned off
 * rather than left to a default that a later release could change.
 *
 * This lives in source instead of a hand-written file. A file on one machine drifts
 * from a file on another, and nobody notices the day a capability comes back.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** A capability the package turns on or off by name. */
type Toggle = { enabled: boolean };

/**
 * The switches we own.
 *
 * Written out as a type so the contract is readable here rather than inferred from
 * a literal. Anything absent from this list is left as the package ships it.
 */
type WebAccessPolicy = {
	tools: Record<string, Toggle>;
	commands: Record<string, Toggle>;
	workflow: string;
	autoOpenBrowser: boolean;
	youtube: Toggle;
	video: Toggle;
	pdf: Toggle;
	image: Toggle;
	githubClone: Toggle;
	githubPrIssue: Toggle;
	allowBrowserCookies: boolean;
	authFetch: null;
	fetchRouting: { allowRemoteHostedProviders: boolean };
	maxInlineContentChars: number;
};

/**
 * Read one value from the file as a nested section.
 *
 * The file is not ours and its shape is not ours to declare, so anything that is
 * not a plain object is treated as absent. An array is the case worth naming:
 * spreading one would turn its indexes into keys.
 */
function asSection(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

const POLICY: WebAccessPolicy = {
	/*
	 * Three tools, not four.
	 *
	 * `source_check` reads up to twenty sources and fetches five pages to judge one
	 * claim. The model can do that with the three below, and a registered tool costs
	 * prompt space on every turn whether or not it is ever called.
	 */
	tools: {
		webSearch: { enabled: true },
		fetchContent: { enabled: true },
		getSearchContent: { enabled: true },
		sourceCheck: { enabled: false },
	},

	/* Slash commands drive a terminal UI. This host does not have one. */
	commands: {
		websearch: { enabled: false },
		curator: { enabled: false },
		search: { enabled: false },
		"google-account": { enabled: false },
	},

	/*
	 * No curator.
	 *
	 * It opens a browser window on the machine running the host and waits for a
	 * person to approve the results. The person is in a web UI somewhere else, so
	 * nobody would ever see that window, and the timeout submits without them.
	 */
	workflow: "none",
	autoOpenBrowser: false,

	/* Not coding work, and both want a Gemini key plus ffmpeg and yt-dlp installed. */
	youtube: { enabled: false },
	video: { enabled: false },

	/*
	 * PDFs keep going through our own converter.
	 *
	 * The local engine here is `unpdf`, which we already measured against what we
	 * use and found worse: no tables, no reading order, no page markers.
	 */
	pdf: { enabled: false },

	/* Pages come back as text. Inline images cost image tokens for something rarely read. */
	image: { enabled: false },

	/* A repository is more use as files the agent can read and grep than as rendered HTML. */
	githubClone: { enabled: true },
	githubPrIssue: { enabled: true },

	/*
	 * Never read the browser's cookie store.
	 *
	 * It would let an agent running on a server act as the signed-in person, and
	 * afterwards there is no way to tell which requests did.
	 *
	 * Two switches, because one does not cover it. `allowBrowserCookies` gates the
	 * Gemini path only. `auth-fetch.ts` never reads that switch: it asks whether a
	 * named profile exists, and if one does, `fetch_content` will read local cookies
	 * for those hosts and send signed requests. So the profiles have to go as well.
	 *
	 * `null` is how the package spells "no profiles", and it is the one value here
	 * that is not an object, so the merge below writes it over whatever was there
	 * rather than merging into it. A profile someone adds by hand does not survive.
	 */
	allowBrowserCookies: false,
	authFetch: null,

	/*
	 * Every fetch leaves from this machine.
	 *
	 * A hosted scraper does its own DNS and follows its own redirects, so it can
	 * reach an address the local check here already refused.
	 */
	fetchRouting: { allowRemoteHostedProviders: false },

	/*
	 * How much of a page lands in the transcript.
	 *
	 * The rest stays in the package's own cache, which `get_search_content` pages
	 * into by offset or by search. Fetch the whole page, read the part that matters.
	 * The default of 30,000 characters puts most of a long page in the conversation
	 * before anyone has decided it is worth having.
	 */
	maxInlineContentChars: 12_000,
};

/**
 * One section of the policy laid over the same section in the file.
 *
 * Two levels deep is enough: `tools` and `commands` hold a toggle per name, and
 * merging at that depth keeps a name we say nothing about, such as a provider
 * setting added by a later release.
 */
function mergeSection(existing: unknown, policy: Record<string, unknown>): Record<string, unknown> {
	const base: Record<string, unknown> = { ...asSection(existing) };
	for (const [key, value] of Object.entries(policy)) {
		base[key] =
			typeof value === "object" && value !== null ? { ...asSection(base[key]), ...value } : value;
	}
	return base;
}

/** Where the package looks, given the agent directory this host was told to use. */
export function webAccessConfigPath(agentDir: string): string {
	return join(agentDir, "web-search.json");
}

/**
 * Our policy laid over whatever is already in the file.
 *
 * Merged rather than replaced, because the same file holds provider API keys, base
 * URLs and a proxy. Those belong to whoever runs this and are not ours to drop. We
 * own the switches above and nothing else.
 */
export function applyWebAccessPolicy(existing: Record<string, unknown>): Record<string, unknown> {
	const next: Record<string, unknown> = { ...existing };
	for (const [key, value] of Object.entries(POLICY)) {
		next[key] =
			typeof value === "object" && value !== null ? mergeSection(next[key], value) : value;
	}
	return next;
}

/**
 * Put the policy on disk before the extension reads it.
 *
 * Returns true when the file changed, so a caller can say so once instead of on
 * every start.
 *
 * A file that exists but is not JSON throws rather than being overwritten. Two bad
 * outcomes were available and this is the less bad one: overwriting would silently
 * destroy the credentials in it, and skipping would leave every capability at its
 * default, which is the state this module exists to prevent.
 */
export async function writeWebAccessConfig(agentDir: string): Promise<boolean> {
	const path = webAccessConfigPath(agentDir);
	let current: string | undefined;
	try {
		current = await readFile(path, "utf8");
	} catch {
		current = undefined;
	}

	let existing: Record<string, unknown> = {};
	if (current !== undefined) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(current);
		} catch (error) {
			throw new Error(`could not read ${path} as JSON`, { cause: error });
		}
		existing = asSection(parsed);
	}

	const next = `${JSON.stringify(applyWebAccessPolicy(existing), null, "\t")}\n`;
	if (next === current) return false;
	await mkdir(agentDir, { recursive: true });
	/*
	 * Written beside the file and renamed over it, not written into it.
	 *
	 * A plain write empties the file first and fills it after. This one holds
	 * credentials, so a process that dies in that gap would take them with it, which
	 * is the loss the parse check above already refuses to cause. A rename inside one
	 * directory swaps whole files, so a reader sees the old one or the new one.
	 */
	const temporary = `${path}.${process.pid}.tmp`;
	await writeFile(temporary, next, "utf8");
	await rename(temporary, path);
	return true;
}
