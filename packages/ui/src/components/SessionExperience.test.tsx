import { afterEach, describe, expect, test } from "bun:test";
import type { SessionExperience, SessionSummary } from "@mica/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import {
	readExperience,
	rememberExperience,
	rememberedSession,
	sessionExperience,
} from "../lib/session-experience.ts";
import { emptyTimeline } from "../lib/timeline.ts";
import { useStore } from "../store.ts";
import { PanelRail, type RailPanes, splitRail } from "./PanelRail.tsx";
import { SessionComposer } from "./SessionComposer.tsx";
import { SessionSidebar } from "./SessionSidebar.tsx";
import { SessionStartView } from "./SessionStartView.tsx";

const sessions: SessionSummary[] = [
	{
		id: "legacy",
		path: "/legacy",
		cwd: "/project",
		createdAt: 1,
		modifiedAt: 1,
		title: "Legacy coding",
		messageCount: 1,
		sizeBytes: 1,
	},
	{
		id: "chat",
		path: "/chat",
		cwd: "/managed",
		createdAt: 2,
		modifiedAt: 2,
		title: "Holiday ideas",
		experience: "chat",
		messageCount: 1,
		sizeBytes: 1,
	},
];
const original = useStore.getState();
afterEach(() => useStore.setState(original, true));

function sidebar(experience: SessionExperience): string {
	return renderToStaticMarkup(
		<SessionSidebar
			experience={experience}
			onExperienceChange={() => undefined}
			sessions={sessions}
			selectedSessionId={null}
			loaded
			error={null}
			skippedProjects={0}
			activity={{}}
			awaiting={{}}
			unseenSessionResults={{}}
			asks={{}}
			mobileOpen={false}
			onSelect={() => undefined}
			onNewSession={() => undefined}
			onNewSessionHere={() => undefined}
			onOpenSettings={() => undefined}
			mode="light"
			onSetMode={() => undefined}
			status="open"
			archivedSessionIds={[]}
			sessionFolders={[]}
			setSessionFolders={async () => undefined}
			onSetSessionArchived={async () => undefined}
			onDeleteSession={async () => undefined}
			onRename={async () => undefined}
			onListCheckouts={async () => {
				throw new Error("unused");
			}}
			onFetchChanges={async () => {
				throw new Error("unused");
			}}
			onDeleteWorktree={async () => {
				throw new Error("unused");
			}}
			onRefreshSessions={async () => undefined}
		/>,
	);
}

