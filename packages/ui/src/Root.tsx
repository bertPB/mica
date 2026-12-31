import { useCallback, useEffect, useRef, useState } from "react";
import { App } from "./App.tsx";
import {
	type ConnectionFormValues,
	type ConnectionPairRequest,
	ConnectionScreen,
} from "./components/ConnectionScreen.tsx";
import { explainSocketFailure, pairDevice, SocketFailure } from "./lib/client.ts";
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
import { transcriptCache } from "./lib/transcript-cache.ts";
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
				saveConnection(saved);
				setProfiles(loadConnections());
				setInitialPair(null);
				connectProfile(saved);
			} catch (pairError) {
				if (!controller.signal.aborted) {
					const message = pairError instanceof Error ? pairError.message : String(pairError);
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
		(profile: ConnectionProfile): void => {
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
		(profile: ConnectionProfile, values: ConnectionFormValues): void => {
			const updated = {
				...profile,
				name: values.name.trim(),
				serverUrl: normalizeServerUrl(values.serverUrl),
			};
			saveConnection(updated);
			setProfiles((current) =>
				current.map((candidate) => (candidate.id === profile.id ? updated : candidate)),
			);
			connectProfile(updated);
		},
		[connectProfile],
	);

	useEffect(() => {
		if (fragmentHandled.current) return;
		fragmentHandled.current = true;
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
	}, [connectProfile, pairAndConnect, profiles]);

	useEffect(() => {
		if (!activeProfile) return;
		if ((phase === "connecting" || (phase === "app" && !opened.current)) && status === "open") {
			opened.current = true;
			fragmentAttempt.current = null;
			clearPairFragment();
			rememberConnected(activeProfile);
			setPhase("app");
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
		const { id, serverUrl } = activeProfile;
		const failure = connectionFailure.message;
		setProfileErrors((current) => ({ ...current, [id]: failure }));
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
		pairAndConnect,
		phase,
		rememberConnected,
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

	if (phase === "app" && activeProfile) {
		return (
			<App
				connectionName={activeProfile.name}
				onManageConnections={manageConnections}
				forwardingProfile={activeProfile}
			/>
		);
	}
	return (
		<ConnectionScreen
			profiles={profiles}
			status={status}
			connectionName={activeProfile?.name ?? "No connection"}
			pending={pending || phase === "connecting"}
			error={error}
			profileErrors={profileErrors}
			initialPair={initialPair}
			onConnect={connectProfile}
			onSaveEdit={handleEdit}
			onPair={(request) => void pairAndConnect(request)}
			onForget={handleForget}
		/>
	);
}
