import { PROTOCOL_VERSION } from "@mica/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { App } from "./App.tsx";
import {
	type ConnectionFormValues,
	type ConnectionPairRequest,
	ConnectionScreen,
} from "./components/ConnectionScreen.tsx";
import { LocalProblemScreen, LocalSetup, LocalSetupResult } from "./components/LocalSetup.tsx";
import { UpdateRow } from "./components/MicaUpdate.tsx";
import { UpdateFailedScreen, UpdatingScreen } from "./components/UpdateScreens.tsx";
import { Button } from "./components/ui/button.tsx";
import { explainSocketFailure, ProtocolMismatch, pairDevice, SocketFailure } from "./lib/client.ts";
import {
	type ConnectionProfile,
	createConnectionProfile,
	loadConnections,
	loadLastConnection,
	normalizeServerUrl,
	removeConnection,
	saveConnection,
	saveLastConnection,
} from "./lib/connections.ts";
import {
	askLocal,
	changeSetup,
	clearSetupResult,
	completeSetup,
	hasLocalServer,
	isLocalServer,
	type LocalProblem,
	type LocalState,
	loadSetupResult,
	problemOf,
	refreshLocal,
	refreshLocalStatus,
	removeLocal,
	startLocal,
	stopLocal,
	useLocalServer,
} from "./lib/local-server.ts";
import { openPage } from "./lib/open-in-browser.ts";
import { leaveServer, messageOf, rememberOldServers } from "./lib/this-pc.ts";
import { transcriptCache } from "./lib/transcript-cache.ts";
import { askUpdate, isUpdating, updateIsOver, useUpdate, watchUpdate } from "./lib/update.ts";
import { type ConnectOptions, useStore } from "./store.ts";

type RootPhase = "loading" | "connections" | "connecting" | "app";
type FragmentAttempt = {
	profile: ConnectionProfile;
	code: string;
	name: string;
	serverFilesAreLocal: boolean;
};

/**
 * A pairing handed to the page in the URL fragment.
 *
 * `#pair=CODE` on its own means the server that served this page, which is how the
 * link printed by a local server works. The desktop app is not served by any
 * mica server, so its `mica://pair` links also carry `server` and `name`.
 */
type FragmentPairing = { code: string; serverUrl: string | null; name: string | null };

function pairingFromFragment(): FragmentPairing | null {
	if (typeof window === "undefined") return null;
	const hash = window.location.hash;
	if (!hash.startsWith("#")) return null;
	const params = new URLSearchParams(hash.slice(1));
	const code = params.get("pair")?.trim();
	if (!code) return null;
	const server = params.get("server")?.trim();
	let serverUrl: string | null = null;
	if (server) {
		try {
			serverUrl = normalizeServerUrl(server);
		} catch {
			serverUrl = null;
		}
	}
	return { code, serverUrl, name: params.get("name")?.trim() || null };
}

function clearPairFragment(): void {
	if (typeof window === "undefined" || !pairingFromFragment()) return;
	window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
}

function localOrigin(): string | null {
	if (typeof window === "undefined") return null;
	try {
		return normalizeServerUrl(window.location.origin);
	} catch {
		return null;
	}
}

function isLoopbackOrigin(origin: string): boolean {
	try {
		const hostname = new URL(origin).hostname.toLowerCase().replace(/^\[|\]$/g, "");
		return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
	} catch {
		return false;
	}
}

/** How long a server on this PC that is not reached yet, or lost again, is left alone. */
const LOCAL_RETRY_MS = 5_000;
const LOCAL_NAME = "This PC";
const UPDATE_HELP = "https://github.com/bertPB/mica/blob/master/docs/docker.md#updating";

