import type { GitChanges, GitCommitResult, GitFileDiff, GitPushResult } from "@mica/protocol";
import { create } from "zustand";
import { useStore } from "../store.ts";
import type { MicaClient } from "./client.ts";

export type GitSide = "staged" | "unstaged";

export type GitSelection = { path: string; side: GitSide };

/** A remote verb in flight. The footer spins that verb's glyph and freezes the rest. */
export type GitSyncOperation = "fetch" | "pull" | "push" | "publish";

export type GitEntry = {
	changes: GitChanges | null;
	error: string | null;
	loading: boolean;
	selected: GitSelection | null;
	diff: GitFileDiff | null;
	diffError: string | null;
	diffLoading: boolean;
	message: string;
	busy: boolean;
	writeError: string | null;
	operationInFlight: GitSyncOperation | null;
	/** The last push was refused as non-fast-forward; Pull takes priority until it lands. */
	lastPushRejected: boolean;
};

export type GitState = {
	byCwd: Record<string, GitEntry>;
	cwd: string | null;
};

export type GitActions = {
	setCwd: (cwd: string | null) => void;
	refresh: (cwd: string) => Promise<void>;
	select: (cwd: string, path: string, side: GitSide) => Promise<void>;
	stage: (cwd: string, paths: string[]) => Promise<void>;
	unstage: (cwd: string, paths: string[]) => Promise<void>;
	discard: (cwd: string, paths: string[]) => Promise<void>;
	commit: (cwd: string) => Promise<void>;
	fetch: (cwd: string) => Promise<void>;
	pull: (cwd: string) => Promise<void>;
	push: (cwd: string) => Promise<void>;
	publish: (cwd: string) => Promise<void>;
	setMessage: (cwd: string, message: string) => void;
	forget: () => void;
};

export type GitStore = GitState & GitActions;

const refreshGenerations = new Map<string, number>();
const diffGenerations = new Map<string, number>();
const writeGenerations = new Map<string, number>();

const nextGeneration = (generations: Map<string, number>, cwd: string): number => {
	const generation = (generations.get(cwd) ?? 0) + 1;
	generations.set(cwd, generation);
	return generation;
};

const invalidateAll = (generations: Map<string, number>): void => {
	for (const [cwd, generation] of generations) generations.set(cwd, generation + 1);
};

const blankEntry = (): GitEntry => ({
	changes: null,
	error: null,
	loading: false,
	selected: null,
	diff: null,
	diffError: null,
	diffLoading: false,
	message: "",
	busy: false,
	writeError: null,
	operationInFlight: null,
	lastPushRejected: false,
});

const errorMessage = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

const sameSelection = (left: GitSelection | null, right: GitSelection | null): boolean =>
	left !== null && right !== null && left.path === right.path && left.side === right.side;

const hasSelection = (changes: GitChanges, selection: GitSelection | null): boolean =>
	selection !== null &&
	changes.status === "repo" &&
	changes.changes.some(
		(change) => change.path === selection.path && change.side === selection.side,
	);

const selectionAfterChanges = (
	changes: GitChanges,
	previous: GitSelection | null,
): GitSelection | null => {
	if (hasSelection(changes, previous)) return previous;
	if (!previous) return null;
	const moved: GitSelection = {
		path: previous.path,
		side: previous.side === "staged" ? "unstaged" : "staged",
	};
	return hasSelection(changes, moved) ? moved : null;
};

