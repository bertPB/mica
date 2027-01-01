import { Database } from "bun:sqlite";
import { createHash, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DeviceIdentity } from "@mica/protocol";
import { writeFileAtomically } from "../settings/store.ts";

const SCHEMA_VERSION = 4;
const PAIRING_CODE_LENGTH = 8;
const PAIRING_CODE_TTL_MS = 5 * 60 * 1000;
/**
 * How many wrong codes a pending code survives.
 *
 * A code is eight Crockford characters, so guessing it is a one in 2^40 chance per try.
 * Ten tries makes guessing hopeless rather than merely unlikely. It is also far more
 * than a person mistyping a code they can see.
 *
 * The cost is that anyone who can reach the socket can spend a pending code on purpose,
 * so you cannot pair while they keep doing it. That is loud, and it is temporary. Being
 * paired into is neither.
 */
const MAX_PAIRING_ATTEMPTS = 10;
const CROCKFORD_BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CREDENTIAL_PREFIX = "pch_";

type PairingCodeRow = {
	code_hash: string;
	expires_at: number;
	attempts: number;
	device_id: string | null;
};

type DeviceRow = {
	id: string;
	name: string;
	created_at: number;
	last_seen_at: number | null;
	pc_only: number;
};

const DEVICE_COLUMNS = `id, name, created_at, last_seen_at,
	EXISTS (SELECT 1 FROM pc_only_credentials WHERE token_hash = devices.token_hash) AS pc_only`;

type DeviceAuthResult =
	| { ok: true; device: DeviceIdentity; credential: string }
	| { ok: false; code: "pairing_unavailable" | "invalid_pairing_code" };

