import {
	type AllArtifactsResult,
	type ArtifactCatalogEntry,
	type ArtifactDetails,
	type ArtifactDocument,
	type ArtifactListResult,
	type ArtifactManifest,
	type ArtifactPageResult,
	type ArtifactResult,
	type ArtifactShare,
	type ArtifactShareResult,
	type ArtifactSharesResult,
	type SessionEvent,
	startsTurn,
} from "@mica/protocol";
import { create } from "zustand";
import { useStore } from "../store.ts";
import { asArtifactDetails } from "./artifact-output.ts";
import { CommandError } from "./client.ts";
import { isOpen, projectOf } from "./projects.ts";

export type SessionArtifacts = {
	artifacts: ArtifactManifest[];
	selected: { artifactId: string; version?: number; variationIndex: number } | null;
	document: ArtifactDocument | null;
	shares: ArtifactShare[];
	loading: boolean;
	error: string | null;
};
export const EMPTY_ARTIFACTS: SessionArtifacts = {
	artifacts: [],
	selected: null,
	document: null,
	shares: [],
	loading: false,
	error: null,
};
const turns = new Map<string, string>();
const opened = new Map<string, string>();
const requests = new Map<string, number>();
let epoch = 0;
let catalogRequest = 0;
/** The server keeps a conversation's artifacts under its project, if it has one. */
const ownerOf = (id: string): string =>
	projectOf(useStore.getState().projects, id)?.project.id ?? id;
const isMissing = (error: unknown): boolean =>
	error instanceof CommandError && error.protocolError.code === "artifact_not_found";