export const useGitStore = create<GitStore>((set, get) => {
	const sessionScope = (cwd: string) => {
		const { selectedSessionId, sessions } = useStore.getState();
		if (!selectedSessionId) return {};
		const session = sessions.find((session) => session.id === selectedSessionId);
		return session && !session.target && session.cwd === cwd ? { sessionId: session.id } : null;
	};

	const requestDiff = async (
		cwd: string,
		selection: GitSelection,
		client: MicaClient,
		sessionId: string | undefined,
	): Promise<void> => {
		const generation = nextGeneration(diffGenerations, cwd);
		set((state) => {
			const entry = state.byCwd[cwd];
			if (!entry || !sameSelection(entry.selected, selection)) return state;
			return {
				byCwd: {
					...state.byCwd,
					[cwd]: { ...entry, diff: null, diffError: null, diffLoading: true },
				},
			};
		});

		try {
			const diff = await client.send<GitFileDiff>({
				command: "gitFileDiff",
				cwd,
				sessionId,
				path: selection.path,
				side: selection.side,
			});
			if (diffGenerations.get(cwd) !== generation) return;
			set((state) => {
				const entry = state.byCwd[cwd];
				if (!entry || !sameSelection(entry.selected, selection)) return state;
				return {
					byCwd: {
						...state.byCwd,
						[cwd]: { ...entry, diff, diffError: null, diffLoading: false },
					},
				};
			});
		} catch (error) {
			if (diffGenerations.get(cwd) !== generation) return;
			set((state) => {
				const entry = state.byCwd[cwd];
				if (!entry || !sameSelection(entry.selected, selection)) return state;
				return {
					byCwd: {
						...state.byCwd,
						[cwd]: { ...entry, diff: null, diffError: errorMessage(error), diffLoading: false },
					},
				};
			});
		}
	};

	const applyChanges = (cwd: string, changes: GitChanges): GitSelection | null => {
		const previous = get().byCwd[cwd] ?? blankEntry();
		const selected = selectionAfterChanges(changes, previous.selected);
		if (!selected) nextGeneration(diffGenerations, cwd);
		set((state) => {
			const entry = state.byCwd[cwd] ?? blankEntry();
			return {
				byCwd: {
					...state.byCwd,
					[cwd]: {
						...entry,
						changes,
						selected,
						diff: null,
						diffError: null,
						diffLoading: selected !== null,
					},
				},
			};
		});
		return selected;
	};

	const writeChanges = async (
		cwd: string,
		payload:
			| { command: "gitStage"; cwd: string; paths: string[] }
			| { command: "gitUnstage"; cwd: string; paths: string[] }
			| { command: "gitDiscard"; cwd: string; paths: string[] },
	): Promise<void> => {
		const client = useStore.getState().client;
		const scope = sessionScope(cwd);
		if (!client || !scope || get().byCwd[cwd]?.busy) return;
		const generation = nextGeneration(writeGenerations, cwd);
		nextGeneration(refreshGenerations, cwd);
		set((state) => {
			const entry = state.byCwd[cwd] ?? blankEntry();
			return { byCwd: { ...state.byCwd, [cwd]: { ...entry, busy: true } } };
		});

		try {
			const changes = await client.send<GitChanges>({ ...payload, ...scope });
			if (writeGenerations.get(cwd) !== generation) return;
			nextGeneration(refreshGenerations, cwd);
			const selected = applyChanges(cwd, changes);
			set((state) => {
				const entry = state.byCwd[cwd];
				if (!entry) return state;
				return {
					byCwd: {
						...state.byCwd,
						[cwd]: {
							...entry,
							loading: false,
							error: null,
							busy: false,
							writeError: null,
						},
					},
				};
			});
			if (selected) await requestDiff(cwd, selected, client, scope.sessionId);
		} catch (error) {
			if (writeGenerations.get(cwd) !== generation) return;
			set((state) => {
				const entry = state.byCwd[cwd] ?? blankEntry();
				return {
					byCwd: {
						...state.byCwd,
						[cwd]: {
							...entry,
							loading: false,
							busy: false,
							writeError: errorMessage(error),
						},
					},
				};
			});
		}
	};

	const sync = async (cwd: string, operation: GitSyncOperation): Promise<void> => {
		const client = useStore.getState().client;
		const scope = sessionScope(cwd);
		if (!client || !scope || get().byCwd[cwd]?.busy) return;
		const generation = nextGeneration(writeGenerations, cwd);
		nextGeneration(refreshGenerations, cwd);
		set((state) => {
			const entry = state.byCwd[cwd] ?? blankEntry();
			return {
				byCwd: {
					...state.byCwd,
					[cwd]: { ...entry, busy: true, operationInFlight: operation, writeError: null },
				},
			};
		});

		try {
			let changes: GitChanges;
			let rejected = false;
			if (operation === "push") {
				const result = await client.send<GitPushResult>({ command: "gitPush", cwd, ...scope });
				changes = result.changes;
				rejected = result.rejected;
			} else {
				const command =
					operation === "fetch" ? "gitFetch" : operation === "pull" ? "gitPull" : "gitPublish";
				changes = await client.send<GitChanges>({ command, cwd, ...scope });
			}
			if (writeGenerations.get(cwd) !== generation) return;
			nextGeneration(refreshGenerations, cwd);
			const selected = applyChanges(cwd, changes);
			set((state) => {
				const entry = state.byCwd[cwd];
				if (!entry) return state;
				return {
					byCwd: {
						...state.byCwd,
						[cwd]: {
							...entry,
							loading: false,
							error: null,
							busy: false,
							operationInFlight: null,
							writeError: null,
							lastPushRejected: rejected,
						},
					},
				};
			});
			if (selected) await requestDiff(cwd, selected, client, scope.sessionId);
		} catch (error) {
			if (writeGenerations.get(cwd) !== generation) return;
			set((state) => {
				const entry = state.byCwd[cwd] ?? blankEntry();
				return {
					byCwd: {
						...state.byCwd,
						[cwd]: {
							...entry,
							loading: false,
							busy: false,
							operationInFlight: null,
							writeError: errorMessage(error),
						},
					},
				};
			});
		}
	};

	return {
		byCwd: {},
		cwd: null,

		setCwd: (cwd) => set({ cwd }),

		refresh: async (cwd) => {
			const client = useStore.getState().client;
			const scope = sessionScope(cwd);
			if (!client || !scope || get().byCwd[cwd]?.busy) return;
			const { sessionId } = scope;
			const generation = nextGeneration(refreshGenerations, cwd);
			const isCurrent = () => {
				if (refreshGenerations.get(cwd) !== generation) return false;
				if (!sessionId) return true;
				const state = useStore.getState();
				return (
					state.selectedSessionId === sessionId &&
					state.sessions.some((session) => session.id === sessionId && session.cwd === cwd)
				);
			};
			set((state) => {
				const entry = state.byCwd[cwd] ?? blankEntry();
				return { byCwd: { ...state.byCwd, [cwd]: { ...entry, loading: true } } };
			});
			try {
				const changes = await client.send<GitChanges>({ command: "gitChanges", cwd, sessionId });
				if (!isCurrent()) return;
				const selected = applyChanges(cwd, changes);
				set((state) => {
					const entry = state.byCwd[cwd];
					if (!entry) return state;
					return {
						byCwd: { ...state.byCwd, [cwd]: { ...entry, loading: false, error: null } },
					};
				});
				if (selected) await requestDiff(cwd, selected, client, sessionId);
			} catch (error) {
				if (!isCurrent()) return;
				set((state) => {
					const entry = state.byCwd[cwd] ?? blankEntry();
					return {
						byCwd: {
							...state.byCwd,
							[cwd]: { ...entry, changes: null, loading: false, error: errorMessage(error) },
						},
					};
				});
			}
		},

		select: async (cwd, path, side) => {
			const client = useStore.getState().client;
			const scope = sessionScope(cwd);
			if (!client || !scope) return;
			const selection = { path, side } satisfies GitSelection;
			set((state) => {
				const entry = state.byCwd[cwd] ?? blankEntry();
				return {
					byCwd: {
						...state.byCwd,
						[cwd]: {
							...entry,
							selected: selection,
							diff: null,
							diffError: null,
							diffLoading: true,
						},
					},
				};
			});
			await requestDiff(cwd, selection, client, scope.sessionId);
		},

		stage: (cwd, paths) => writeChanges(cwd, { command: "gitStage", cwd, paths }),
		unstage: (cwd, paths) => writeChanges(cwd, { command: "gitUnstage", cwd, paths }),
		discard: (cwd, paths) => writeChanges(cwd, { command: "gitDiscard", cwd, paths }),

		commit: async (cwd) => {
			const client = useStore.getState().client;
			const scope = sessionScope(cwd);
			if (!client || !scope || get().byCwd[cwd]?.busy) return;
			const generation = nextGeneration(writeGenerations, cwd);
			nextGeneration(refreshGenerations, cwd);
			const message = get().byCwd[cwd]?.message ?? "";
			set((state) => {
				const entry = state.byCwd[cwd] ?? blankEntry();
				return { byCwd: { ...state.byCwd, [cwd]: { ...entry, busy: true } } };
			});

			try {
				const result = await client.send<GitCommitResult>({
					command: "gitCommit",
					cwd,
					message,
					...scope,
				});
				if (writeGenerations.get(cwd) !== generation) return;
				nextGeneration(refreshGenerations, cwd);
				const selected = applyChanges(cwd, result.changes);
				set((state) => {
					const entry = state.byCwd[cwd];
					if (!entry) return state;
					return {
						byCwd: {
							...state.byCwd,
							[cwd]: {
								...entry,
								loading: false,
								error: null,
								busy: false,
								message: entry.message === message ? "" : entry.message,
								writeError: null,
							},
						},
					};
				});
				if (selected) await requestDiff(cwd, selected, client, scope.sessionId);
			} catch (error) {
				if (writeGenerations.get(cwd) !== generation) return;
				set((state) => {
					const entry = state.byCwd[cwd] ?? blankEntry();
					return {
						byCwd: {
							...state.byCwd,
							[cwd]: {
								...entry,
								loading: false,
								busy: false,
								writeError: errorMessage(error),
							},
						},
					};
				});
			}
		},

		fetch: (cwd) => sync(cwd, "fetch"),
		pull: (cwd) => sync(cwd, "pull"),
		push: (cwd) => sync(cwd, "push"),
		publish: (cwd) => sync(cwd, "publish"),

		setMessage: (cwd, message) =>
			set((state) => {
				const entry = state.byCwd[cwd] ?? blankEntry();
				return { byCwd: { ...state.byCwd, [cwd]: { ...entry, message } } };
			}),

		forget: () => {
			invalidateAll(refreshGenerations);
			invalidateAll(diffGenerations);
			invalidateAll(writeGenerations);
			set({ byCwd: {}, cwd: null });
		},
	};
});
