#!/usr/bin/env bun
/**
 * Token/cost report over pi session files.
 *
 * Usage:
 *   bun run scripts/usage-report.ts            # per day, all projects
 *   bun run scripts/usage-report.ts --by session
 *   bun run scripts/usage-report.ts --project my-app --days 7
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { Glob } from "bun";

function arg(name: string): string | undefined;
function arg(name: string, fallback: string): string;
function arg(name: string, fallback?: string): string | undefined {
	const i = process.argv.indexOf(`--${name}`);
	return i === -1 ? fallback : process.argv[i + 1];
}

const root = arg("dir", join(homedir(), ".pi", "agent", "sessions"));
const by = arg("by", "day");
const project = arg("project");
const days = Number(arg("days", "0"));
const since = days > 0 ? Date.now() - days * 86_400_000 : 0;
type Row = { tokens: number; cost: number; msgs: number };
type Entry = {
	timestamp?: string;
	usage?: Usage;
	message?: { usage?: Usage };
};
type Usage = { totalTokens?: number; cost?: { total?: number } };
const rows = new Map<string, Row>();

for (const rel of new Glob("*/*.jsonl").scanSync(root)) {
	if (project && !rel.includes(project)) continue;
	const dir = rel.split("/")[0] ?? rel;
	for (const line of readFileSync(join(root, rel), "utf8").split("\n")) {
		if (!line.includes('"usage"')) continue;
		let entry: Entry;
		try {
			entry = JSON.parse(line) as Entry;
		} catch {
			continue;
		}
		const usage = entry.message?.usage ?? entry.usage;
		if (!usage) continue;
		const at = Date.parse(entry.timestamp ?? "");
		if (since && !(at >= since)) continue;
		const key =
			by === "session"
				? `${dir} ${basename(rel).slice(0, 10)}`
				: by === "project"
					? dir
					: new Date(at).toISOString().slice(0, 10);
		const row = rows.get(key) ?? { tokens: 0, cost: 0, msgs: 0 };
		row.tokens += usage.totalTokens ?? 0;
		row.cost += usage.cost?.total ?? 0;
		row.msgs += 1;
		rows.set(key, row);
	}
}

const sorted = [...rows].sort((a, b) =>
	by === "day" ? a[0].localeCompare(b[0]) : b[1].cost - a[1].cost,
);
let tokens = 0;
let cost = 0;
for (const [key, r] of sorted) {
	tokens += r.tokens;
	cost += r.cost;
	console.log(
		`${key.padEnd(48)} ${r.tokens.toLocaleString().padStart(14)} tok  $${r.cost.toFixed(2).padStart(8)}  ${r.msgs} msgs`,
	);
}
console.log(
	`${"TOTAL".padEnd(48)} ${tokens.toLocaleString().padStart(14)} tok  $${cost.toFixed(2).padStart(8)}`,
);
