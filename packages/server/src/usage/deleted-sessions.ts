import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { MicaError, type UsageHistoryRow, UsageHistoryRowSchema } from "@mica/protocol";
import { rowsForTranscript } from "./history.ts";

export function deletedSessionsPath(agentDir: string): string {
	return join(agentDir, "mica", "usage", "deleted-sessions.jsonl");
}

export async function recordDeletedSession(
	path: string,
	transcript: string,
	title?: string,
): Promise<void> {
	try {
		const rows = await rowsForTranscript(transcript);
		if (rows.length === 0) return;
		await mkdir(dirname(path), { recursive: true });
		await appendFile(
			path,
			`${JSON.stringify({ transcript: resolve(transcript), rows: rows.map((row) => ({ ...row, ...(title ? { title } : {}) })) })}\n`,
			"utf8",
		);
	} catch (error) {
		throw new MicaError(
			"internal",
			"could not preserve session usage; the transcript was not deleted",
			{ cause: error },
		);
	}
}

export async function readDeletedSessions(
	path: string,
): Promise<{ transcript: string; rows: UsageHistoryRow[] }[]> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const records = new Map<string, UsageHistoryRow[]>();
	for (const line of text.split("\n")) {
		try {
			const record = JSON.parse(line);
			if (typeof record.transcript !== "string" || !Array.isArray(record.rows)) continue;
			const rows = record.rows.map((row: unknown) => UsageHistoryRowSchema.parse(row));
			records.set(resolve(record.transcript), rows);
		} catch {}
	}
	return [...records].map(([transcript, rows]) => ({ transcript, rows }));
}
