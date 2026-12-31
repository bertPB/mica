#!/usr/bin/env bun
/**
 * Prove the patched search tool is the one the agent host will load.
 *
 * `pi-web-access` works out which provider answered and which pages it cited, and
 * then drops both unless its browser curator ran. Our patch keeps them, in the
 * `queryDetails` field the transcript reads to render a search as a search rather
 * than as a wall of text.
 *
 * `bun install` reports success whether or not a patch hunk landed where its `@@`
 * header claimed, so a silently unpatched copy looks exactly like a working one.
 * Without this it would only show up as a search row that has lost its provider
 * and its links, which reads as a styling bug rather than a missing patch.
 *
 * Run after `bun install`, and in an image build before anything ships.
 */

import { resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");

/** Everything the transcript needs from a search, each checked on its own. */
const REQUIRED = [
	{
		what: "the per-query details the renderer reads",
		find: "queryDetails: opts.results.map(",
	},
	{
		what: "the provider that actually answered",
		find: "provider: provider ?? null,",
	},
	{
		what: "the sources it cited",
		find: "sources: results.map(({ title, url }) => ({ title, url })),",
	},
] as const;

/** The package that loads the extension, resolved from its own directory. */
const CONSUMER = "packages/agent-host";

function fail(message: string): never {
	console.error(`FAIL  ${message}`);
	process.exit(1);
}

const from = resolve(REPO_ROOT, CONSUMER);
let manifestPath: string;
try {
	manifestPath = Bun.resolveSync("pi-web-access/package.json", from);
} catch (error) {
	fail(`${CONSUMER} cannot resolve pi-web-access: ${String(error)}`);
}

const packageDir = manifestPath.slice(0, -"/package.json".length);
const version = ((await Bun.file(manifestPath).json()) as { version: string }).version;
const toolPath = `${packageDir}/index.ts`;
const source = await Bun.file(toolPath)
	.text()
	.catch(() => "");
if (source.length === 0) fail(`${CONSUMER} resolved a search tool that cannot be read`);

for (const { what, find } of REQUIRED) {
	if (!source.includes(find)) {
		fail(`${CONSUMER} resolved pi-web-access ${version} without ${what} (looked for ${find})`);
	}
}

console.log(`PASS  ${CONSUMER} loads pi-web-access ${version} with search details`);