function sha256(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

function hashesEqual(left: string, right: string): boolean {
	const leftBytes = Buffer.from(left, "utf8");
	const rightBytes = Buffer.from(right, "utf8");
	return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

function randomPairingCode(): string {
	let code = "";
	while (code.length < PAIRING_CODE_LENGTH) {
		const bytes = crypto.getRandomValues(new Uint8Array(PAIRING_CODE_LENGTH - code.length));
		for (const byte of bytes) {
			// Reject the top seven values so each Crockford character has equal probability.
			if (byte >= 224) continue;
			code += CROCKFORD_BASE32[byte % 32];
			if (code.length === PAIRING_CODE_LENGTH) break;
		}
	}
	return code;
}

function randomCredential(deviceId: string): { credential: string; secretHash: string } {
	const secretBytes = crypto.getRandomValues(new Uint8Array(32));
	const secret = Buffer.from(secretBytes).toString("base64url");
	return {
		credential: `${CREDENTIAL_PREFIX}${deviceId}_${secret}`,
		secretHash: sha256(secret),
	};
}

function normalizePairingCode(code: string): string {
	return code.replaceAll(" ", "").replaceAll("-", "").toUpperCase();
}

function normalizeDeviceName(deviceName: string): string {
	const name = deviceName.trim();
	if (name.length < 1 || name.length > 80) {
		throw new RangeError("Device name must be between 1 and 80 characters after trimming");
	}
	return name;
}

function initializeDatabase(db: Database): void {
	const versionRow = db.query("PRAGMA user_version").get() as { user_version: number } | null;
	const version = versionRow?.user_version ?? 0;
	if (version === SCHEMA_VERSION) return;
	if (version === 0) {
		db.transaction(() => {
			db.exec(`
				CREATE TABLE devices (
					id TEXT PRIMARY KEY,
					name TEXT NOT NULL,
					token_hash TEXT NOT NULL UNIQUE,
					created_at INTEGER NOT NULL,
					last_seen_at INTEGER
				);
				CREATE TABLE pairing_codes (
					code_hash TEXT PRIMARY KEY,
					expires_at INTEGER NOT NULL,
					attempts INTEGER NOT NULL DEFAULT 0,
					device_id TEXT
				);
				PRAGMA user_version = ${SCHEMA_VERSION};
			`);
		})();
		return;
	}
	if (version === 1) {
		/*
		 * Version 2 counts the wrong codes a pending code has survived.
		 *
		 * Paired devices must come through untouched, so `devices` is left alone. A
		 * pending code is thrown away instead of carried over. At most one exists, it
		 * lasts five minutes, and making another is one command.
		 */
		db.transaction(() => {
			db.exec(`
				DROP TABLE pairing_codes;
				CREATE TABLE pairing_codes (
					code_hash TEXT PRIMARY KEY,
					expires_at INTEGER NOT NULL,
					attempts INTEGER NOT NULL DEFAULT 0
				);
				PRAGMA user_version = 2;
			`);
		})();
	}
	if (version === 1 || version === 2) {
		db.transaction(() => {
			db.exec(`
				ALTER TABLE devices ADD COLUMN last_seen_at INTEGER;
				PRAGMA user_version = 3;
			`);
		})();
	}
	if (version >= 1 && version <= 3) {
		db.transaction(() => {
			db.exec(`
				ALTER TABLE pairing_codes ADD COLUMN device_id TEXT;
				PRAGMA user_version = ${SCHEMA_VERSION};
			`);
		})();
		return;
	}
	throw new Error(`Unsupported mica auth database schema version: ${version}`);
}

function readLastSeen(path: string): Map<string, number> {
	try {
		const saved = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		return new Map(
			Object.entries(saved).filter((entry): entry is [string, number] => Number.isFinite(entry[1])),
		);
	} catch {
		// Missing before the first reconnect. A damaged file only costs a "last seen" date.
		return new Map();
	}
}

/** Persistent device credentials and one-use pairing codes for a mica server. */
export class DeviceAuthStore {
	private readonly db: Database;
	private closed = false;
	/**
	 * Kept beside the database. Every reconnect may write one, and SQLite does that
	 * synchronously, with a flush to disk: up to 17 s without an answer from the server
	 * while the disk was busy. The column holds what was recorded before this file existed.
	 */
	private readonly lastSeen: Map<string, number>;
	private readonly lastSeenPath: string;
	private saving = Promise.resolve();

	constructor(authDbPath: string) {
		const parent = dirname(authDbPath);
		this.lastSeenPath = join(parent, "device-last-seen.json");
		this.lastSeen = readLastSeen(this.lastSeenPath);
		const parentExisted = existsSync(parent);
		mkdirSync(parent, { recursive: true, mode: 0o700 });
		if (!parentExisted) {
			try {
				chmodSync(parent, 0o700);
			} catch {
				// Some filesystems do not expose Unix permission bits.
			}
		}

		const db = new Database(authDbPath);
		try {
			initializeDatabase(db);
			// Without a new schema version, because an older server refuses to start with one. About
			// credentials and not devices, so that pairing again always gives full access.
			db.exec(`
				CREATE TABLE IF NOT EXISTS pc_only_credentials (token_hash TEXT PRIMARY KEY);
				CREATE TABLE IF NOT EXISTS pc_runners (device_id TEXT PRIMARY KEY, pc_id TEXT NOT NULL UNIQUE);
				CREATE TABLE IF NOT EXISTS pc_runner_codes (code_hash TEXT PRIMARY KEY, pc_id TEXT NOT NULL);
			`);
			try {
				chmodSync(authDbPath, 0o600);
			} catch {
				// Some filesystems do not expose Unix permission bits.
			}
		} catch (error) {
			db.close();
			throw error;
		}
		this.db = db;
	}

	/**
	 * With a device id, pairing gives that device a new credential instead of adding one.
	 * Conversations and project folders on a PC refer to its device id, so an app that was
	 * installed again must be able to keep it.
	 */
	createPairingCode(deviceId?: string): { code: string; expiresAt: number } {
		if (
			deviceId !== undefined &&
			!this.db.query("SELECT 1 FROM devices WHERE id = ?").get(deviceId)
		) {
			throw new RangeError("That device is no longer paired");
		}
		return this.issueCode(deviceId);
	}

	/**
	 * For the `mica-runner` that the app of device `pcId` sets up. It gets a device of its own,
	 * limited from the start, and offers the PC under `pcId`, which conversations and projects
	 * already refer to. Pairing again keeps that device.
	 */
	createRunnerPairingCode(pcId: string): { code: string; expiresAt: number } {
		const runner = this.db
			.query("SELECT id FROM devices JOIN pc_runners ON device_id = id WHERE pc_id = ?")
			.get(pcId) as Pick<DeviceRow, "id"> | null;
		return this.issueCode(runner?.id, pcId);
	}

	private issueCode(deviceId?: string, pcId?: string): { code: string; expiresAt: number } {
		const code = randomPairingCode();
		const expiresAt = Date.now() + PAIRING_CODE_TTL_MS;
		const codeHash = sha256(code);
		this.db.transaction(() => {
			this.db.query("DELETE FROM pairing_codes").run();
			this.db
				.query("INSERT INTO pairing_codes (code_hash, expires_at, device_id) VALUES (?, ?, ?)")
				.run(codeHash, expiresAt, deviceId ?? null);
			this.db.query("DELETE FROM pc_runner_codes").run();
			if (pcId)
				this.db
					.query("INSERT INTO pc_runner_codes (code_hash, pc_id) VALUES (?, ?)")
					.run(codeHash, pcId);
		})();
		return { code, expiresAt };
	}

	pair(input: { code: string; deviceName: string }): DeviceAuthResult {
		const name = normalizeDeviceName(input.deviceName);
		const normalizedCode = normalizePairingCode(input.code);
		const codeHash = sha256(normalizedCode);
		const now = Date.now();
		return this.db.transaction((): DeviceAuthResult => {
			const pairingCode = this.db
				.query("SELECT code_hash, expires_at, attempts, device_id FROM pairing_codes LIMIT 1")
				.get() as PairingCodeRow | null;
			if (!pairingCode || pairingCode.expires_at <= now) {
				if (pairingCode) this.db.query("DELETE FROM pairing_codes").run();
				return { ok: false, code: "pairing_unavailable" };
			}
			if (!hashesEqual(pairingCode.code_hash, codeHash)) {
				const attempts = pairingCode.attempts + 1;
				if (attempts >= MAX_PAIRING_ATTEMPTS) {
					// Enough wrong codes end this one. Ask the server for another.
					this.db.query("DELETE FROM pairing_codes").run();
				} else {
					this.db
						.query("UPDATE pairing_codes SET attempts = ? WHERE code_hash = ?")
						.run(attempts, pairingCode.code_hash);
				}
				return { ok: false, code: "invalid_pairing_code" };
			}

			const again = this.db
				.query("SELECT id, created_at FROM devices WHERE id = ?")
				.get(pairingCode.device_id) as Pick<DeviceRow, "id" | "created_at"> | null;
			const id = again?.id ?? crypto.randomUUID();
			const { credential, secretHash } = randomCredential(id);
			const createdAt = again?.created_at ?? now;
			this.db
				.query(
					`INSERT INTO devices (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)
					ON CONFLICT (id) DO UPDATE SET name = excluded.name, token_hash = excluded.token_hash`,
				)
				.run(id, name, secretHash, createdAt);
			this.db.query("DELETE FROM pairing_codes").run();
			const runnerOf = this.db
				.query("DELETE FROM pc_runner_codes WHERE code_hash = ? RETURNING pc_id")
				.get(codeHash) as { pc_id: string } | null;
			if (runnerOf) {
				this.limitToPc(id);
				this.db
					.query("INSERT OR REPLACE INTO pc_runners (device_id, pc_id) VALUES (?, ?)")
					.run(id, runnerOf.pc_id);
			}
			return {
				ok: true,
				device: { id, name, createdAt },
				credential,
			};
		})();
	}

	/** A device with full access. One that is limited to its machine gets nothing here. */
	authenticate(credential: string, recordLastSeen = false): DeviceIdentity | null {
		const device = this.authenticateSocket(credential, recordLastSeen);
		return device?.pcOnly ? null : device;
	}

	/** Any device. For `/ws` alone, which holds a limited one to the commands in `pc-only.ts`. */
	authenticateSocket(credential: string, recordLastSeen = false): DeviceIdentity | null {
		const match = /^pch_([^_]+)_([A-Za-z0-9_-]+)$/.exec(credential);
		if (!match) return null;
		const [, id, secret] = match;
		if (!id || !secret) return null;
		const row = this.db
			.query(`SELECT ${DEVICE_COLUMNS}, token_hash FROM devices WHERE id = ?`)
			.get(id) as (DeviceRow & { token_hash: string }) | null;
		if (!row) return null;
		const secretHash = sha256(secret);
		if (!hashesEqual(row.token_hash, secretHash)) return null;
		if (recordLastSeen) {
			const now = Date.now();
			if (now - (this.identity(row).lastSeenAt ?? 0) >= 5 * 60 * 1000) {
				this.lastSeen.set(id, now);
				this.saving = this.saving
					.then(() =>
						writeFileAtomically(
							this.lastSeenPath,
							JSON.stringify(Object.fromEntries(this.lastSeen)),
							0o600,
						),
					)
					.catch((error) => console.warn("Could not save when a device was last seen", error));
			}
		}
		return this.identity(row);
	}

	/** The PC that a device offers: the app's for a runner that an app set up, otherwise its own. */
	pcOf({ id, name }: DeviceIdentity): Pick<DeviceIdentity, "id" | "name"> {
		const app = this.db
			.query(
				"SELECT pc_id AS id, name FROM pc_runners LEFT JOIN devices ON id = pc_id WHERE device_id = ?",
			)
			.get(id) as { id: string; name: string | null } | null;
		return app ? { id: app.id, name: app.name ?? name } : { id, name };
	}

	/** An app and its runner are one entry, the app's. */
	listDevices(): DeviceIdentity[] {
		const rows = this.db
			.query(
				`SELECT ${DEVICE_COLUMNS} FROM devices WHERE id NOT IN
					(SELECT device_id FROM pc_runners WHERE pc_id IN (SELECT id FROM devices))
				ORDER BY created_at ASC, rowid ASC`,
			)
			.all() as DeviceRow[];
		return rows.map((row) => this.identity(row));
	}

	/** Lasts as long as the credential does. Nothing the device can send undoes it. */
	limitToPc(id: string): void {
		this.db
			.query(
				"INSERT OR IGNORE INTO pc_only_credentials SELECT token_hash FROM devices WHERE id = ?",
			)
			.run(id);
	}

	/** Together with the runner that offers this device's PC. */
	revokeDevice(id: string): boolean {
		return this.db.transaction(() => {
			this.db
				.query("DELETE FROM devices WHERE id = (SELECT device_id FROM pc_runners WHERE pc_id = ?)")
				.run(id);
			this.db.query("DELETE FROM pc_runners WHERE pc_id = ? OR device_id = ?").run(id, id);
			return this.db.query("DELETE FROM devices WHERE id = ?").run(id).changes > 0;
		})();
	}

	/** Resolves once the last-seen times recorded so far are on disk. */
	saved(): Promise<void> {
		return this.saving;
	}

	private identity(row: DeviceRow): DeviceIdentity {
		const lastSeenAt = this.lastSeen.get(row.id) ?? row.last_seen_at;
		return {
			id: row.id,
			name: row.name,
			createdAt: row.created_at,
			...(lastSeenAt == null ? {} : { lastSeenAt }),
			...(row.pc_only ? { pcOnly: true } : {}),
		};
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.db.close();
	}
}

export type { DeviceIdentity } from "@mica/protocol";
