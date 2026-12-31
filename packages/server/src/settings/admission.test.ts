import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdmissionSettingsSchema } from "@mica/protocol";
import { settingsSnapshot, validateSetting } from "./index.ts";
import { SettingsStore } from "./store.ts";

const directories: string[] = [];
afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
	);
});

test("admission settings round trip and clear to finite defaults", async () => {
	const directory = await mkdtemp(join(tmpdir(), "mica-admission-settings-"));
	directories.push(directory);
	const store = new SettingsStore({ agentDir: directory });
	expect(await store.admission()).toEqual({ maxConcurrentRequests: 4 });
	const settings = { maxConcurrentRequests: 1, rootTokenLimit: 100000, rootCostLimit: 2.5 };
	await store.write(store.globalPath(), "admission", validateSetting("admission", settings));
	expect(await store.admission()).toEqual(settings);
	const snapshot = await settingsSnapshot(store, directory);
	expect(snapshot.values.find((value) => value.key === "admission")?.effective).toEqual(settings);
	await store.write(store.globalPath(), "admission", validateSetting("admission", null));
	expect(await store.admission()).toEqual({ maxConcurrentRequests: 4 });
});

test("admission rejects invalid limits and unknown fields", () => {
	for (const settings of [
		{ maxConcurrentRequests: 0 },
		{ maxConcurrentRequests: 1.5 },
		{ maxConcurrentRequests: Infinity },
		{ rootTokenLimit: 0 },
		{ rootCostLimit: NaN },
		{ maxConcurrentRequests: 1, extra: true },
	]) {
		expect(AdmissionSettingsSchema.safeParse(settings).success).toBe(false);
		expect(() => validateSetting("admission", settings)).toThrow();
	}
});
