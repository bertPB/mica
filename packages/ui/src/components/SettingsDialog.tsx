import type {
	ModelInfo,
	SettingDescriptor,
	SettingScope,
	SettingsSnapshot,
	SettingValueView,
} from "@mica/protocol";
import { useIsPresent } from "motion/react";
import { type MutableRefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useBackClose } from "../lib/back-close.ts";
import {
	GUI_MODELS_TAB,
	GUI_SETTING_DESCRIPTORS,
	type GuiSettingDescriptor,
	matchesGuiQuery,
} from "../lib/gui-settings.ts";
import { isLocalServer, useLocalServer } from "../lib/local-server.ts";
import { modelKey } from "../lib/models.ts";
import { hasThisPc } from "../lib/this-pc.ts";
import { topLayer } from "../lib/top-layer.ts";
import { useUpdate } from "../lib/update.ts";
import { useStore } from "../store.ts";
import { AgentsSettingsSection } from "./AgentsSettingsSection.tsx";
import { BrowserSignInsSection } from "./BrowserSignInsSettings.tsx";
import { GitHubLoginRows, gitHubLoginDescription, useGitHubLogin } from "./GitHubLoginSettings.tsx";
import { GitIdentityRows, useGitIdentity } from "./GitIdentitySettings.tsx";
import {
	LOCAL_SERVER_TERMS,
	LOCAL_SERVER_TITLE,
	type LocalServerActions,
	LocalServerRows,
} from "./LocalServerSettings.tsx";
import { MarketplaceSettingsSection } from "./MarketplaceSettingsSection.tsx";
import { McpSettingsSection } from "./McpSettingsSection.tsx";
import { UPDATE_TERMS, UPDATE_TITLE, UpdateRows } from "./MicaUpdate.tsx";
import { ModelsSettingsSection, matchesModelQuery } from "./ModelsSettingsSection.tsx";
import { matchesProviderQuery, ProvidersSettingsSection } from "./ProvidersSettingsSection.tsx";
import { SERVER_UPDATE_TERMS, SERVER_UPDATE_TITLE, ServerUpdateRows } from "./ServerUpdate.tsx";
import { SettingsNav } from "./SettingsNav.tsx";
import { SettingsPage, SettingsSheet } from "./SettingsPage.tsx";
import {
	AdmissionSettingsSection,
	GuiSettingRow,
	SettingRow,
	settingValueForScope,
} from "./SettingsRows.tsx";
import { SkillsSettingsSection } from "./SkillsSettingsSection.tsx";
import {
	type SettingsEntry,
	SettingsFrameContext,
	type SettingsFrameState,
	type SettingsGroup,
} from "./settings-frame.ts";
import { PcRootsSection, ThisPcRows } from "./ThisPcSettings.tsx";
import { ConfirmDialog } from "./ui/ConfirmDialog.tsx";

/**
 * Match a setting against a search box.
 *
 * Key, label, and description all count: a user looking for "approval" should find
 * `tools.approvalMode` whether they remember its name or only what it does.
 */
export function matchesQuery(descriptor: SettingDescriptor, query: string): boolean {
	const needle = query.trim().toLowerCase();
	if (needle.length === 0) return true;
	return (
		descriptor.key.toLowerCase().includes(needle) ||
		descriptor.label.toLowerCase().includes(needle) ||
		descriptor.description.toLowerCase().includes(needle)
	);
}

/**
 * Order settings within a tab the way omp does.
 *
 * `TAB_GROUPS` gives the group ordering; anything ungrouped renders first, which is
 * what omp's own panel does.
 */
