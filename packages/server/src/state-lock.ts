import { Database, SQLiteError } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

/** Another server works with this data already. */
export class StateInUse extends Error {
	constructor(readonly directory: string) {
		super(`another mica server is already using ${directory}`);
	}
}

/**
 * Keeps a second server away from the same data until the returned function is called.
 *
 * A lock of the kernel and not a file with a process id: it ends with the process however that
 * ends, and it also holds between a container and its host. SQLite, because Bun has no call for it.
 */
export function lockState(directory: string): () => void {
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const db = new Database(join(directory, "server.lock"));
	try {
		db.exec("PRAGMA busy_timeout = 2000; BEGIN EXCLUSIVE");
	} catch (error) {
		db.close();
		if (error instanceof SQLiteError && error.code?.startsWith("SQLITE_BUSY"))
			throw new StateInUse(directory);
		throw error;
	}
	return () => db.close();
}
