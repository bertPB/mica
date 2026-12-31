/**
 * The file panel's state, kept out of the app store.
 *
 * `store.ts` is already 900 lines holding eighteen keyed slices; the panel adds
 * directory children, expansion, selection, content and per-path errors on top of that.
 * OpenChamber runs 45 stores, one per concern — mica having exactly one is the
 * anomaly, not a convention worth extending.
 *
 * This store reads the app store for the client and the selected session, and never the
 * other way round. The chat does not know the panel exists.
 */
import type { FileContent, FileEntry, FileStat } from "@mica/protocol";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { useStore } from "../store.ts";
import { CommandError } from "./client.ts";
import { hasChanged } from "./file-freshness.ts";
import { artifactPath, type LineRange } from "./file-links.ts";
import { safeStorage } from "./safe-storage.ts";

/** Roots remembered across reloads, oldest dropped first. */
export const MAX_ROOTS = 20;
/** Ad-hoc roots stay bounded so repeated outside-file links cannot fill the panel. */
export const MAX_ADHOC_ROOTS = 8;
/** Unfolded folders per root. Capped because this is written to disk. */
export const MAX_EXPANDED = 500;
/** Longer than any real path; a defence against a corrupted store, not a real limit. */
export const MAX_PATH_LENGTH = 4096;

/** What is remembered about one root, across reloads. */
export type RootState = {
	selectedPath: string | null;
	expandedPaths: string[];
	/** For evicting the least recently used root. */
	touchedAt: number;
};

type ByRoot = Record<string, RootState>;

const blank = (now: number): RootState => ({
	selectedPath: null,
	expandedPaths: [],
	touchedAt: now,
});

/**
 * Keep the map within its cap, dropping whichever root was touched longest ago.
 *
 * Applied on every write rather than on a timer, so the stored size cannot drift above
 * the cap between sessions.
 */
function evict(byRoot: ByRoot): ByRoot {
	const keys = Object.keys(byRoot);
	if (keys.length <= MAX_ROOTS) return byRoot;

	const ordered = keys.sort((a, b) => (byRoot[b]?.touchedAt ?? 0) - (byRoot[a]?.touchedAt ?? 0));
	const kept: ByRoot = {};
	for (const key of ordered.slice(0, MAX_ROOTS)) {
		const held = byRoot[key];
		if (held) kept[key] = held;
	}
	return kept;
}

const tooLong = (path: string): boolean => path.length > MAX_PATH_LENGTH;

/** Remember that a folder is unfolded. */
export function expandIn(byRoot: ByRoot, root: string, path: string, now: number): ByRoot {
	if (tooLong(path)) return byRoot;
	const held = byRoot[root] ?? blank(now);
	if (held.expandedPaths.includes(path)) {
		return evict({ ...byRoot, [root]: { ...held, touchedAt: now } });
	}

	// Oldest first, so slicing from the front drops what was unfolded longest ago.
	const expandedPaths = [...held.expandedPaths, path].slice(-MAX_EXPANDED);
	return evict({ ...byRoot, [root]: { ...held, expandedPaths, touchedAt: now } });
}

/** Forget that a folder is unfolded. */
export function collapseIn(byRoot: ByRoot, root: string, path: string): ByRoot {
	const held = byRoot[root];
	if (!held) return byRoot;
	return {
		...byRoot,
		[root]: { ...held, expandedPaths: held.expandedPaths.filter((held) => held !== path) },
	};
}

/** Remember which file is open for a root. */
export function selectIn(byRoot: ByRoot, root: string, path: string | null, now: number): ByRoot {
	if (path !== null && tooLong(path)) return byRoot;
	const held = byRoot[root] ?? blank(now);
	return evict({ ...byRoot, [root]: { ...held, selectedPath: path, touchedAt: now } });
}

const parentOf = (path: string): string => {
	const slash = path.lastIndexOf("/");
	return slash < 0 ? "" : path.slice(0, slash) || "/";
};