export function groupSettings(
	descriptors: SettingDescriptor[],
	groups: string[],
): Array<{ group: string | undefined; items: SettingDescriptor[] }> {
	const buckets = new Map<string | undefined, SettingDescriptor[]>();
	for (const descriptor of descriptors) {
		const bucket = buckets.get(descriptor.group) ?? [];
		bucket.push(descriptor);
		buckets.set(descriptor.group, bucket);
	}

	const ordered: Array<{ group: string | undefined; items: SettingDescriptor[] }> = [];
	const ungrouped = buckets.get(undefined);
	if (ungrouped) ordered.push({ group: undefined, items: ungrouped });
	for (const group of groups) {
		const items = buckets.get(group);
		if (items) ordered.push({ group, items });
	}
	// A group omp did not list still has to appear, or its settings vanish.
	for (const [group, items] of buckets) {
		if (group === undefined || groups.includes(group)) continue;
		ordered.push({ group, items });
	}
	return ordered;
}

/** Group interface settings in first-seen order. */
export function groupGuiSettings(
	descriptors: readonly GuiSettingDescriptor[],
): Array<{ group: string; items: GuiSettingDescriptor[] }> {
	const buckets = new Map<string, GuiSettingDescriptor[]>();
	for (const descriptor of descriptors) {
		const bucket = buckets.get(descriptor.group) ?? [];
		bucket.push(descriptor);
		buckets.set(descriptor.group, bucket);
	}
	return Array.from(buckets, ([group, items]) => ({ group, items }));
}

/** What a search for the desktop's This PC settings can match. */
const PC_SETTINGS_TERMS =
	"this pc allow agent sessions on this pc default folder for new clones repository roots";

const GIT_IDENTITY_TITLE = "Git commits on the server";

/** Calls `proceed`, after asking first when that would lose an unsaved edit. */
export type SettingsLeaveGuard = (proceed: () => void) => void;

type Props = {
	snapshot: SettingsSnapshot | undefined;
	error: string | undefined;
	onSet: (scope: SettingScope, key: string, value: unknown) => void;
	onClose: () => void;
	frame?: { nav: HTMLElement; page: HTMLElement; width: number };
	/* Lets the app ask before something outside Settings replaces it. */
	guardRef?: MutableRefObject<SettingsLeaveGuard>;
	initialGroup?: SettingsGroup;
	localServer?: LocalServerActions | undefined;
};

/**
 * The settings workspace combines server-published descriptors with mica-owned sections.
 *
 * The server keeps descriptors hand-authored because base Pi has no runtime schema.
 * The browser-owned sections add the controls that do not belong in a settings file.
 */