async function pageIsMicaServer(origin: string): Promise<boolean> {
	const controller = new AbortController();
	const timeout = window.setTimeout(() => controller.abort(), 2_000);
	try {
		const response = await fetch(`${origin}/api/health`, {
			method: "GET",
			headers: { accept: "application/json" },
			signal: controller.signal,
		});
		if (!response.ok) return false;
		const payload: unknown = await response.json();
		if (typeof payload !== "object" || payload === null || !("ok" in payload)) return false;
		return payload.ok === true;
	} catch {
		return false;
	} finally {
		window.clearTimeout(timeout);
	}
}

export function Root() {
	const [profiles, setProfiles] = useState<ConnectionProfile[]>(() => loadConnections());
	const [activeProfile, setActiveProfile] = useState<ConnectionProfile | null>(null);
	const [phase, setPhase] = useState<RootPhase>("loading");
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [profileErrors, setProfileErrors] = useState<Record<string, string>>({});
	const [initialPair, setInitialPair] = useState<ConnectionFormValues | null>(null);
	const pairingController = useRef<AbortController | null>(null);
	const fragmentAttempt = useRef<FragmentAttempt | null>(null);
	const fragmentHandled = useRef(false);
	const opened = useRef(false);
	const local = useLocalServer((state) => state.local);
	const localStatus = useLocalServer((state) => state.status);
	const [connectsInstead, setConnectsInstead] = useState(false);
	/** The user is stopping or removing the server on this PC, so a lost connection is no fault. */
	const [localEnds, setLocalEnds] = useState(false);
	const [startProblem, setStartProblem] = useState<{
		problem: LocalProblem;
		profile: ConnectionProfile;
	} | null>(null);
	const [completing, setCompleting] = useState(false);
	const update = useUpdate((state) => state.update);
	const updating = isUpdating(update);
	/** A connection with another protocol, and whether an update from here would repair it. */
	const [mismatch, setMismatch] = useState<{ id: string; repairable: boolean } | null>(null);
	const [setupResult, setSetupResult] = useState(loadSetupResult);
	const pairing = useRef<{ code: string; retried: boolean } | null>(null);

	const status = useStore((state) => state.status);
	const connectionFailure = useStore((state) => state.connectionFailure);
	const connect = useStore((state) => state.connect);
	const disconnect = useStore((state) => state.disconnect);

	const rememberConnected = useCallback((profile: ConnectionProfile): ConnectionProfile => {
		const connected = { ...profile, lastConnectedAt: Date.now() };
		saveConnection(connected);
		saveLastConnection(connected.id);
		setProfiles((current) =>
			current.map((candidate) => (candidate.id === connected.id ? connected : candidate)),
		);
		setActiveProfile(connected);
		return connected;
	}, []);

	const connectProfile = useCallback(
		(profile: ConnectionProfile, options?: ConnectOptions): void => {
			opened.current = false;
			pairingController.current?.abort();
			pairingController.current = null;
			setPending(false);
			setError(null);
			setStartProblem(null);
			setProfileErrors((current) => {
				if (!current[profile.id]) return current;
				const next = { ...current };
				delete next[profile.id];
				return next;
			});
			setActiveProfile(profile);
			setPhase("connecting");
			connect(profile, options);
		},
		[connect],
	);

	const pairAndConnect = useCallback(
		async (request: ConnectionPairRequest): Promise<void> => {
			pairingController.current?.abort();
			const controller = new AbortController();
			pairingController.current = controller;
			setPending(true);
			setError(null);
			try {
				const serverUrl = normalizeServerUrl(request.serverUrl);
				const result = await pairDevice(
					serverUrl,
					request.code,
					request.name.trim(),
					controller.signal,
				);
				if (controller.signal.aborted) return;
				const profile = createConnectionProfile({
					name: request.name.trim(),
					serverUrl,
					device: result.device,
					credential: result.credential,
					serverFilesAreLocal: request.serverFilesAreLocal,
					lastConnectedAt: 0,
				});
				const saved = request.existingProfile
					? { ...profile, id: request.existingProfile.id }
					: profile;
				if (request.serverFilesAreLocal) clearPairFragment();
				if (request.existingProfile) await leaveServer(request.existingProfile, serverUrl);
				saveConnection(saved);
				setProfiles(loadConnections());
				setInitialPair(null);
				connectProfile(saved);
			} catch (pairError) {
				if (!controller.signal.aborted) {
					const message = pairError instanceof Error ? pairError.message : String(pairError);
					if (pairError instanceof ProtocolMismatch) void askUpdate("check").catch(() => undefined);
					// An address the connection screen refused never reached the network.
					setError(
						pairError instanceof SocketFailure
							? await explainSocketFailure(request.serverUrl, message)
							: message,
					);
					setPhase("connections");
					setActiveProfile(null);
				}
			} finally {
				if (pairingController.current === controller) {
					pairingController.current = null;
					setPending(false);
				}
			}
		},
		[connectProfile],
	);

	const manageConnections = useCallback((): void => {
		pairingController.current?.abort();
		pairingController.current = null;
		setPending(false);
		setError(null);
		setPhase("connections");
		disconnect();
	}, [disconnect]);

	const handleForget = useCallback(
		async (profile: ConnectionProfile): Promise<void> => {
			setError(null);
			await leaveServer(profile);
			removeConnection(profile.id);
			void transcriptCache.forgetProfile(profile.id);
			setProfiles((current) => current.filter((candidate) => candidate.id !== profile.id));
			setProfileErrors((current) => {
				const next = { ...current };
				delete next[profile.id];
				return next;
			});
			if (activeProfile?.id === profile.id) manageConnections();
		},
		[activeProfile?.id, manageConnections],
	);

	const handleEdit = useCallback(
		async (profile: ConnectionProfile, values: ConnectionFormValues): Promise<void> => {
			const updated = {
				...profile,
				name: values.name.trim(),
				serverUrl: normalizeServerUrl(values.serverUrl),
			};
			setError(null);
			await leaveServer(profile, updated.serverUrl);
			saveConnection(updated);
			setProfiles((current) =>
				current.map((candidate) => (candidate.id === profile.id ? updated : candidate)),
			);
			connectProfile(updated);
		},
		[connectProfile],
	);

	useEffect(() => watchUpdate(() => window.location.reload()), []);

	useEffect(() => {
		if (fragmentHandled.current) return;
		fragmentHandled.current = true;
		void rememberOldServers().catch(() => undefined);
		const begin = (local: LocalState | null): void => {
			// Before a pairing link, whose server would otherwise get what is meant for this one.
			if (local?.pending) {
				clearPairFragment();
				setPhase("connections");
				const { phase, problem } = local.setup;
				if (!local.running && !phase && !problem)
					void changeSetup({ op: "resume" }).catch((cause) => setError(problemOf(cause).message));
				return;
			}
			const pairing = pairingFromFragment();
			const origin = localOrigin();
			// A fragment may name its own server. Without one, the page's own origin is it.
			const target = pairing?.serverUrl ?? origin;
			const filesAreLocal = pairing?.serverUrl ? isLoopbackOrigin(pairing.serverUrl) : true;
			const pairName = pairing?.name ?? "Local browser";
			const existing = target
				? profiles.find(
						(profile) =>
							profile.serverUrl === target && profile.serverFilesAreLocal === filesAreLocal,
					)
				: undefined;
			if (pairing && existing) {
				fragmentAttempt.current = {
					profile: existing,
					code: pairing.code,
					name: pairName,
					serverFilesAreLocal: filesAreLocal,
				};
				connectProfile(existing);
				return;
			}
			if (pairing && target) {
				const request = {
					name: pairName,
					serverUrl: target,
					code: pairing.code,
					serverFilesAreLocal: filesAreLocal,
				};
				setInitialPair(request);
				void pairAndConnect(request);
				return;
			}
			const lastId = loadLastConnection();
			const last = lastId ? profiles.find((profile) => profile.id === lastId) : undefined;
			if (last) {
				/*
				 * The page opened on its own, to the server it used last time. If that
				 * server is a few seconds into a restart, the right answer is to keep
				 * trying for about a minute rather than to show a failure that a reload
				 * would clear. A person who typed an address gets no such patience.
				 */
				connectProfile(last, { initialRetries: 6 });
				const revision = useStore.getState().connectionRevision;
				void transcriptCache.hasSessionList(last.id).then((cached) => {
					const state = useStore.getState();
					if (
						cached &&
						state.connectionRevision === revision &&
						state.status !== "closed" &&
						!opened.current
					)
						setPhase("app");
				});
				return;
			}
			if (!origin) {
				setPhase("connections");
				return;
			}
			void pageIsMicaServer(origin).then((isServer) => {
				if (!isServer) {
					setPhase("connections");
					return;
				}
				setInitialPair({
					name: "This browser",
					serverUrl: origin,
					code: "",
					serverFilesAreLocal: isLoopbackOrigin(origin),
				});
				setPhase("connections");
			});
		};
		if (hasLocalServer())
			void updateIsOver()
				.then(refreshLocal)
				.then(begin, () => begin(null));
		else begin(null);
	}, [connectProfile, pairAndConnect, profiles]);

	const settingUp = completing || local?.pending === true;
	const reaching = phase === "connecting" || phase === "app";
	const keepsLocal =
		reaching &&
		!settingUp &&
		!updating &&
		!localEnds &&
		status !== "open" &&
		isLocalServer(local, activeProfile?.serverUrl);
	/* It starts at sign-in, but it can have ended since, with WSL or while this PC slept. */
	useEffect(() => {
		if (!keepsLocal || !activeProfile) return;
		let current = true;
		const keep = async (): Promise<void> => {
			while (current) {
				try {
					const url = await startLocal();
					if (!current) return;
					if (url !== activeProfile.serverUrl) {
						setProfiles(loadConnections());
						connectProfile({ ...activeProfile, serverUrl: url });
						return;
					}
					const { client, status } = useStore.getState();
					// One that was open before tries again by itself, and a new one forgets what is on screen.
					if (status === "closed" && !opened.current) connect(activeProfile, { initialRetries: 2 });
					else client?.wake();
				} catch (cause) {
					if (!current) return;
					const problem = problemOf(cause);
					if (problem.code !== "busy") {
						disconnect();
						setActiveProfile(null);
						setPhase("connections");
						if (problem.code === "not_installed" || problem.code === "wsl_missing")
							setProfileErrors((errors) => ({
								...errors,
								[activeProfile.id]:
									"This server is no longer on this PC. Forget it to set up a new one.",
							}));
						else setStartProblem({ problem, profile: activeProfile });
						return;
					}
				}
				await new Promise((resolve) => setTimeout(resolve, LOCAL_RETRY_MS));
			}
		};
		void keep();
		return () => {
			current = false;
		};
	}, [keepsLocal, activeProfile, connect, connectProfile, disconnect]);

	/* The runner is paired at the new address by now, so the old one can go. */
	const thisPcReady = useStore((state) => state.thisPc !== null && state.thisPcError === null);
	const hasMoved =
		thisPcReady &&
		status === "open" &&
		!!local?.movingTo &&
		local.movingTo === activeProfile?.serverUrl;
	useEffect(() => {
		if (hasMoved)
			void askLocal("moved").then(
				() => refreshLocal(),
				() => undefined,
			);
	}, [hasMoved]);

	const ready = local?.setup.phase === "ready" ? local.setup.pairing : null;
	useEffect(() => {
		if (!ready || pairing.current?.code === ready.code) return;
		pairing.current = { code: ready.code, retried: pairing.current?.retried === true };
		const request = {
			name: LOCAL_NAME,
			serverUrl: ready.url,
			code: ready.code,
			serverFilesAreLocal: false,
		};
		// A server set up again with its old data may still know this app.
		const existing = loadConnections().find(({ serverUrl }) => serverUrl === ready.url);
		if (existing) {
			fragmentAttempt.current = { ...request, profile: existing };
			connectProfile(existing);
		} else void pairAndConnect(request);
	}, [ready, connectProfile, pairAndConnect]);
	const pairingFailed = ready !== null && !pending && phase === "connections" && error !== null;
	const pairLocalAgain = useCallback((): void => {
		setError(null);
		void changeSetup({ op: "resume" }).catch((cause) => setError(problemOf(cause).message));
	}, []);
	/* A code works for a few minutes only, and the window can have slept that long. */
	useEffect(() => {
		if (!pairingFailed || !pairing.current || pairing.current.retried) return;
		pairing.current.retried = true;
		pairLocalAgain();
	}, [pairingFailed, pairLocalAgain]);

	const showsConnections = phase === "connections";
	const hasLocalProfile = profiles.some(({ serverUrl }) => isLocalServer(local, serverUrl));
	useEffect(() => {
		if (showsConnections && hasLocalProfile) void refreshLocalStatus().catch(() => undefined);
	}, [showsConnections, hasLocalProfile]);

	const localServer = {
		start: async (): Promise<void> => {
			await startLocal().catch((cause) => {
				throw new Error(problemOf(cause).message);
			});
			setProfiles(loadConnections());
		},
		stop: async (): Promise<void> => {
			setLocalEnds(true);
			try {
				await stopLocal();
				if (isLocalServer(local, activeProfile?.serverUrl)) manageConnections();
			} finally {
				setLocalEnds(false);
			}
		},
		remove: async (wipe: boolean): Promise<void> => {
			setLocalEnds(true);
			try {
				await removeLocal(wipe);
				for (const { id } of profiles.filter(({ serverUrl }) => isLocalServer(local, serverUrl))) {
					removeConnection(id);
					void transcriptCache.forgetProfile(id);
				}
				setProfiles(loadConnections());
				setConnectsInstead(false);
				if (isLocalServer(local, activeProfile?.serverUrl)) manageConnections();
			} finally {
				setLocalEnds(false);
			}
		},
	};

	useEffect(() => {
		if (!activeProfile) return;
		if ((phase === "connecting" || (phase === "app" && !opened.current)) && status === "open") {
			opened.current = true;
			fragmentAttempt.current = null;
			clearPairFragment();
			rememberConnected(activeProfile);
			setPhase("app");
			const { client } = useStore.getState();
			if (settingUp && local && client) {
				setCompleting(true);
				void completeSetup(client, activeProfile, local)
					.then(setSetupResult)
					.then(refreshLocal)
					.catch((cause: unknown) => setError(problemOf(cause).message))
					.finally(() => setCompleting(false));
			}
			return;
		}
		if (status !== "closed" || !connectionFailure) return;
		if (fragmentAttempt.current && phase === "connecting") {
			const attempt = fragmentAttempt.current;
			fragmentAttempt.current = null;
			setInitialPair({
				name: attempt.name,
				serverUrl: attempt.profile.serverUrl,
				code: attempt.code,
				serverFilesAreLocal: attempt.serverFilesAreLocal,
			});
			void pairAndConnect({
				name: attempt.name,
				serverUrl: attempt.profile.serverUrl,
				code: attempt.code,
				existingProfile: attempt.profile,
				serverFilesAreLocal: attempt.serverFilesAreLocal,
			});
			return;
		}
		if (phase === "app" && opened.current && connectionFailure.kind === "network") return;
		if (keepsLocal && connectionFailure.kind === "network") return;
		const { id, serverUrl } = activeProfile;
		const failure = connectionFailure.message;
		setProfileErrors((current) => ({ ...current, [id]: failure }));
		const { serverProtocol } = connectionFailure;
		if (serverProtocol !== undefined) {
			const repairable = serverProtocol > PROTOCOL_VERSION || isLocalServer(local, serverUrl);
			setMismatch({ id, repairable });
			if (repairable) void askUpdate("check").catch(() => undefined);
		} else setMismatch(null);
		if (connectionFailure.kind === "network") {
			// Show the plain failure at once, and add whatever the shell can tell us when
			// it answers. A newer failure for this profile wins.
			void explainSocketFailure(serverUrl, failure).then((explained) => {
				if (explained === failure) return;
				setProfileErrors((current) =>
					current[id] === failure ? { ...current, [id]: explained } : current,
				);
			});
		}
		disconnect();
		setPhase("connections");
		setActiveProfile(null);
	}, [
		activeProfile,
		connectionFailure,
		disconnect,
		keepsLocal,
		local,
		pairAndConnect,
		phase,
		rememberConnected,
		settingUp,
		status,
	]);

	useEffect(() => {
		return () => {
			/*
			 * StrictMode mounts twice in development, and this cleanup aborted a link's
			 * pairing before its socket opened. The remount then skipped the link as
			 * handled and sat on "Connecting" for good.
			 */
			if (pairingController.current) fragmentHandled.current = false;
			pairingController.current?.abort();
			pairingController.current = null;
		};
	}, []);

	const showError = (cause: unknown): void => setError(messageOf(cause));
	const choosing =
		phase === "connections" &&
		local?.offered === true &&
		profiles.length === 0 &&
		!connectsInstead &&
		!initialPair;
	if (update && updating) return <UpdatingScreen update={update} />;
	if (update?.failed) return <UpdateFailedScreen update={update} />;
	if (settingUp || choosing)
		return (
			<LocalSetup
				failure={pairingFailed && pairing.current?.retried ? error : null}
				onRetry={pairLocalAgain}
				onConnect={() => {
					if (local?.pending) void changeSetup({ op: "stop-setup" }).catch(() => undefined);
					setConnectsInstead(true);
				}}
			/>
		);
	if (startProblem)
		return (
			<LocalProblemScreen
				problem={startProblem.problem}
				onBack={() => setStartProblem(null)}
				onRetry={() => connectProfile(startProblem.profile)}
			/>
		);
	if (phase === "app" && activeProfile) {
		const showSetupDone = (): void => {
			clearSetupResult();
			setSetupResult(null);
		};
		if (setupResult && (setupResult.gitFailed || setupResult.accessError))
			return (
				<LocalSetupResult
					result={setupResult}
					onOpen={() => setSetupResult({ gitFailed: false, accessError: null })}
				/>
			);
		return (
			<App
				connectionName={activeProfile.name}
				onManageConnections={manageConnections}
				forwardingProfile={activeProfile}
				localServer={localServer}
				opensOnProviders={setupResult !== null}
				onOpened={showSetupDone}
			/>
		);
	}
	return (
		<ConnectionScreen
			profiles={profiles}
			status={status}
			connectionName={activeProfile?.name ?? (profiles.length > 0 ? "No connection" : undefined)}
			isStopped={({ serverUrl }) =>
				isLocalServer(local, serverUrl) && !!localStatus && localStatus.state !== "running"
			}
			onBack={
				local?.offered && profiles.length === 0
					? () => {
							setConnectsInstead(false);
							setInitialPair(null);
							setError(null);
						}
					: undefined
			}
			pending={pending || phase === "connecting"}
			error={error}
			profileErrors={profileErrors}
			profileHelp={
				mismatch && profileErrors[mismatch.id]
					? {
							id: mismatch.id,
							help: mismatch.repairable ? (
								<UpdateRow />
							) : (
								<Button variant="outline" size="sm" onClick={() => openPage(UPDATE_HELP)}>
									Instructions
								</Button>
							),
						}
					: null
			}
			initialPair={initialPair}
			onConnect={connectProfile}
			onSaveEdit={(profile, values) => void handleEdit(profile, values).catch(showError)}
			onPair={(request) => void pairAndConnect(request)}
			onForget={(profile) => void handleForget(profile).catch(showError)}
		/>
	);
}