const containsPath = (root: string, path: string): boolean =>
	root === path || (root === "/" ? path.startsWith("/") : path.startsWith(`${root}/`));
const withoutPaths = <T>(values: Record<string, T>, root: string): Record<string, T> =>
	Object.fromEntries(Object.entries(values).filter(([path]) => !containsPath(root, path)));

/**
 * Add the directory of an outside file as a temporary tree root.
 *
 * Server roots are stable. Ad-hoc roots are not, so nested rows and old rows can be
 * removed without losing a server row or the file that is open.
 */
export function addAdhocRoot(
	roots: FileRootRef[],
	filePath: string,
	artifactsRoot: string | null,
	activeRoot: string | null,
): FileRootRef[] {
	const path = parentOf(filePath);
	if (roots.some((root) => root.path === path)) return roots;

	const kept = roots.filter(
		(root) => !(root.adhoc && root.path !== activeRoot && containsPath(path, root.path)),
	);
	const next = [...kept, { label: path === artifactsRoot ? "artifacts" : path, path, adhoc: true }];

	while (next.filter((root) => root.adhoc).length > MAX_ADHOC_ROOTS) {
		const oldest = next.findIndex((root) => root.adhoc && root.path !== activeRoot);
		if (oldest < 0) break;
		next.splice(oldest, 1);
	}
	return next;
}

/** One of a session's roots. */
export type FileRootRef = { label: string; path: string; adhoc?: boolean };

const isRepoRoot = (root: FileRootRef) => root.label === "repo" && !root.adhoc;

/** Whether the artifacts root contains the saved execution plan. */
export function hasSavedPlanFile(entries: readonly FileEntry[] | undefined): boolean {
	return entries?.some((entry) => entry.kind === "file" && entry.name === "PLAN.md") ?? false;
}

type FilesState = {
	panelOpen: boolean;
	/** Persisted. Everything below is a cache of what is on disk and is not. */
	byRoot: ByRoot;
	roots: FileRootRef[];
	/** The artifacts directory, even when it does not exist yet. */
	artifactsRoot: string | null;
	/** Directory contents, keyed by directory path. */
	children: Record<string, FileEntry[]>;
	/** The open file's contents, keyed by path. */
	content: Record<string, FileContent>;
	/** The open file's last-seen size and mtime, for the freshness poll. */
	stats: Record<string, FileStat>;
	/** Per-path failures, so one bad directory does not blank the tree. */
	errors: Record<string, string>;
	/** Which root the open file belongs to. */
	activeRoot: string | null;
	/** The lines the last opened link named. A new object asks the viewer to go there again. */
	jump: (LineRange & { path: string }) | null;
	/**
	 * The session everything below `byRoot` was read from.
	 *
	 * Held so a session switch can drop it. Cached content, stats and listings belong to
	 * one session and mean nothing in another.
	 */
	loadedFor: string | null;
	/**
	 * A failure that belongs to no particular path. The roots could not be read, or a
	 * click named a file that was not in the roots. Keep this apart from `errors`, which
	 * is keyed by path and would have nowhere to show this.
	 */
	rootsError: string | null;
	/**
	 * When each open file was last reloaded because it changed underneath.
	 *
	 * Held so the panel can acknowledge it. OpenChamber reloads silently, which is safe
	 * there because its dirty-check protects unsaved edits; read-only means there is
	 * nothing to protect. The difference is *who* changed it — here it is usually the
	 * agent, and that is information rather than noise.
	 */
	updatedAt: Record<string, number>;
	/**
	 * A reference waiting to be picked up by the composer.
	 *
	 * Handed over rather than pushed, so the panel does not need a reference to the
	 * composer and the composer does not need to watch the panel. The same shape the
	 * chat already uses for a restored branch draft.
	 */
	pendingReference: string | null;
};

