#!/usr/bin/env bun
/**
 * How often agents read and write personal memory, from pi session files.
 *
 * Usage:
 *   bun run scripts/memory-usage.ts                 # last 14 days
 *   bun run scripts/memory-usage.ts --days 30 --project my-app
 *   bun run scripts/memory-usage.ts --list          # also print every query and saved fact
 */
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Glob } from "bun";

function arg(name: string, fallback: string): string {
	const i = process.argv.indexOf(`--${name}`);
	return i === -1 ? fallback : (process.argv[i + 1] ?? fallback);
}

const root = arg("dir", join(homedir(), ".pi", "agent", "sessions"));
const project = arg("project", "");
const since = Date.now() - Number(arg("days", "14")) * 86_400_000;
const list = process.argv.includes("--list");

type Call = { name: string; args: Record<string, unknown>; at: string; dir: string };
type Part = {
	type?: string;
	id?: string;
	name?: string;
	arguments?: Record<string, unknown>;
	text?: string;
};
type Entry = {
	type?: string;
	timestamp?: string;
	message?: { role?: string; content?: Part[] | string; toolCallId?: string; isError?: boolean };
};

const MEMORY = new Set(["search_memory", "commit_memory"]);
const counts = new Map<string, number>();
const bump = (key: string, by = 1) => counts.set(key, (counts.get(key) ?? 0) + by);
const perProject = new Map<
	string,
	{ sessions: number; prompts: number; search: number; commit: number }
>();
const perDay = new Map<string, { search: number; commit: number }>();
const queries: string[] = [];
const commits: string[] = [];

function searchMode(args: Record<string, unknown>): string {
	if (args.all) return "list all";
	if (args.id) return "by id";
	return "query";
}

function commitMode(args: Record<string, unknown>): string {
	if (args.forget) return "forget";
	if (args.id) return "update";
	return "save";
}

for (const rel of new Glob("*/*.jsonl").scanSync(root)) {
	if (project && !rel.includes(project)) continue;
	const path = join(root, rel);
	if (statSync(path).mtimeMs < since) continue;
	const dir = rel.split("/")[0] ?? rel;
	const text = readFileSync(path, "utf8");
	const offered = text.includes('"name":"commit_memory","description"');
	const calls = new Map<string, Call>();
	let prompts = 0;
	let used = false;

	for (const line of text.split("\n")) {
		const relevant = line.includes('"role":"user"') || line.includes("_memory");
		if (!relevant) continue;
		let entry: Entry;
		try {
			entry = JSON.parse(line) as Entry;
		} catch {
			continue;
		}
		const at = entry.timestamp ?? "";
		if (!(Date.parse(at) >= since)) continue;
		const message = entry.message;
		if (!message) continue;
		if (message.role === "user") prompts += 1;
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const part of message.content) {
				if (part.type !== "toolCall" || !part.name || !MEMORY.has(part.name) || !part.id) continue;
				calls.set(part.id, { name: part.name, args: part.arguments ?? {}, at, dir });
			}
		}
		if (message.role !== "toolResult" || !message.toolCallId) continue;
		const call = calls.get(message.toolCallId);
		if (!call) continue;
		used = true;
		const day = at.slice(0, 10);
		const dayRow = perDay.get(day) ?? { search: 0, commit: 0 };
		perDay.set(day, dayRow);
		const raw = Array.isArray(message.content) ? (message.content[0]?.text ?? "") : "";
		let result: { found?: boolean; reason?: string; hits?: unknown[]; outcome?: string } = {};
		try {
			result = JSON.parse(raw);
		} catch {}

		if (call.name === "search_memory") {
			dayRow.search += 1;
			const mode = searchMode(call.args);
			bump(`search: ${mode}`);
			const hits = result.hits?.length ?? 0;
			const status = message.isError
				? "error"
				: result.found
					? "found"
					: (result.reason ?? "unknown");
			bump(`search result: ${status}`);
			if (result.found) bump("search hits returned", hits);
			if (mode === "query")
				queries.push(
					`${day}  ${String(hits).padStart(2)} hits  ${String(call.args.query)}  [${dir}]`,
				);
		} else {
			dayRow.commit += 1;
			const mode = commitMode(call.args);
			bump(`commit: ${mode}`);
			bump(`commit outcome: ${message.isError ? "error" : (result.outcome ?? "unknown")}`);
			commits.push(
				`${day}  ${mode.padEnd(6)} ${(result.outcome ?? "?").padEnd(11)} ${String(call.args.content ?? call.args.id ?? "")}  [${dir}]`,
			);
		}
	}

	if (prompts === 0) continue;
	bump("sessions active in window");
	bump("user prompts in window", prompts);
	if (offered) {
		bump("sessions with memory tools offered");
		bump("user prompts where memory was offered", prompts);
	}
	if (used) bump("sessions that called a memory tool");
	const row = perProject.get(dir) ?? { sessions: 0, prompts: 0, search: 0, commit: 0 };
	row.sessions += 1;
	row.prompts += prompts;
	for (const call of calls.values()) row[call.name === "search_memory" ? "search" : "commit"] += 1;
	perProject.set(dir, row);
}

console.log("\n== Totals");
for (const [key, value] of [...counts].sort((a, b) => a[0].localeCompare(b[0])))
	console.log(`${key.padEnd(42)} ${value}`);

console.log("\n== Per day                 search  commit");
for (const [day, row] of [...perDay].sort((a, b) => a[0].localeCompare(b[0])))
	console.log(
		`${day.padEnd(26)} ${String(row.search).padStart(6)}  ${String(row.commit).padStart(6)}`,
	);

console.log("\n== Per project (with memory calls)       sessions  prompts  search  commit");
for (const [dir, row] of [...perProject]
	.filter(([, r]) => r.search + r.commit > 0)
	.sort((a, b) => b[1].search + b[1].commit - (a[1].search + a[1].commit)))
	console.log(
		`${dir.slice(0, 40).padEnd(40)} ${String(row.sessions).padStart(8)} ${String(row.prompts).padStart(8)} ${String(row.search).padStart(7)} ${String(row.commit).padStart(7)}`,
	);

if (list) {
	console.log("\n== Search queries");
	for (const line of queries.sort()) console.log(line);
	console.log("\n== Commits");
	for (const line of commits.sort()) console.log(line);
}