describe("Chat and Code spaces", () => {
	test("filters histories and treats old summaries as Code", () => {
		expect(sessionExperience(sessions[0])).toBe("code");
		expect(sessionExperience(sessions[1])).toBe("chat");
		const chat = sidebar("chat");
		expect(chat).toContain("Holiday ideas");
		expect(chat).not.toContain("Legacy coding");
		expect(chat).not.toContain("/managed");
		expect(chat).toContain("New chat");
		const code = sidebar("code");
		expect(code).toContain("Legacy coding");
		expect(code).not.toContain("Holiday ideas");
	});

	test("remembers independent selections and lets a linked summary determine its space", () => {
		const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
		const values = new Map<string, string>();
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: {
				getItem: (key: string) => values.get(key) ?? null,
				setItem: (key: string, value: string) => values.set(key, value),
				removeItem: (key: string) => values.delete(key),
			},
		});
		try {
			rememberExperience("code", "legacy");
			rememberExperience("chat", "chat");
			expect(readExperience()).toBe("chat");
			expect(rememberedSession("code", sessions)).toBe("legacy");
			expect(rememberedSession("chat", sessions)).toBe("chat");
			expect(sessionExperience(sessions.find((session) => session.id === "legacy"))).toBe("code");
			rememberExperience("chat", null);
			expect(rememberedSession("chat", sessions)).toBeNull();
			expect(rememberedSession("code", sessions)).toBe("legacy");
			expect(rememberedSession("code", [])).toBeNull();
		} finally {
			if (previous) Object.defineProperty(globalThis, "localStorage", previous);
			else Reflect.deleteProperty(globalThis, "localStorage");
		}
	});

	test("a rail holds what is pinned, what holds something and what is open", () => {
		const panes: RailPanes = {
			git: { available: true, pinned: true },
			terminal: { available: false, pinned: true },
			plan: { available: false, note: { text: "No plan yet" } },
			services: { available: true, holds: true },
			artifacts: { available: true },
			memory: { available: true },
		};
		expect(splitRail(panes, "memory")).toEqual({
			shown: ["git", "services", "memory"],
			more: ["terminal", "plan", "artifacts"],
		});
	});

	test("Chat shows only its own panes, with no More to look behind", () => {
		const markup = renderToStaticMarkup(
			<PanelRail
				active={null}
				panes={{ artifacts: { available: true }, memory: { available: true, pinned: true } }}
				hasMore={false}
				onToggle={() => undefined}
			/>,
		);
		expect(markup).toContain(">Memory<");
		for (const label of ["Artifacts", "Changes", "Files", "More"])
			expect(markup).not.toContain(`>${label}<`);
	});

	test("uses the shared conversation composer without folder or planning controls", () => {
		const markup = renderToStaticMarkup(
			<SessionComposer
				experience="chat"
				mode="session"
				sessionId="chat"
				timeline={emptyTimeline()}
				pending={false}
				queued={[]}
				models={[]}
				modelLoadState="ready"
				modelSwitching={false}
				onLoadModels={() => undefined}
				onOpenProviders={() => undefined}
				onPickModel={() => undefined}
				onSend={() => undefined}
				onAbort={() => undefined}
				onSteer={() => undefined}
				onFollowUp={() => undefined}
				branchLabel="internal-branch"
				onTogglePlanMode={() => undefined}
			/>,
		);
		expect(markup).not.toContain("internal-branch");
		expect(markup).not.toContain('aria-label="Checkout"');
		expect(markup).not.toContain('aria-label="Plan mode"');
		expect(markup).toContain('aria-label="Attach files"');
	});

	test("new Chat is ready without a folder and has conversational copy", () => {
		const markup = renderToStaticMarkup(
			<SessionStartView
				experience="chat"
				onListDirectories={async () => {
					throw new Error("unused");
				}}
				onListCheckouts={async () => {
					throw new Error("unused");
				}}
				onCreateWorktree={async () => {
					throw new Error("unused");
				}}
				onStart={() => undefined}
				models={[]}
				modelLoadState="ready"
				onLoadModelsForDirectory={() => undefined}
				onOpenProviders={() => undefined}
				onPickModel={() => undefined}
			/>,
		);
		expect(markup).toContain('placeholder="Ask anything"');
		expect(markup).not.toContain('aria-label="Choose folder"');
		expect(markup).not.toContain('aria-label="Checkout"');
		expect(markup).toContain('aria-label="Start"');
	});

	test("discovers Chat models and creates a Chat without sending a cwd", async () => {
		const requests: Record<string, unknown>[] = [];
		const client = {
			send: async (request: Record<string, unknown>) => {
				requests.push(request);
				if (request.command === "listModelsForDirectory") return { models: [], status: "ready" };
				if (request.command === "newSession") return { sessionId: "chat", path: "/chat" };
				throw new Error(`unexpected ${request.command}`);
			},
		};
		useStore.setState({
			client: client as never,
			status: "open",
			selectSession: async () => undefined,
			refreshSessions: async () => undefined,
			activeConnection: null,
		});
		await useStore.getState().loadModelsForDirectory(undefined, "chat");
		expect(await useStore.getState().createSession(undefined, "chat")).toBe("chat");
		expect(requests).toEqual([
			{ command: "listModelsForDirectory", experience: "chat" },
			{ command: "newSession", experience: "chat" },
		]);
	});

	test("Chat settings never inherit a Code folder and discard superseded profile responses", async () => {
		const requests: Record<string, unknown>[] = [];
		const oldCode = Promise.withResolvers<unknown>();
		const personal = {
			tabs: [],
			descriptors: [],
			values: [],
			files: { global: "global", project: "personal", globalExists: true, projectExists: true },
		};
		const saved = { ...personal, files: { ...personal.files, projectExists: false } };
		const client = {
			send: async (request: Record<string, unknown>) => {
				requests.push(request);
				if (request.cwd === "/code") return oldCode.promise;
				return request.command === "setSettingForDirectory" ? saved : personal;
			},
		};
		useStore.setState({
			client: client as never,
			status: "open",
			selectedSessionId: null,
			newSessionCwd: "/code",
		});
		const loadingCode = useStore.getState().loadSettingsForDirectory("/code");
		await useStore.getState().loadSettingsForDirectory(undefined, "chat");
		oldCode.resolve({ settings: [{ key: "old-code" }] });
		await loadingCode;
		expect(useStore.getState().settings).toEqual(personal);
		expect(useStore.getState().settingsCwd).toBeNull();
		expect(useStore.getState().settingsExperience).toBe("chat");
		await useStore
			.getState()
			.setSettingForDirectory(undefined, "global", "model", "chat-model", "chat");
		expect(useStore.getState().settings).toEqual(saved);
		expect(requests).toEqual([
			{ command: "getSettingsForDirectory", cwd: "/code" },
			{ command: "getSettingsForDirectory", experience: "chat" },
			{
				command: "setSettingForDirectory",
				experience: "chat",
				scope: "global",
				key: "model",
				value: "chat-model",
			},
		]);
	});

	test("a delayed Chat settings write cannot replace a Code snapshot", async () => {
		const pendingWrite = Promise.withResolvers<unknown>();
		const code = {
			tabs: [],
			descriptors: [],
			values: [],
			files: { global: "global", project: "/code", globalExists: true, projectExists: true },
		};
		const client = {
			send: async (request: Record<string, unknown>) =>
				request.command === "setSettingForDirectory" ? pendingWrite.promise : code,
		};
		useStore.setState({
			client: client as never,
			status: "open",
			settingsCwd: null,
			settingsExperience: "chat",
		});
		const writing = useStore
			.getState()
			.setSettingForDirectory(undefined, "global", "model", "chat-model", "chat");
		useStore.setState({ settings: code, settingsCwd: null, settingsExperience: "code" });
		pendingWrite.resolve({ settings: [{ key: "late-chat" }] });
		await writing;
		expect(useStore.getState().settings).toEqual(code);
		expect(useStore.getState().settingsCwd).toBeNull();
		expect(useStore.getState().settingsExperience).toBe("code");
	});

	test("reconnect refreshes Chat settings without the remembered Code cwd", async () => {
		const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: { getItem: () => "chat" },
		});
		const requests: Record<string, unknown>[] = [];
		const client = {
			send: async (request: Record<string, unknown>) => {
				requests.push(request);
				if (request.command === "listSessions")
					return { sessions: [], skippedProjects: 0, streamingSessionIds: [] };
				if (request.command === "listModelsForDirectory") return { models: [], status: "ready" };
				return { tabs: [], descriptors: [], values: [], files: {} };
			},
		};
		try {
			useStore.setState({
				client: client as never,
				status: "open",
				selectedSessionId: null,
				newSessionCwd: "/code",
				settingsCwd: null,
				settingsExperience: "chat",
			});
			await useStore.getState().resync();
			expect(requests).toContainEqual({ command: "getSettingsForDirectory", experience: "chat" });
			expect(requests.some((request) => request.cwd === "/code")).toBe(false);
		} finally {
			if (previous) Object.defineProperty(globalThis, "localStorage", previous);
			else Reflect.deleteProperty(globalThis, "localStorage");
		}
	});
});
