import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listSignIns, readSignIns, removeSignIn, saveSignIn } from "./sign-ins.ts";

const EXPORT = {
	origin: "https://app.example.com",
	localStorage: [{ name: "theme", value: "dark" }],
	indexedDB: [
		{
			name: "firebaseLocalStorageDb",
			version: 1,
			stores: [
				{
					name: "firebaseLocalStorage",
					keyPath: "fbase_key",
					autoIncrement: false,
					indexes: [],
					records: [{ value: { fbase_key: "firebase:authUser:key", value: { uid: "u" } } }],
				},
			],
		},
	],
};

async function storePath(): Promise<string> {
	return join(await mkdtemp(join(tmpdir(), "mica-sign-ins-")), "browser-auth.json");
}

describe("browser sign-ins", () => {
	test("an export is filed under the chosen origin, privately", async () => {
		const path = await storePath();

		const listed = await saveSignIn(path, "http://localhost:3000/inbox", JSON.stringify(EXPORT));

		expect(listed).toEqual([{ origin: "http://localhost:3000" }]);
		const state = await readSignIns(path);
		expect(state.origins).toEqual([{ ...EXPORT, origin: "http://localhost:3000" }]);
		expect((await stat(path)).mode & 0o777).toBe(0o600);
	});

	test("saving an origin again replaces it and keeps the others", async () => {
		const path = await storePath();
		const other = {
			cookies: [{ name: "c" }],
			origins: [{ origin: "https://a.test", localStorage: [] }],
		};
		await writeFile(path, JSON.stringify(other));

		await saveSignIn(path, "http://localhost:3000", JSON.stringify(EXPORT));
		await saveSignIn(
			path,
			"http://localhost:3000",
			JSON.stringify({ ...EXPORT, localStorage: [] }),
		);

		const state = await readSignIns(path);
		expect(state.cookies).toEqual(other.cookies);
		expect(state.origins.map((item) => item.origin)).toEqual([
			"https://a.test",
			"http://localhost:3000",
		]);
		expect(state.origins[1]?.localStorage).toEqual([]);
	});

	test("anything but an export is refused and leaves the file alone", async () => {
		const path = await storePath();
		await saveSignIn(path, "http://localhost:3000", JSON.stringify(EXPORT));
		const before = await readFile(path, "utf8");

		await expect(saveSignIn(path, "http://localhost:3001", "not json")).rejects.toThrow(
			"not a sign-in export",
		);
		await expect(saveSignIn(path, "http://localhost:3001", '{"cookies":[]}')).rejects.toThrow(
			"not a sign-in export",
		);
		expect(await readFile(path, "utf8")).toBe(before);
	});

	test("removing one leaves the rest, and a missing file lists nothing", async () => {
		const path = await storePath();
		expect(await listSignIns(path)).toEqual([]);
		await saveSignIn(path, "http://localhost:3000", JSON.stringify(EXPORT));
		await saveSignIn(path, "http://localhost:3001", JSON.stringify(EXPORT));

		expect(await removeSignIn(path, "http://localhost:3000")).toEqual([
			{ origin: "http://localhost:3001" },
		]);
	});
});