type FilesActions = {
	openPanel: () => void;
	closePanel: () => void;
	loadRoots: () => Promise<void>;
	/**
	 * Drop everything read for a session, for when there is no session at all.
	 *
	 * `loadRoots` already clears on a *switch*, but it cannot run when nothing is
	 * selected — so after deleting the open session the panel would keep showing
	 * the tree of files that no longer exist, which is stale data wearing the clothes of
	 * live data.
	 */
	forgetSession: () => void;
	/** Drop all cached file state when the authenticated server profile changes. */
	forgetConnection: (revision: number) => void;
	toggleDirectory: (root: string, path: string, requestToken?: number) => Promise<void>;
	openFile: (path: string, lines?: LineRange) => Promise<void>;
	/** Re-read the open file. Used by the freshness poll when it notices a change. */
	reloadOpenFile: () => Promise<void>;
	/** Stat the open file and reload it if it changed. Called by the freshness poll. */
	checkOpenFile: () => Promise<void>;
	/** Re-list every unfolded directory, so files appearing from outside show up. */
	refreshExpanded: () => Promise<void>;
	/** Upload one file into the selected session's project directory. */
	uploadFile: (
		sessionId: string,
		file: Blob,
		name: string,
		overwrite?: boolean,
	) => Promise<FileEntry>;
	/** Offer a file's reference to the composer. */
	sendToComposer: (path: string) => void;
	insertReference: (text: string) => void;
	/** Take it, once. Returns null when there is nothing waiting. */
	consumePendingReference: () => string | null;
};

export type FilesStore = FilesState & FilesActions;

const now = (): number => Date.now();

const DELETED_FILE = "This file was deleted.";
const isNotFound = (error: unknown): boolean =>
	error instanceof CommandError && error.protocolError.code === "session_not_found";

/** What the viewer says about a file that could not be read. */
export const fileFailure = (error: unknown): string =>
	isNotFound(error) ? DELETED_FILE : error instanceof Error ? error.message : String(error);

/** Clears the listed folder's error and revives deleted entries that are back, keeping the same object when nothing changed so a heartbeat refresh does not re-render. */
function listingErrors(errors: Record<string, string>, path: string, entries: FileEntry[]) {
	const stale = [
		path,
		...entries.filter((entry) => errors[entry.path] === DELETED_FILE).map((entry) => entry.path),
	];
	if (!stale.some((key) => key in errors)) return errors;
	const next = { ...errors };
	for (const key of stale) delete next[key];
	return next;
}

function missingDirectory(state: FilesStore, path: string): Partial<FilesStore> {
	return {
		errors: { ...state.errors, [path]: DELETED_FILE },
		children: withoutPaths(state.children, path),
		byRoot: Object.fromEntries(
			Object.entries(state.byRoot).map(([root, held]) => [
				root,
				{ ...held, expandedPaths: held.expandedPaths.filter((dir) => !containsPath(path, dir)) },
			]),
		),
	};
}

/**
 * Whether two listings describe the same directory contents.
 *
 * Compared by what is rendered — name, kind, and the size and mtime the freshness rule
 * uses — rather than deeply, because that is everything a row draws from.
 */
function sameEntries(previous: FileEntry[] | undefined, next: FileEntry[]): boolean {
	if (!previous || previous.length !== next.length) return false;
	return previous.every((entry, index) => {
		const other = next[index];
		return (
			other !== undefined &&
			entry.path === other.path &&
			entry.kind === other.kind &&
			entry.size === other.size &&
			entry.modifiedAt === other.modifiedAt
		);
	});
}