export function SettingsDialog({
	snapshot,
	error,
	onSet,
	onClose,
	frame,
	guardRef,
	initialGroup = "General",
	localServer,
}: Props) {
	const present = useIsPresent();
	const [group, setGroup] = useState<SettingsGroup>(initialGroup);
	const [section, setSection] = useState("");
	const pageRef = useRef<HTMLDivElement>(null);
	const client = useStore((state) => state.client);
	const modelCatalogs = useStore((state) => state.models);
	const modelLoadStates = useStore((state) => state.modelLoadStates);
	const newSessionModels = useStore((state) => state.newSessionModels);
	const hiddenModels = useStore((state) => state.hiddenModels);
	const setHiddenModels = useStore((state) => state.setHiddenModels);
	const providerAuth = useStore((state) => state.providerAuth);
	const mcpStatusBySession = useStore((state) => state.mcpStatus);
	const selectedSessionId = useStore((state) => state.selectedSessionId);
	const settingsCwd = useStore((state) => state.settingsCwd);
	const settingsExperience = useStore((state) => state.settingsExperience);
	const chat = settingsExperience === "chat";
	const mcpCwd = chat ? undefined : (settingsCwd ?? undefined);
	const mcpStatus = selectedSessionId ? mcpStatusBySession[selectedSessionId] : undefined;
	const mcpLog = useStore((state) =>
		selectedSessionId ? state.mcpLog[selectedSessionId] : undefined,
	);
	const mcpSessionRunning = useStore((state) =>
		selectedSessionId ? state.timelines[selectedSessionId]?.streaming === true : false,
	);
	const sendPrompt = useStore((state) => state.sendPrompt);
	const loadProviderAuth = useStore((state) => state.loadProviderAuth);
	const providerAuthError = useStore((state) => state.providerAuthError);
	const providerErrorMessage = providerAuthError?.message;
	const githubLogin = useGitHubLogin();
	const gitIdentity = useGitIdentity(githubLogin?.account);
	const local = useLocalServer((state) => state.local);
	const connectedUrl = useStore((state) => state.activeConnection?.serverUrl);
	/*
	 * Global, because that is where nearly every setting is actually kept. Opening on
	 * the project scope showed a file most projects do not have, so the panel's first
	 * state was a list of settings none of which were set.
	 */
	const [scope, setScope] = useState<SettingScope>("global");
	const [query, setQuery] = useState("");
	const searchRef = useRef<HTMLInputElement>(null);
	const dirty = useRef({ mcp: false, skill: false });
	const onMcpDirtyChange = useCallback((value: boolean) => {
		dirty.current.mcp = value;
	}, []);
	const onSkillDirtyChange = useCallback((value: boolean) => {
		dirty.current.skill = value;
	}, []);
	/* A section holds its own draft, so discarding one mounts the sections afresh. */
	const [discards, setDiscards] = useState(0);
	/* The way out that waits on "Discard unsaved edits?"; nothing moves until it is answered. */
	const [leaving, setLeaving] = useState<{ edits: string; proceed: () => void } | null>(null);
	const leave = useCallback<SettingsLeaveGuard>((proceed) => {
		const { mcp, skill } = dirty.current;
		if (!mcp && !skill) proceed();
		else setLeaving({ edits: mcp && skill ? "MCP and skill" : mcp ? "MCP" : "skill", proceed });
	}, []);
	useEffect(() => {
		if (!guardRef) return;
		guardRef.current = leave;
		return () => {
			guardRef.current = (proceed) => proceed();
		};
	}, [guardRef, leave]);

	const requestClose = useCallback(() => {
		leave(onClose);
	}, [leave, onClose]);

	// The store drops the list with the connection, and Settings can be open before there is one.
	const connected = useStore((state) => state.status === "open");
	useEffect(() => {
		if (connected) void loadProviderAuth();
	}, [connected, loadProviderAuth]);

	const framed = frame !== undefined;
	useBackClose(!framed && leaving === null, requestClose);
	useEffect(() => {
		if (!present) return;
		const handleKeyDown = (event: KeyboardEvent) => {
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
				event.preventDefault();
				event.stopImmediatePropagation();
				window.requestAnimationFrame(() => searchRef.current?.focus());
				return;
			}
			if (event.key !== "Escape") return;
			// A dialog over Settings, the question above among them, answers its own Escape.
			if (topLayer()) return;
			event.preventDefault();
			event.stopImmediatePropagation();
			requestClose();
		};

		window.addEventListener("keydown", handleKeyDown, true);
		return () => window.removeEventListener("keydown", handleKeyDown, true);
	}, [requestClose, present]);

	const availableModels = useMemo(() => {
		const byKey = new Map<string, ModelInfo>();
		for (const [sessionId, models] of Object.entries(modelCatalogs)) {
			// An idle catalog was invalidated and nobody is refetching it, so it may list a removed provider.
			if (modelLoadStates[sessionId] === "idle") continue;
			for (const model of models) byKey.set(modelKey(model), model);
		}
		for (const model of newSessionModels) byKey.set(modelKey(model), model);
		return Array.from(byKey.values());
	}, [modelCatalogs, modelLoadStates, newSessionModels]);

	const updateHiddenModels = useCallback(
		(update: (hidden: Set<string>) => void) => {
			const next = new Set(useStore.getState().hiddenModels);
			update(next);
			void setHiddenModels([...next]).catch(() => undefined);
		},
		[setHiddenModels],
	);
	const setModelVisibility = useCallback(
		(model: ModelInfo, visible: boolean) => {
			updateHiddenModels((next) => {
				if (visible) next.delete(modelKey(model));
				else next.add(modelKey(model));
			});
		},
		[updateHiddenModels],
	);
	const setProviderVisibility = useCallback(
		(models: readonly ModelInfo[], visible: boolean) => {
			const providers = new Set(models.map((model) => model.provider));
			updateHiddenModels((next) => {
				for (const model of availableModels) {
					if (!providers.has(model.provider)) continue;
					if (visible) next.delete(modelKey(model));
					else next.add(modelKey(model));
				}
			});
		},
		[availableModels, updateHiddenModels],
	);

	const values = useMemo(() => {
		const map = new Map<string, SettingValueView>();
		for (const view of snapshot?.values ?? []) map.set(view.key, view);
		return map;
	}, [snapshot]);
	const visibleDescriptors = useMemo(
		() => (snapshot?.descriptors ?? []).filter(({ key }) => key !== "display.smoothStreaming"),
		[snapshot],
	);
	const modelSettings = useMemo(() => {
		const descriptors = new Map(
			(snapshot?.descriptors ?? []).map((descriptor) => [descriptor.key, descriptor] as const),
		);
		const read = (key: string): unknown => {
			const descriptor = descriptors.get(key);
			return descriptor ? settingValueForScope(descriptor, values.get(key), scope) : undefined;
		};
		return {
			defaultProvider: read("defaultProvider"),
			defaultModel: read("defaultModel"),
			defaultThinkingLevel: read("defaultThinkingLevel"),
			modelRoles: read("modelRoles"),
			modelThinkingLevels: read("modelThinkingLevels"),
		};
	}, [snapshot, scope, values]);

	const serverUpdate = useStore((state) => state.serverUpdate);
	const hasUpdate = useUpdate((state) => state.update !== null);
	const q = query.trim();
	const needle = q.toLowerCase();
	const entries: SettingsEntry[] = [];
	for (const part of groupGuiSettings(
		GUI_SETTING_DESCRIPTORS.filter((item) => !q || matchesGuiQuery(item, q)),
	))
		entries.push({
			group: "General",
			title: part.group,
			content: part.items.map((item) => <GuiSettingRow key={item.key} descriptor={item} />),
		});
	if (hasUpdate && (!q || UPDATE_TERMS.includes(needle)))
		entries.push({ group: "General", title: UPDATE_TITLE, content: <UpdateRows /> });
	if (serverUpdate && (!q || SERVER_UPDATE_TERMS.includes(needle))) {
		const entry: SettingsEntry = {
			group: "General",
			title: SERVER_UPDATE_TITLE,
			content: <ServerUpdateRows update={serverUpdate} />,
		};
		// What Show in the sidebar leads to is the first thing on the page.
		if (serverUpdate.newer) entries.unshift(entry);
		else entries.push(entry);
	}
	if (localServer && local?.url && (!q || LOCAL_SERVER_TERMS.includes(needle)))
		entries.push({
			group: "General",
			title: LOCAL_SERVER_TITLE,
			content: <LocalServerRows actions={localServer} />,
		});
	if (hasThisPc() && (!q || PC_SETTINGS_TERMS.includes(needle))) {
		entries.push({
			group: "General",
			title: "This PC",
			content: <ThisPcRows withAccess={!isLocalServer(local, connectedUrl)} />,
		});
		entries.push({
			group: "General",
			title: "Repository roots",
			ownHead: true,
			content: <PcRootsSection />,
		});
	}
	if (githubLogin && (!q || "github sign in account login".includes(needle)))
		entries.push({
			group: "General",
			title: "GitHub",
			description: gitHubLoginDescription(githubLogin),
			content: <GitHubLoginRows login={githubLogin} />,
		});
	if (
		gitIdentity &&
		(!q || `${GIT_IDENTITY_TITLE} name email address`.toLowerCase().includes(needle))
	)
		entries.push({
			group: "General",
			title: GIT_IDENTITY_TITLE,
			description: gitIdentity.identity.fixed ? "Set by the server's environment." : undefined,
			content: <GitIdentityRows {...gitIdentity} />,
		});
	if (!q || "browser sign-ins".includes(needle))
		entries.push({
			group: "General",
			title: "Browser sign-ins",
			ownHead: true,
			content: <BrowserSignInsSection />,
		});
	const providers = q ? providerAuth.filter((item) => matchesProviderQuery(item, q)) : providerAuth;
	if (!q || providers.length)
		entries.push({
			group: "Models & providers",
			title: "Providers",
			ownHead: true,
			content: <ProvidersSettingsSection providers={providers} showMatches={!!q} />,
		});
	const modelHits = new Set(
		q
			? visibleDescriptors
					.filter((item) => item.tab === GUI_MODELS_TAB.id && matchesQuery(item, q))
					.map((item) => item.key)
			: [],
	);
	/* Per-model effort overrides are edited in the picker; every other model key is a role. */
	const pickerHit = modelHits.delete("modelThinkingLevels");
	const matchedModels = q
		? availableModels.filter((item) => matchesModelQuery(item, q))
		: availableModels;
	const modelList = pickerHit && !matchedModels.length ? availableModels : matchedModels;
	const modelEditor = (roles: boolean) => (
		<ModelsSettingsSection
			models={roles ? [] : modelList}
			allModels={availableModels}
			hiddenModels={hiddenModels}
			onSetModelVisibility={setModelVisibility}
			onSetProviderVisibility={setProviderVisibility}
			showRoleEditor={roles}
			defaultProvider={
				typeof modelSettings.defaultProvider === "string"
					? modelSettings.defaultProvider
					: undefined
			}
			defaultModel={
				typeof modelSettings.defaultModel === "string" ? modelSettings.defaultModel : undefined
			}
			defaultThinkingLevel={modelSettings.defaultThinkingLevel}
			modelRoles={modelSettings.modelRoles}
			modelThinkingLevels={modelSettings.modelThinkingLevels}
			onSetSetting={(key, value) => onSet(scope, key, value)}
		/>
	);
	if (!q || "model roles".includes(needle) || modelHits.size > 0)
		entries.push({
			group: "Models & providers",
			title: "Model roles",
			ownHead: true,
			content: modelEditor(true),
		});
	if (!q || modelList.length)
		entries.push({
			group: "Models & providers",
			title: "Model picker",
			ownHead: true,
			content: modelEditor(false),
		});
	for (const entry of snapshot?.tabs ?? []) {
		if (entry.id === GUI_MODELS_TAB.id) continue;
		for (const part of groupSettings(
			visibleDescriptors.filter((item) => item.tab === entry.id && (!q || matchesQuery(item, q))),
			entry.groups ?? [],
		))
			entries.push({
				group: "Agent behaviour",
				title: part.group ?? entry.label,
				content: part.items.map((descriptor) =>
					descriptor.key === "admission" ? (
						<AdmissionSettingsSection
							key={descriptor.key}
							value={values.get(descriptor.key)?.global ?? descriptor.defaultValue}
							onSet={(value) => onSet("global", "admission", value)}
						/>
					) : (
						<SettingRow
							key={descriptor.key}
							descriptor={descriptor}
							view={values.get(descriptor.key)}
							scope={scope}
							onSet={(key, value) => onSet(scope, key, value)}
						/>
					),
				),
			});
	}
	if (!q || "mcp servers".includes(needle))
		entries.push({
			group: "Extensions",
			title: "MCP servers",
			ownHead: true,
			content: (
				<McpSettingsSection
					key={`${mcpCwd}:${selectedSessionId}:${scope}:${discards}`}
					client={client}
					cwd={mcpCwd}
					experience={settingsExperience}
					scope={chat ? "global" : scope}
					sessionId={selectedSessionId}
					onDirtyChange={onMcpDirtyChange}
					status={mcpStatus}
					log={mcpLog}
					running={mcpSessionRunning}
					onReconnect={
						selectedSessionId
							? (name) => sendPrompt(`/mcp reconnect ${name}`, [], selectedSessionId)
							: undefined
					}
				/>
			),
		});
	if (!q || group === "Extensions" || "skills".includes(needle))
		entries.push({
			group: "Extensions",
			title: "Skills",
			ownHead: true,
			content: (
				<SkillsSettingsSection
					key={`${chat}:${settingsCwd}:${scope}:${discards}`}
					cwd={settingsCwd}
					chat={chat}
					scope={chat ? "project" : scope}
					query={query}
					onDirtyChange={onSkillDirtyChange}
					onClearQuery={() => setQuery("")}
				/>
			),
		});
	if (!q || group === "Extensions" || "marketplace".includes(needle))
		entries.push({
			group: "Extensions",
			title: "Marketplace",
			ownHead: true,
			content: <MarketplaceSettingsSection cwd={settingsCwd} query={query} />,
		});
	if (!chat && (!q || "subagents".includes(needle)))
		entries.push({
			group: "Extensions",
			title: "Subagents",
			ownHead: true,
			content: <AgentsSettingsSection cwd={settingsCwd} scope={scope} models={availableModels} />,
		});
	const shownEntries = entries.filter((entry) => q || entry.group === group);
	const active = section || shownEntries[0]?.title;
	const resetScroll = () => {
		if (pageRef.current) pageRef.current.scrollTop = 0;
	};
	const state: SettingsFrameState = {
		group,
		query,
		scope,
		entries: shownEntries,
		active,
		scopeApplies: shownEntries.some(
			(entry) => entry.group !== "General" && entry.title !== "Providers",
		),
		chat,
		project: settingsCwd?.split(/[\\/]/).filter(Boolean).at(-1),
		error: error ?? providerErrorMessage,
		searchRef,
		pageRef,
		openGroup: (next) =>
			leave(() => {
				setGroup(next);
				setQuery("");
				setSection("");
				resetScroll();
			}),
		openSection: (title) => {
			setSection(title);
			pageRef.current
				?.querySelector(
					`[data-settings-index="${shownEntries.findIndex((entry) => entry.title === title)}"]`,
				)
				?.scrollIntoView({ block: "start" });
		},
		search: (next) =>
			leave(() => {
				setQuery(next);
				setSection("");
				resetScroll();
			}),
		changeScope: (next) => {
			if (next !== scope) leave(() => setScope(next));
		},
		spy: (scroller) => {
			const top = scroller.getBoundingClientRect().top + 85;
			const current = [...scroller.querySelectorAll<HTMLElement>("[data-settings-index]")].findLast(
				(element) => element.getBoundingClientRect().top <= top,
			);
			// The last section can be too short to reach the line, so the bottom of the page selects it.
			const index =
				scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4
					? shownEntries.length - 1
					: Number(current?.dataset.settingsIndex ?? 0);
			setSection(shownEntries[index]?.title ?? "");
		},
		requestClose,
	};
	return (
		<SettingsFrameContext.Provider value={state}>
			{frame ? (
				<>
					<SettingsNav host={frame.nav} />
					<SettingsPage host={frame.page} width={frame.width} />
				</>
			) : (
				<SettingsSheet />
			)}
			{leaving ? (
				<ConfirmDialog
					title={`Discard unsaved ${leaving.edits} edits?`}
					action="Discard"
					onConfirm={() => {
						setDiscards((count) => count + 1);
						leaving.proceed();
					}}
					onClose={() => setLeaving(null)}
				/>
			) : null}
		</SettingsFrameContext.Provider>
	);
}