export function useArtifactMissing(sessionId: string, artifactId: string | undefined): boolean {
	const project = useStore((state) => projectOf(state.projects, sessionId)?.project);
	const missing = useArtifactsStore((state) =>
		state.missing.has(`${project?.id ?? sessionId}:${artifactId}`),
	);
	// A chat that comes back into its project brings its artifacts along.
	return missing && !project?.artifacts.some(({ id }) => id === artifactId);
}
export async function deleteArtifact(sessionId: string, artifactId: string): Promise<void> {
	const { client } = useStore.getState();
	if (!client) throw new Error("Not connected to a server.");
	// Every client hears of the removal, this one included, so nothing is updated here.
	await client.send({ command: "deleteArtifact", sessionId, artifactId });
}
export async function isArtifactShared(sessionId: string, artifactId: string): Promise<boolean> {
	const result = await useStore
		.getState()
		.client?.send<ArtifactSharesResult>({ command: "listArtifactShares", sessionId });
	return result?.shares.some((share) => share.artifactId === artifactId) ?? false;
}
const thumbnails = new Map<string, Promise<string | null>>();
export function loadThumbnail(
	sessionId: string,
	artifactId: string,
	version: number,
): Promise<string | null> {
	const key = `${sessionId}:${artifactId}:${version}`;
	const cached = thumbnails.get(key);
	if (cached) return cached;
	const client = useStore.getState().client;
	if (!client) return Promise.resolve(null);
	const pending: Promise<string | null> = client
		.send<ArtifactResult>({
			command: "getArtifact",
			sessionId,
			artifactId,
			version,
		})
		.then((result) => result.artifact.variations[0]?.document ?? null)
		.catch((error) => {
			if (isMissing(error)) useArtifactsStore.getState().noteMissing(sessionId, artifactId);
			if (thumbnails.get(key) === pending) thumbnails.delete(key);
			return null;
		});
	thumbnails.set(key, pending);
	return pending;
}
export function artifactShareUrl(token: string): string {
	const server = useStore.getState().activeConnection?.serverUrl;
	if (!server) throw new Error("Not connected to a server.");
	return new URL(`/s/${encodeURIComponent(token)}`, server).href;
}
/** A private address for the version and variation on screen. It expires by itself. */
export async function artifactPageUrl(
	sessionId: string,
	{ manifest, version }: ArtifactDocument,
	index: number,
): Promise<string> {
	const { client } = useStore.getState();
	if (!client) throw new Error("Not connected to a server.");
	const { token } = await client.send<ArtifactPageResult>({
		command: "openArtifactPage",
		sessionId,
		artifactId: manifest.id,
		version,
	});
	return `${artifactShareUrl(token)}${index ? `?v=${index}` : ""}`;
}
type Store = {
	bySession: Record<string, SessionArtifacts>;
	view: "catalog" | "preview";
	catalog: ArtifactCatalogEntry[];
	catalogLoading: boolean;
	catalogError: string | null;
	catalogSelection: ArtifactCatalogEntry | null;
	/** `owner:artifact` of those an old conversation still names but its owner no longer has. */
	missing: ReadonlySet<string>;
	noteMissing: (sessionId: string, artifactId: string) => void;
	removeArtifact: (ownerId: string, artifactId: string) => void;
	retryCatalog: () => void;
	loadAll: () => Promise<void>;
	openCatalog: () => void;
	selectCatalog: (entry: ArtifactCatalogEntry) => Promise<void>;
	openToken: number;
	visibleSessionId: string | null;
	paneVisible: boolean;
	setVisible: (sessionId: string | null, visible?: boolean) => void;
	load: (sessionId: string) => Promise<void>;
	select: (
		sessionId: string,
		artifactId: string,
		version?: number,
		variationIndex?: number,
	) => Promise<void>;
	variation: (sessionId: string, index: number) => void;
	requestOpen: (
		sessionId: string,
		artifactId: string,
		version?: number,
		variationIndex?: number,
	) => void;
	noteArtifactResult: (sessionId: string, turnKey: string, details: ArtifactDetails) => void;
	receive: (sessionId: string, event: SessionEvent) => void;
	share: (sessionId: string) => Promise<string | null>;
	listShares: (sessionId: string) => Promise<void>;
	revoke: (sessionId: string, token: string) => Promise<void>;
	forgetConnection: () => void;
	removeSession: (sessionId: string) => void;
};
export const useArtifactsStore = create<Store>((set, get) => {
	const patch = (id: string, values: Partial<SessionArtifacts>) =>
		set((state) => ({
			bySession: {
				...state.bySession,
				[id]: { ...(state.bySession[id] ?? EMPTY_ARTIFACTS), ...values },
			},
		}));
	/** Number a new reading of the list, so that an older reply still on its way is dropped. */
	const supersedeList = (id: string): number => {
		const token = (requests.get(`${id}:list`) ?? 0) + 1;
		requests.set(`${id}:list`, token);
		return token;
	};
	const request = async <T>(
		id: string,
		run: (client: NonNullable<ReturnType<typeof useStore.getState>["client"]>) => Promise<T>,
		apply: (result: T) => void,
		category: "view" | "shares" | null = "view",
	) => {
		const app = useStore.getState();
		const client = app.client;
		if (!client || !isOpen(app, id)) return;
		const revision = app.connectionRevision;
		const generation = epoch;
		const sessionGeneration = requests.get(id) ?? 0;
		const key = `${id}:${category}`;
		const token = (requests.get(key) ?? 0) + 1;
		if (category) requests.set(key, token);
		const current = () => {
			const state = useStore.getState();
			return (
				epoch === generation &&
				(requests.get(id) ?? 0) === sessionGeneration &&
				(!category || requests.get(key) === token) &&
				state.client === client &&
				state.connectionRevision === revision &&
				isOpen(state, id)
			);
		};
		patch(id, { loading: true, error: null });
		try {
			// Reading needs no agent; only sharing needs the session live.
			if (category !== "view" && app.selectedSessionId === id) await app.ensureSessionLive(id);
			if (!current()) return;
			const result = await run(client);
			if (current()) {
				apply(result);
				patch(id, { loading: false });
			}
		} catch (error) {
			if (current())
				patch(id, {
					loading: false,
					error: error instanceof Error ? error.message : String(error),
				});
		}
	};
	return {
		bySession: {},
		view: "preview",
		catalog: [],
		catalogLoading: false,
		catalogError: null,
		catalogSelection: null,
		missing: new Set(),
		noteMissing: (id, artifactId) =>
			set((state) => ({ missing: new Set(state.missing).add(`${ownerOf(id)}:${artifactId}`) })),
		removeArtifact: (ownerId, artifactId) => {
			const { view, visibleSessionId, bySession, catalogLoading, catalogSelection } = get();
			const showing: string[] = [];
			for (const [id, { artifacts, selected }] of Object.entries(bySession)) {
				if (ownerOf(id) !== ownerId) continue;
				supersedeList(id);
				patch(id, { artifacts: artifacts.filter((artifact) => artifact.id !== artifactId) });
				if (selected?.artifactId !== artifactId) continue;
				showing.push(id);
				requests.set(`${id}:view`, (requests.get(`${id}:view`) ?? 0) + 1);
				patch(id, { selected: null, document: null, loading: false, error: null });
			}
			set((state) => ({
				catalog: state.catalog.filter(
					(entry) => entry.artifact.id !== artifactId || ownerOf(entry.sessionId) !== ownerId,
				),
			}));
			get().noteMissing(ownerId, artifactId);
			if (view === "preview" && visibleSessionId && showing.includes(visibleSessionId))
				get().openCatalog();
			// A list still on its way may have been read before the removal.
			else if (catalogLoading && !catalogSelection) void get().loadAll();
		},
		retryCatalog: () => {
			const entry = get().catalogSelection;
			if (entry) void get().selectCatalog(entry);
			else void get().loadAll();
		},
		openCatalog: () => {
			catalogRequest++;
			for (const id of Object.keys(get().bySession))
				requests.set(`${id}:view`, (requests.get(`${id}:view`) ?? 0) + 1);
			const id = useStore.getState().selectedSessionId;
			if (id) opened.set(id, turns.get(id) ?? "");
			set({ view: "catalog", catalogSelection: null });
			void get().loadAll();
		},
		loadAll: async () => {
			const { client, connectionRevision } = useStore.getState();
			if (!client) return;
			const token = ++catalogRequest;
			const generation = epoch;
			const sessionGenerations = new Map(requests);
			const current = () =>
				token === catalogRequest &&
				generation === epoch &&
				useStore.getState().client === client &&
				useStore.getState().connectionRevision === connectionRevision;
			set({ catalogLoading: true, catalogError: null, catalogSelection: null });
			try {
				const result = await client.send<AllArtifactsResult>({ command: "listAllArtifacts" });
				if (current())
					set({
						catalog: result.artifacts.filter(
							(entry) =>
								(requests.get(entry.sessionId) ?? 0) ===
								(sessionGenerations.get(entry.sessionId) ?? 0),
						),
						catalogLoading: false,
					});
			} catch (error) {
				if (current())
					set({
						catalogLoading: false,
						catalogError: error instanceof Error ? error.message : String(error),
					});
			}
		},
		selectCatalog: async (entry) => {
			const { client, connectionRevision, projects, selectedSessionId } = useStore.getState();
			// Every conversation of a project can open its artifacts, so the user stays in this one.
			const project = projectOf(projects, entry.sessionId)?.project;
			const sessionId =
				selectedSessionId &&
				project &&
				projectOf(projects, selectedSessionId)?.project.id === project.id
					? selectedSessionId
					: entry.sessionId;
			const token = ++catalogRequest;
			const generation = epoch;
			set({ catalogLoading: true, catalogError: null, catalogSelection: entry });
			if (sessionId !== project?.id)
				await useStore.getState().selectSession(sessionId, { skipConnectionRecovery: true });
			const app = useStore.getState();
			if (
				token !== catalogRequest ||
				generation !== epoch ||
				app.client !== client ||
				app.connectionRevision !== connectionRevision
			)
				return;
			if (!isOpen(app, sessionId) || app.sessionLoadStates[sessionId] === "error") {
				set({
					catalogLoading: false,
					catalogError: "Could not open the source session. Try again.",
				});
				return;
			}
			set({ catalogLoading: false, view: "preview", catalogSelection: null });
			const previous = get().bySession[sessionId]?.selected;
			get().requestOpen(
				sessionId,
				entry.artifact.id,
				previous?.artifactId === entry.artifact.id ? previous.version : undefined,
			);
		},
		openToken: 0,
		visibleSessionId: null,
		paneVisible: false,
		setVisible: (visibleSessionId, paneVisible = visibleSessionId !== null) => {
			if (!paneVisible && get().catalogSelection && get().catalogLoading) {
				catalogRequest++;
				set({ catalogLoading: false, catalogSelection: null });
			}
			set({ visibleSessionId, paneVisible });
		},
		/* Beside `request`, because knowing what there is must not disturb what is being opened. */
		load: async (id) => {
			const { client } = useStore.getState();
			if (!client) return;
			const generation = epoch;
			const token = supersedeList(id);
			const result = await client
				.send<ArtifactListResult>({ command: "listArtifacts", sessionId: id })
				.catch(() => null);
			if (result && epoch === generation && requests.get(`${id}:list`) === token)
				patch(id, { artifacts: result.artifacts });
		},
		select: async (id, artifactId, version, variationIndex) => {
			catalogRequest++;
			set({ catalogLoading: false, catalogSelection: null });
			set({ view: "preview" });
			const before = get().bySession[id];
			const previous = before?.selected;
			patch(id, {
				selected: {
					artifactId,
					version,
					variationIndex:
						variationIndex ?? (previous?.artifactId === artifactId ? previous.variationIndex : 0),
				},
				document: null,
			});
			await request<ArtifactResult | null>(
				id,
				(client) =>
					client
						.send<ArtifactResult>({
							command: "getArtifact",
							sessionId: id,
							artifactId,
							...(version === undefined ? {} : { version }),
						})
						.catch((error) => {
							if (isMissing(error)) return null;
							throw error;
						}),
				(result) => {
					if (!result) {
						// It was on screen, so this client was offline when it was deleted.
						if (before?.document?.manifest.id === artifactId)
							get().removeArtifact(ownerOf(id), artifactId);
						else get().noteMissing(id, artifactId);
						return;
					}
					const selected = get().bySession[id]?.selected;
					patch(id, {
						document: result.artifact,
						selected: {
							artifactId,
							version,
							variationIndex: Math.min(
								selected?.variationIndex ?? 0,
								result.artifact.variations.length - 1,
							),
						},
					});
				},
			);
		},
		variation: (id, index) => {
			const selected = get().bySession[id]?.selected;
			if (selected) patch(id, { selected: { ...selected, variationIndex: index } });
		},
		requestOpen: (id, artifactId, version, variationIndex) => {
			if (!isOpen(useStore.getState(), id)) return;
			set((state) => ({ openToken: state.openToken + 1 }));
			void get().select(id, artifactId, version, variationIndex);
		},
		noteArtifactResult: (id, turnKey, details) => {
			if (isOpen(useStore.getState(), id)) void get().load(id);
			if (opened.get(id) !== turnKey) {
				opened.set(id, turnKey);
				if (useStore.getState().selectedSessionId === id) get().requestOpen(id, details.artifactId);
				return;
			}
			if (get().view === "catalog") {
				if (get().paneVisible && !get().catalogSelection) void get().loadAll();
				return;
			}
			const selected = get().bySession[id]?.selected;
			if (
				get().visibleSessionId === id &&
				selected?.artifactId === details.artifactId &&
				selected.version === undefined
			)
				void get().select(id, details.artifactId);
		},
		receive: (id, event) => {
			if (event.type === "transcript.reset" && event.reason === "branch") {
				turns.delete(id);
				opened.delete(id);
			}
			if (
				(event.type === "message.start" || event.type === "message.end") &&
				startsTurn(event.message)
			)
				turns.set(id, event.message.id);
			if (event.type === "artifact.updated") {
				get().noteArtifactResult(id, turns.get(id) ?? "", event.details);
				return;
			}
			if (event.type !== "tool.end" || event.isError) return;
			const details = asArtifactDetails(event.toolName, event.details);
			if (details) get().noteArtifactResult(id, turns.get(id) ?? "", details);
		},
		share: async (id) => {
			let url: string | null = null;
			const doc = get().bySession[id]?.document;
			if (!doc) return null;
			await request<ArtifactShareResult>(
				id,
				(client) =>
					client.send({
						command: "shareArtifact",
						sessionId: id,
						artifactId: doc.manifest.id,
						version: doc.version,
					}),
				(result) => {
					requests.set(`${id}:shares`, (requests.get(`${id}:shares`) ?? 0) + 1);
					patch(id, { shares: [...(get().bySession[id]?.shares ?? []), result.share] });
					url = artifactShareUrl(result.share.token);
				},
				null,
			);
			return url;
		},
		listShares: (id) =>
			request<ArtifactSharesResult>(
				id,
				(client) => client.send({ command: "listArtifactShares", sessionId: id }),
				(result) => patch(id, { shares: result.shares }),
				"shares",
			),
		revoke: (id, token) =>
			request(
				id,
				(client) => client.send({ command: "revokeArtifactShare", sessionId: id, token }),
				() => {
					requests.set(`${id}:shares`, (requests.get(`${id}:shares`) ?? 0) + 1);
					patch(id, {
						shares: (get().bySession[id]?.shares ?? []).filter((share) => share.token !== token),
					});
				},
				null,
			),
		forgetConnection: () => {
			epoch++;
			thumbnails.clear();
			requests.clear();
			turns.clear();
			opened.clear();
			catalogRequest++;
			set({
				bySession: {},
				visibleSessionId: null,
				paneVisible: false,
				openToken: 0,
				view: "preview",
				catalog: [],
				catalogLoading: false,
				catalogError: null,
				catalogSelection: null,
				missing: new Set(),
			});
		},
		removeSession: (id) => {
			requests.set(id, (requests.get(id) ?? 0) + 1);
			supersedeList(id);
			turns.delete(id);
			opened.delete(id);
			set((state) => {
				const bySession = { ...state.bySession };
				delete bySession[id];
				return { bySession, catalog: state.catalog.filter((entry) => entry.sessionId !== id) };
			});
		},
	};
});