/** Which of a session's roots contains this path, for keying persisted state. */
function rootFor(roots: FileRootRef[], path: string): string | null {
	const match = roots.find(
		(root) =>
			path === root.path ||
			(root.path === "/" ? path.startsWith("/") : path.startsWith(`${root.path}/`)),
	);
	return match?.path ?? null;
}
const fileRequest = (sessionId = useStore.getState().selectedSessionId) => {
	const { client, connectionRevision, sessions } = useStore.getState();
	const cwd = sessions.find((session) => session.id === sessionId)?.cwd;
	return {
		client,
		selectedSessionId: sessionId,
		isCurrent: () => {
			const app = useStore.getState();
			return (
				app.client === client &&
				app.selectedSessionId === sessionId &&
				app.connectionRevision === connectionRevision &&
				app.sessions.find((session) => session.id === sessionId)?.cwd === cwd
			);
		},
	};
};
let loadRootsToken = 0;

export const useFilesStore = create<FilesStore>()(
	// The last type param pins what partialize is allowed to return. Left to infer,
	// it defaults to the whole store, and then rejects the smaller shape below.
	persist<FilesStore, [], [], { byRoot: ByRoot }>(
		(set, get) => ({
			panelOpen: false,
			byRoot: {},
			roots: [],
			artifactsRoot: null,
			children: {},
			content: {},
			stats: {},
			errors: {},
			activeRoot: null,
			jump: null,
			loadedFor: null,
			rootsError: null,
			updatedAt: {},
			pendingReference: null,

			openPanel: () => {
				set({ panelOpen: true });
				void get().loadRoots();
			},

			closePanel: () => set({ panelOpen: false }),

			forgetSession: () =>
				set({
					loadedFor: null,
					roots: [],
					artifactsRoot: null,
					activeRoot: null,
					children: {},
					content: {},
					stats: {},
					updatedAt: {},
					errors: {},
					rootsError: null,
					pendingReference: null,
				}),

			forgetConnection: (revision) => {
				if (useStore.getState().connectionRevision !== revision) return;
				set({
					byRoot: {},
					roots: [],
					artifactsRoot: null,
					children: {},
					content: {},
					stats: {},
					errors: {},
					activeRoot: null,
					loadedFor: null,
					rootsError: null,
					updatedAt: {},
					pendingReference: null,
				});
			},

			loadRoots: async () => {
				const { client, selectedSessionId, isCurrent } = fileRequest();
				if (!client || !selectedSessionId) return;
				const requestToken = ++loadRootsToken;

				/*
				 * Everything cached belongs to whichever session it was read from.
				 *
				 * Without this, switching sessions left `activeRoot` pointing at the old
				 * session's repo: the viewer kept rendering a file the new session cannot
				 * reach, and two seconds later the freshness poll asked about it and was
				 * correctly refused — turning a security refusal into ordinary UI noise,
				 * which is exactly what makes a real one unnoticeable.
				 *
				 * `byRoot` survives, because it is keyed by root and is the thing worth
				 * remembering: going back to a session should find its folders as they
				 * were left.
				 */
				if (selectedSessionId !== get().loadedFor) {
					set({
						loadedFor: selectedSessionId,
						roots: [],
						artifactsRoot: null,
						activeRoot: null,
						children: {},
						content: {},
						stats: {},
						updatedAt: {},
						errors: {},
					});
				}

				try {
					const result = await client.send<{ roots: FileRootRef[]; artifactsRoot: string }>({
						command: "listFiles",
						sessionId: selectedSessionId,
					});
					if (!isCurrent() || requestToken !== loadRootsToken) return;
					set((state) => {
						const serverPaths = new Set(result.roots.map((root) => root.path));
						const adhoc = state.roots.filter(
							(root) => root.adhoc === true && !serverPaths.has(root.path),
						);
						return {
							roots: [...result.roots, ...adhoc],
							artifactsRoot: result.artifactsRoot,
							rootsError: null,
						};
					});
					// Load each server root's top level so the panel is never empty on open.
					for (const root of result.roots) {
						if (!isCurrent() || requestToken !== loadRootsToken) return;
						await get().toggleDirectory(root.path, root.path, requestToken);
					}
					/*
					 * The server always returns this path, even when the directory does not
					 * exist yet. Probe it after the normal roots so a plan created between
					 * two calls becomes visible without requiring a session switch.
					 */
					if (!result.roots.some((root) => root.path === result.artifactsRoot)) {
						try {
							const listing = await client.send<{ listing: { entries: FileEntry[] } }>({
								command: "listFiles",
								sessionId: selectedSessionId,
								path: result.artifactsRoot,
							});
							if (!isCurrent() || requestToken !== loadRootsToken) return;
							if (listing.listing.entries.length === 0) {
								set((state) => ({
									roots: state.roots.filter(
										(root) => !containsPath(result.artifactsRoot, root.path),
									),
									children: withoutPaths(state.children, result.artifactsRoot),
									content: withoutPaths(state.content, result.artifactsRoot),
									stats: withoutPaths(state.stats, result.artifactsRoot),
									errors: withoutPaths(state.errors, result.artifactsRoot),
									updatedAt: withoutPaths(state.updatedAt, result.artifactsRoot),
									activeRoot:
										state.activeRoot && containsPath(result.artifactsRoot, state.activeRoot)
											? null
											: state.activeRoot,
								}));
								return;
							}
							set((state) => {
								const roots = state.roots.some((root) => root.path === result.artifactsRoot)
									? state.roots
									: [...state.roots, { label: "artifacts", path: result.artifactsRoot }];
								const errors = { ...state.errors };
								delete errors[result.artifactsRoot];
								return {
									roots,
									children: { ...state.children, [result.artifactsRoot]: listing.listing.entries },
									errors,
								};
							});
						} catch {
							// A missing artifacts directory is normal before the first plan is saved.
						}
					}
				} catch (error) {
					if (!isCurrent() || requestToken !== loadRootsToken) return;
					/*
					 * Its own field rather than a key in `errors`.
					 *
					 * `errors` is keyed by path and read by the tree and the viewer; a
					 * failure to learn the roots has no path to hang on, so writing it there
					 * meant it was recorded and never rendered — a blank panel saying
					 * nothing, which is fetch failure wearing the clothes of an empty result.
					 */
					set({ rootsError: error instanceof Error ? error.message : String(error) });
				}
			},

			toggleDirectory: async (root, path, requestToken) => {
				const held = get().byRoot[root];
				const isOpen = held?.expandedPaths.includes(path) === true;

				// A root's own level is always loaded; only nested folders fold away.
				if (isOpen && path !== root) {
					set((state) => ({ byRoot: collapseIn(state.byRoot, root, path) }));
					return;
				}

				set((state) => ({ byRoot: expandIn(state.byRoot, root, path, now()) }));

				const { client, selectedSessionId, isCurrent } = fileRequest();
				if (!client || !selectedSessionId) return;
				try {
					const result = await client.send<{ listing: { entries: FileEntry[] } }>({
						command: "listFiles",
						sessionId: selectedSessionId,
						path,
						...(get().roots.some((entry) => entry.path === root && isRepoRoot(entry))
							? { scope: "repo-tree" }
							: {}),
					});
					if (!isCurrent() || (requestToken !== undefined && requestToken !== loadRootsToken))
						return;
					set((state) => {
						const errors = listingErrors(state.errors, path, result.listing.entries);
						return { children: { ...state.children, [path]: result.listing.entries }, errors };
					});
				} catch (error) {
					if (!isCurrent() || (requestToken !== undefined && requestToken !== loadRootsToken))
						return;
					if (isNotFound(error)) {
						set((state) => missingDirectory(state, path));
						return;
					}
					// Inline against that folder. The rest of the tree stays usable.
					set((state) => ({
						errors: {
							...state.errors,
							[path]: error instanceof Error ? error.message : String(error),
						},
					}));
				}
			},
			openFile: async (reference, lines) => {
				let path = reference;
				if (reference.startsWith("local://")) {
					const artifactsRoot = get().artifactsRoot;
					const resolved = artifactsRoot ? artifactPath(reference, artifactsRoot) : null;
					if (!resolved) {
						set({ panelOpen: true, rootsError: `Could not resolve ${reference}` });
						return;
					}
					path = resolved;
				}
				set({ jump: lines ? { ...lines, path } : null });

				const state = get();
				const root = rootFor(state.roots, path);
				if (!root) {
					// A conversation whose checkout is gone has loaded and still has no roots.
					if (state.artifactsRoot === null) {
						set({
							panelOpen: true,
							rootsError: "Still finding this session's files — try again in a moment.",
						});
						return;
					}

					const roots = addAdhocRoot(state.roots, path, state.artifactsRoot, state.activeRoot);
					const adhocRoot = rootFor(roots, path);
					if (!adhocRoot) {
						set({ panelOpen: true, rootsError: `Could not open ${path}` });
						return;
					}

					set((current) => ({
						panelOpen: true,
						roots,
						activeRoot: adhocRoot,
						rootsError: null,
						byRoot: selectIn(current.byRoot, adhocRoot, path, now()),
					}));
					await get().toggleDirectory(adhocRoot, adhocRoot);
					await get().reloadOpenFile();
					return;
				}

				set((current) => ({
					panelOpen: true,
					activeRoot: root,
					rootsError: null,
					byRoot: selectIn(current.byRoot, root, path, now()),
				}));
				await get().reloadOpenFile();
			},

			reloadOpenFile: async () => {
				const { activeRoot, byRoot } = get();
				const path = activeRoot ? byRoot[activeRoot]?.selectedPath : null;
				if (!path) return;

				const { client, selectedSessionId, isCurrent } = fileRequest();
				if (!client || !selectedSessionId) return;
				try {
					const content = await client.send<FileContent>({
						command: "readFile",
						sessionId: selectedSessionId,
						path,
					});
					if (!isCurrent()) return;
					set((state) => {
						const errors = { ...state.errors };
						delete errors[path];
						return {
							content: { ...state.content, [path]: content },
							stats: {
								...state.stats,
								[path]: { path, size: content.size, modifiedAt: content.modifiedAt },
							},
							errors,
						};
					});
				} catch (error) {
					if (!isCurrent()) return;
					set((state) => ({ errors: { ...state.errors, [path]: fileFailure(error) } }));
				}
			},
			checkOpenFile: async () => {
				const { activeRoot, byRoot, stats } = get();
				const path = activeRoot ? byRoot[activeRoot]?.selectedPath : null;
				if (!path || get().errors[path] === DELETED_FILE) return;

				const { client, selectedSessionId, isCurrent } = fileRequest();
				if (!client || !selectedSessionId) return;

				try {
					const latest = await client.send<FileStat>({
						command: "statFile",
						sessionId: selectedSessionId,
						path,
					});
					if (!isCurrent()) return;
					// A file whose first read failed has no reading to compare against, so
					// it is read now that it answers, rather than left loading.
					if (!get().content[path]) {
						await get().reloadOpenFile();
						return;
					}
					if (!hasChanged(stats[path], latest)) return;

					await get().reloadOpenFile();
					if (!isCurrent()) return;
					set((state) => ({ updatedAt: { ...state.updatedAt, [path]: Date.now() } }));
				} catch (error) {
					if (!isCurrent()) return;
					set((state) => ({ errors: { ...state.errors, [path]: fileFailure(error) } }));
				}
			},
			refreshExpanded: async () => {
				const { byRoot, roots } = get();
				const { client, selectedSessionId, isCurrent } = fileRequest();
				if (!client || !selectedSessionId) return;

				/*
				 * This session's roots, and only what is unfolded beneath them.
				 *
				 * `byRoot` is persisted and every session contributes its own artifacts key,
				 * so iterating all of it meant re-listing directories from every session ever
				 * opened — each one a command the server refuses, every eight seconds, with
				 * the failure swallowed. Scoped to the roots actually on screen.
				 */
				const directories = new Map<string, boolean>();
				for (const root of roots) {
					if (get().errors[root.path] === DELETED_FILE) continue;
					for (const path of [root.path, ...(byRoot[root.path]?.expandedPaths ?? [])]) {
						directories.set(path, isRepoRoot(root) || directories.get(path) === true);
					}
				}

				await Promise.all(
					[...directories].map(async ([path, repoTree]) => {
						try {
							const result = await client.send<{ listing: { entries: FileEntry[] } }>({
								command: "listFiles",
								sessionId: selectedSessionId,
								path,
								...(repoTree ? { scope: "repo-tree" } : {}),
							});
							if (!isCurrent()) return;
							/*
							 * Only when it actually changed.
							 *
							 * A fresh array every eight seconds is a new reference, which re-renders
							 * the whole tree on a heartbeat whether or not anything moved.
							 */
							set((state) => {
								const errors = listingErrors(state.errors, path, result.listing.entries);
								const same = sameEntries(state.children[path], result.listing.entries);
								if (same && errors === state.errors) return state;
								return {
									children: same
										? state.children
										: { ...state.children, [path]: result.listing.entries },
									errors,
								};
							});
						} catch (error) {
							if (!isCurrent()) return;
							if (isNotFound(error)) set((state) => missingDirectory(state, path));
						}
					}),
				);
			},
			uploadFile: async (sessionId, file, name, overwrite = false) => {
				const { client, isCurrent } = fileRequest(sessionId);
				if (!client) throw new Error("not connected");
				const result = await client.uploadFile(sessionId, name, file, overwrite);
				if (!isCurrent()) return result;

				const parent = parentOf(result.path);
				try {
					const listing = await client.send<{ listing: { entries: FileEntry[] } }>({
						command: "listFiles",
						sessionId,
						path: parent,
					});
					if (!isCurrent()) return result;
					set((state) => ({
						children: { ...state.children, [parent]: listing.listing.entries },
					}));
				} catch {
					// The normal directory refresh will show the file when this request fails.
				}
				return result;
			},
			sendToComposer: (path: string) => {
				const { artifactsRoot } = get();
				// omp resolves both forms natively, and `local://name.md` is the shorter
				// and more stable of the two — an artifact keeps its name across sessions.
				const reference =
					artifactsRoot && path.startsWith(`${artifactsRoot}/`)
						? `local://${path.slice(artifactsRoot.length + 1)}`
						: path;
				set({ pendingReference: reference });
			},
			insertReference: (text: string) => set({ pendingReference: text }),

			consumePendingReference: () => {
				const held = get().pendingReference;
				if (held !== null) set({ pendingReference: null });
				return held;
			},
		}),
		{
			name: "mica.files",
			storage: {
				getItem: (name) => {
					const raw = safeStorage().getItem(name);
					// safeStorage's own getItem is always synchronous; the wider return
					// type on StateStorage only exists to allow an async backing store.
					return typeof raw === "string" ? JSON.parse(raw) : null;
				},
				setItem: (name, value) => safeStorage().setItem(name, JSON.stringify(value)),
				removeItem: (name) => safeStorage().removeItem(name),
			},
			/*
			 * Only what is worth restoring.
			 *
			 * Content and stats are a cache of what is on disk; restoring a week-old file
			 * body is exactly the staleness the freshness poll exists to prevent. `roots`
			 * belong to whichever session is open, not to this browser.
			 */
			partialize: (state) => ({ byRoot: state.byRoot }),
		},
	),
);

/** Stable empty result, so a root with nothing loaded does not remount its consumers. */
const NO_ENTRIES: FileEntry[] = [];

export const selectChildren =
	(path: string) =>
	(state: FilesStore): FileEntry[] =>
		state.children[path] ?? NO_ENTRIES;
