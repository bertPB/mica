/*
 * The sign-ins agents' browsers start with, kept as one Playwright storage state so a
 * new profile can be seeded from the file as it stands. Entries come from exports a
 * person makes in their own browser, where SSO and two-factor are already done.
 */
import { readFile } from "node:fs/promises";
import {
	type BrowserOriginState,
	BrowserOriginStateSchema,
	type BrowserSignIn,
	MicaError,
} from "@mica/protocol";
import type { BrowserContext } from "playwright-core";
import { writeFileAtomically } from "../settings/store.ts";

type StorageState = { cookies: unknown[]; origins: BrowserOriginState[] };

/** A missing or unreadable file holds no sign-ins; seeding already treats it that way. */
export async function readSignIns(path: string): Promise<StorageState> {
	const raw = await readFile(path, "utf8").catch(() => null);
	try {
		const state = raw === null ? null : (JSON.parse(raw) as Partial<StorageState>);
		return {
			cookies: Array.isArray(state?.cookies) ? state.cookies : [],
			origins: Array.isArray(state?.origins) ? state.origins : [],
		};
	} catch {
		return { cookies: [], origins: [] };
	}
}

function summary(state: StorageState): BrowserSignIn[] {
	return state.origins.map(({ origin }) => ({ origin }));
}

async function write(path: string, state: StorageState): Promise<BrowserSignIn[]> {
	await writeFileAtomically(path, JSON.stringify(state), 0o600);
	return summary(state);
}

export async function listSignIns(path: string): Promise<BrowserSignIn[]> {
	return summary(await readSignIns(path));
}

/**
 * Firebase keys its stored user by API key rather than host, so an export taken on a
 * deployed environment signs in a local dev server of the same tenant once it is filed
 * under the dev server's origin.
 */
export async function saveSignIn(
	path: string,
	origin: string,
	data: string,
): Promise<BrowserSignIn[]> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(data);
	} catch {
		throw new MicaError("invalid_request", "That is not a sign-in export. Copy it again.");
	}
	const result = BrowserOriginStateSchema.safeParse(parsed);
	if (!result.success) {
		throw new MicaError("invalid_request", "That is not a sign-in export. Copy it again.");
	}
	const target = new URL(origin).origin;
	const state = await readSignIns(path);
	const entry = { ...result.data, origin: target };
	return await write(path, {
		...state,
		origins: [...state.origins.filter((item) => item.origin !== target), entry],
	});
}

export async function removeSignIn(path: string, origin: string): Promise<BrowserSignIn[]> {
	const state = await readSignIns(path);
	return await write(path, {
		...state,
		origins: state.origins.filter((item) => item.origin !== origin),
	});
}

/**
 * Write the saved sign-ins into a running browser without touching anything else in
 * it. `setStorageState` would clear every cookie and every other site's storage, which
 * on a session's live browser means signing it out of whatever the person or the
 * agent signed in to since.
 */
export async function restoreSignIns(context: BrowserContext, path: string): Promise<string[]> {
	const { origins } = await readSignIns(path);
	if (!origins.length) return [];
	const page = await context.newPage();
	try {
		// An empty document on each origin is all the write needs; the site itself never loads.
		await page.route("**/*", (route) =>
			route.fulfill({ contentType: "text/html", body: "<html></html>" }),
		);
		for (const state of origins) {
			await page.goto(state.origin);
			await page.evaluate(writeOrigin, state);
		}
	} finally {
		await page.close().catch(() => undefined);
	}
	return origins.map(({ origin }) => origin);
}

/* Runs in the page. Records are put over what is there; nothing is deleted. */
async function writeOrigin(state: BrowserOriginState): Promise<void> {
	const settle = <T>(request: IDBRequest<T>) =>
		new Promise<T>((resolve, reject) => {
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});
	for (const { name, value } of state.localStorage) localStorage.setItem(name, value);
	for (const info of state.indexedDB ?? []) {
		/*
		 * The app opens its database at a fixed version, so the saved one is kept. A
		 * database already past it is written as it stands, without stores it lacks.
		 */
		const open = indexedDB.open(info.name, info.version);
		// Waiting on an open tab to let go would hold the tool call until its deadline.
		const blocked = new Promise<never>((_, reject) => {
			open.onblocked = () =>
				reject(
					new Error(
						`${info.name} is open at an older version in another tab of ${state.origin}; close that tab and call restoreSignIns() again`,
					),
				);
		});
		open.onupgradeneeded = () => {
			for (const store of info.stores) {
				if (open.result.objectStoreNames.contains(store.name)) continue;
				const created = open.result.createObjectStore(store.name, {
					keyPath: store.keyPathArray ?? store.keyPath ?? null,
					autoIncrement: store.autoIncrement,
				});
				for (const index of store.indexes) {
					created.createIndex(index.name, index.keyPathArray ?? index.keyPath ?? "", {
						unique: index.unique,
						multiEntry: index.multiEntry,
					});
				}
			}
		};
		const db = await Promise.race([settle(open), blocked]).catch((error: unknown) => {
			if ((error as DOMException | null)?.name !== "VersionError") throw error;
			return settle(indexedDB.open(info.name));
		});
		const stores = info.stores.filter((store) => db.objectStoreNames.contains(store.name));
		if (stores.length) {
			const transaction = db.transaction(
				stores.map((store) => store.name),
				"readwrite",
			);
			for (const store of stores) {
				const target = transaction.objectStore(store.name);
				for (const record of store.records) {
					if (target.keyPath === null) target.put(record.value, record.key as IDBValidKey);
					else target.put(record.value);
				}
			}
			await new Promise<void>((resolve, reject) => {
				transaction.oncomplete = () => resolve();
				transaction.onerror = () => reject(transaction.error);
			});
		}
		db.close();
	}
}
