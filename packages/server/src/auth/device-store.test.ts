import { Database } from "bun:sqlite";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeviceAuthStore } from "./device-store.ts";

const scratchDirectories: string[] = [];

function authPath(): string {
	const directory = mkdtempSync(join(tmpdir(), "mica-auth-"));
	scratchDirectories.push(directory);
	return join(directory, "nested", "auth.sqlite");
}

afterEach(() => {
	for (const directory of scratchDirectories.splice(0))
		rmSync(directory, { recursive: true, force: true });
});

describe("DeviceAuthStore", () => {
	test("creates a one-use pairing code and authenticates the returned credential", () => {
		const path = authPath();
		const store = new DeviceAuthStore(path);
		const pairing = store.createPairingCode();
		expect(pairing.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
		expect(pairing.expiresAt).toBeGreaterThan(Date.now());

		const paired = store.pair({
			code: `${pairing.code.slice(0, 4)}-${pairing.code.slice(4)}`,
			deviceName: "  Laptop  ",
		});
		expect(paired.ok).toBe(true);
		if (!paired.ok) return;
		expect(paired.device.name).toBe("Laptop");
		expect(paired.credential).toMatch(/^pch_[^_]+_[A-Za-z0-9_-]{43}$/);
		expect(store.authenticate(paired.credential)).toEqual(paired.device);
		expect(store.pair({ code: pairing.code, deviceName: "Second" })).toEqual({
			ok: false,
			code: "pairing_unavailable",
		});
		store.close();
	});

	test("normalizes spaces, hyphens, and case before comparing a code", () => {
		const store = new DeviceAuthStore(authPath());
		const code = store.createPairingCode().code.toLowerCase();
		const paired = store.pair({
			code: ` ${code.slice(0, 2)}-${code.slice(2, 6)} ${code.slice(6)}`,
			deviceName: "Browser",
		});
		expect(paired.ok).toBe(true);
		store.close();
	});

	test("distinguishes an invalid live code from an unavailable code", () => {
		const directory = mkdtempSync(join(tmpdir(), "mica-auth-"));
		scratchDirectories.push(directory);
		const store = new DeviceAuthStore(join(directory, "nested", "auth.sqlite"));
		store.createPairingCode();
		expect(store.pair({ code: "00000000", deviceName: "Browser" })).toEqual({
			ok: false,
			code: "invalid_pairing_code",
		});
		store.close();

		const restarted = new DeviceAuthStore(join(directory, "nested", "auth.sqlite"));
		expect(restarted.pair({ code: "00000000", deviceName: "Browser" })).toEqual({
			ok: false,
			code: "invalid_pairing_code",
		});
		restarted.close();
	});

	test("reports an expired code as unavailable and validates names", () => {
		const path = authPath();
		const store = new DeviceAuthStore(path);
		const code = store.createPairingCode().code;
		const db = new Database(path);
		db.query("UPDATE pairing_codes SET expires_at = 0").run();
		db.close();
		expect(store.pair({ code, deviceName: "Browser" })).toEqual({
			ok: false,
			code: "pairing_unavailable",
		});
		store.createPairingCode();
		expect(() => store.pair({ code, deviceName: "  " })).toThrow(RangeError);
		expect(() => store.pair({ code, deviceName: "x".repeat(81) })).toThrow(RangeError);
		expect(store.listDevices()).toEqual([]);
		store.close();
	});

	test("does not store raw codes or credentials and survives restart", () => {
		const path = authPath();
		const store = new DeviceAuthStore(path);
		const pairing = store.createPairingCode();
		const rawBefore = new Database(path);
		const pairingRows = rawBefore.query("SELECT code_hash FROM pairing_codes").all() as Array<{
			code_hash: string;
		}>;
		rawBefore.close();
		expect(pairingRows).toHaveLength(1);
		const [pairingRow] = pairingRows;
		expect(pairingRow?.code_hash).not.toBe(pairing.code);
		const paired = store.pair({ code: pairing.code, deviceName: "Server browser" });
		expect(paired.ok).toBe(true);
		if (!paired.ok) return;
		store.close();

		const raw = new Database(path);
		const rows = raw.query("SELECT * FROM devices").all() as Array<Record<string, string>>;
		expect(rows).toHaveLength(1);
		expect(JSON.stringify(rows)).not.toContain(paired.credential);
		expect(JSON.stringify(rows)).not.toContain(pairing.code);
		raw.close();

		const restarted = new DeviceAuthStore(path);
		expect(restarted.authenticate(paired.credential)).toEqual(paired.device);
		expect(restarted.listDevices()).toEqual([paired.device]);
		expect(restarted.revokeDevice(paired.device.id)).toBe(true);
		expect(restarted.revokeDevice(paired.device.id)).toBe(false);
		expect(restarted.authenticate(paired.credential)).toBeNull();
		restarted.close();
	});

	test("sets restrictive permissions for newly created auth paths", () => {
		const directory = mkdtempSync(join(tmpdir(), "mica-auth-"));
		scratchDirectories.push(directory);
		const path = join(directory, "nested", "auth.sqlite");
		const store = new DeviceAuthStore(path);
		store.close();
		expect(statSync(join(directory, "nested")).mode & 0o077).toBe(0);
		expect(statSync(path).mode & 0o077).toBe(0);
	});

	test("rejects an unknown schema version without changing it", () => {
		const path = authPath();
		const directory = join(path, "..");
		rmSync(directory, { recursive: true, force: true });
		const parent = join(directory, "..", "schema");
		const dbPath = join(parent, "auth.sqlite");
		mkdirSync(parent, { recursive: true });
		const db = new Database(dbPath);
		db.exec("PRAGMA user_version = 99");
		db.close();
		expect(() => new DeviceAuthStore(dbPath)).toThrow(/schema version: 99/);
		const check = new Database(dbPath);
		expect(
			(check.query("PRAGMA user_version").get() as { user_version: number }).user_version,
		).toBe(99);
		check.close();
	});

	test("enough wrong codes spend a pending code", () => {
		const store = new DeviceAuthStore(authPath());
		store.createPairingCode();
		// Nine wrong codes leave it alive. The tenth ends it.
		for (let attempt = 0; attempt < 10; attempt += 1) {
			expect(store.pair({ code: "00000000", deviceName: "Guesser" })).toEqual({
				ok: false,
				code: "invalid_pairing_code",
			});
		}
		expect(store.pair({ code: "00000000", deviceName: "Guesser" })).toEqual({
			ok: false,
			code: "pairing_unavailable",
		});
		expect(store.listDevices()).toEqual([]);
		store.close();
	});

	test("the right code still works while the count is short of the cap", () => {
		const store = new DeviceAuthStore(authPath());
		const pairing = store.createPairingCode();
		for (let attempt = 0; attempt < 9; attempt += 1) {
			store.pair({ code: "00000000", deviceName: "Guesser" });
		}
		const paired = store.pair({ code: pairing.code, deviceName: "Laptop" });
		expect(paired.ok).toBe(true);
		store.close();
	});

	test("a new code starts its own count", () => {
		const store = new DeviceAuthStore(authPath());
		store.createPairingCode();
		for (let attempt = 0; attempt < 9; attempt += 1) {
			store.pair({ code: "00000000", deviceName: "Guesser" });
		}
		const second = store.createPairingCode();
		// The nine tries above belonged to the code that this one replaced.
		expect(store.pair({ code: "00000000", deviceName: "Guesser" })).toEqual({
			ok: false,
			code: "invalid_pairing_code",
		});
		expect(store.pair({ code: second.code, deviceName: "Laptop" }).ok).toBe(true);
		store.close();
	});

	test("an older database keeps its paired devices", () => {
		const path = authPath();
		mkdirSync(join(path, ".."), { recursive: true });
		const secret = "notasecretreally";
		const db = new Database(path);
		db.exec(`
			CREATE TABLE devices (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				token_hash TEXT NOT NULL UNIQUE,
				created_at INTEGER NOT NULL
			);
			CREATE TABLE pairing_codes (
				code_hash TEXT PRIMARY KEY,
				expires_at INTEGER NOT NULL
			);
			PRAGMA user_version = 1;
		`);
		db.query("INSERT INTO devices (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)").run(
			"nas",
			"Old laptop",
			createHash("sha256").update(secret, "utf8").digest("hex"),
			1_700_000_000_000,
		);
		db.close();

		const store = new DeviceAuthStore(path);
		expect(store.authenticate(`pch_nas_${secret}`)).toEqual({
			id: "nas",
			name: "Old laptop",
			createdAt: 1_700_000_000_000,
		});
		// The replaced table has to be the new shape, so pairing must still work.
		const pairing = store.createPairingCode();
		expect(store.pair({ code: pairing.code, deviceName: "New laptop" }).ok).toBe(true);
		store.close();

		const check = new Database(path);
		expect(
			(check.query("PRAGMA user_version").get() as { user_version: number }).user_version,
		).toBe(4);
		check.close();
	});

	test("pairing a device again keeps its id and ends its old credential", () => {
		const store = new DeviceAuthStore(authPath());
		const first = store.pair({ code: store.createPairingCode().code, deviceName: "PC" });
		if (!first.ok) throw new Error("pairing failed");
		const again = store.pair({
			code: store.createPairingCode(first.device.id).code,
			deviceName: "PC, new app",
		});
		if (!again.ok) throw new Error("pairing failed");
		expect(again.device).toEqual({ ...first.device, name: "PC, new app" });
		expect(store.listDevices()).toEqual([again.device]);
		expect(store.authenticate(first.credential)).toBeNull();
		expect(store.authenticate(again.credential)?.id).toBe(first.device.id);

		// Revoked before the code was used: an ordinary new device.
		const { code } = store.createPairingCode(first.device.id);
		store.revokeDevice(first.device.id);
		const fresh = store.pair({ code, deviceName: "PC" });
		expect(fresh.ok && fresh.device.id !== first.device.id).toBe(true);
		expect(() => store.createPairingCode(first.device.id)).toThrow(/no longer paired/);
		store.close();
	});

	test("stamps real authentication, throttles writes, and leaves rechecks unchanged", async () => {
		const path = authPath();
		const store = new DeviceAuthStore(path);
		const paired = store.pair({ code: store.createPairingCode().code, deviceName: "Laptop" });
		expect(paired.ok).toBe(true);
		if (!paired.ok) return;
		const start = Date.now();
		try {
			expect(store.authenticate(paired.credential)?.lastSeenAt).toBeUndefined();
			expect(store.authenticate(`${paired.credential}wrong`, true)).toBeNull();
			setSystemTime(start);
			expect(store.authenticate(paired.credential, true)?.lastSeenAt).toBe(start);
			setSystemTime(start + 60_000);
			expect(store.authenticate(paired.credential, true)?.lastSeenAt).toBe(start);
			setSystemTime(start + 300_000);
			expect(store.authenticate(paired.credential)?.lastSeenAt).toBe(start);
			expect(store.authenticate(paired.credential, true)?.lastSeenAt).toBe(start + 300_000);
		} finally {
			setSystemTime();
		}
		await store.saved();
		store.close();
		const reopened = new DeviceAuthStore(path);
		expect(reopened.listDevices()[0]?.lastSeenAt).toBe(start + 300_000);
		reopened.close();
	});

	test("a device limited to its machine is known on the socket alone, until it is paired again", () => {
		const path = authPath();
		const store = new DeviceAuthStore(path);
		const pair = (deviceId?: string) => {
			const paired = store.pair({
				code: store.createPairingCode(deviceId).code,
				deviceName: "VM",
			});
			if (!paired.ok) throw new Error(paired.code);
			return paired;
		};
		const [vm, other] = [pair(), pair()];
		store.limitToPc(vm.device.id);
		store.limitToPc(vm.device.id);

		const reopened = new DeviceAuthStore(path);
		expect(reopened.authenticate(vm.credential)).toBeNull();
		expect(reopened.authenticateSocket(vm.credential)).toEqual({ ...vm.device, pcOnly: true });
		expect(reopened.authenticate(other.credential)).toEqual(other.device);
		expect(reopened.listDevices()).toEqual([{ ...vm.device, pcOnly: true }, other.device]);
		reopened.close();

		const again = pair(vm.device.id);
		expect(store.authenticateSocket(vm.credential)).toBeNull();
		expect(store.authenticate(again.credential)).toEqual(again.device);
		store.close();
	});

	test("the runner of an app is limited at once, offers the app's PC and goes with the app", () => {
		const path = authPath();
		const store = new DeviceAuthStore(path);
		const pair = (code: string, deviceName = "Desktop") => {
			const paired = store.pair({ code, deviceName });
			if (!paired.ok) throw new Error(paired.code);
			return paired;
		};
		const app = pair(store.createPairingCode().code);
		const runner = pair(store.createRunnerPairingCode(app.device.id).code);
		expect(runner.device.id).not.toBe(app.device.id);
		expect(store.authenticate(runner.credential)).toBeNull();
		expect(store.authenticate(app.credential)?.pcOnly).toBeUndefined();
		expect(store.pcOf(runner.device)).toEqual({ id: app.device.id, name: "Desktop" });
		expect(store.pcOf(app.device).id).toBe(app.device.id);
		expect(store.listDevices()).toEqual([app.device]);

		const again = pair(store.createRunnerPairingCode(app.device.id).code);
		expect(again.device.id).toBe(runner.device.id);
		expect(store.authenticateSocket(runner.credential)).toBeNull();
		expect(store.authenticate(again.credential)).toBeNull();
		expect(store.authenticateSocket(again.credential)?.pcOnly).toBe(true);

		// A code that another one replaced takes its link along.
		store.createRunnerPairingCode(app.device.id);
		const other = pair(store.createPairingCode().code, "Laptop");
		expect(store.pcOf(other.device).id).toBe(other.device.id);
		expect(store.authenticate(other.credential)).toEqual(other.device);

		store.revokeDevice(app.device.id);
		expect(store.authenticateSocket(again.credential)).toBeNull();
		expect(store.listDevices()).toEqual([other.device]);
		store.close();
	});

	test("keeps a last-seen time recorded in the database by an older version", () => {
		const path = authPath();
		const store = new DeviceAuthStore(path);
		const paired = store.pair({ code: store.createPairingCode().code, deviceName: "Laptop" });
		if (!paired.ok) throw new Error("pairing failed");
		const db = new Database(path);
		db.query("UPDATE devices SET last_seen_at = 1234").run();
		db.close();
		expect(store.listDevices()[0]?.lastSeenAt).toBe(1234);
		store.close();
	});

	test("migrates a version 2 database without losing paired devices", async () => {
		const path = authPath();
		const store = new DeviceAuthStore(path);
		const paired = store.pair({ code: store.createPairingCode().code, deviceName: "Old laptop" });
		expect(paired.ok).toBe(true);
		if (!paired.ok) return;
		store.close();
		const db = new Database(path);
		db.exec(
			`ALTER TABLE devices DROP COLUMN last_seen_at;
			ALTER TABLE pairing_codes DROP COLUMN device_id;
			PRAGMA user_version = 2;`,
		);
		db.close();
		const migrated = new DeviceAuthStore(path);
		expect(migrated.listDevices()).toEqual([paired.device]);
		expect(migrated.authenticate(paired.credential, true)?.lastSeenAt).toBeNumber();
		await migrated.saved();
		migrated.close();
	});
});
