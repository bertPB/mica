/**
 * Settings that belong to this web UI, not to omp.
 *
 * Everything in the settings dialog otherwise comes from omp's own schema and is
 * written back to a `config.yml`. These are different: they change how this browser
 * draws a session, omp never reads them, and no other client should inherit them. So
 * they live in this browser and never travel to the server.
 *
 * The descriptors here are hand-written on purpose. omp cannot describe a setting it
 * does not have, so there is nothing to generate from.
 */
import { create } from "zustand";
import { persist } from "zustand/middleware";
import {
	ACCENT_CHOICES,
	type AccentChoice,
	DEFAULT_ACCENT,
	DEFAULT_MODE,
	GUI_SETTINGS_STORAGE_KEY,
	isAccentChoice,
	type ModeChoice,
	resolveStoredMode,
} from "./appearance.ts";
import { safeStorage } from "./safe-storage.ts";

/**
 * Named rather than two numbers, because the pair is one decision.
 *
 * Quality and width trade the same thing against each other, and a person choosing
 * separately would mostly find combinations that are worse than these three.
 */
export type BrowserStreamChoice = "sharp" | "balanced" | "light";

export const BROWSER_STREAM_SETTINGS: Record<
	BrowserStreamChoice,
	{ quality: number; maxWidth: number }
> = {
	sharp: { quality: 80, maxWidth: 1440 },
	balanced: { quality: 60, maxWidth: 1024 },
	light: { quality: 40, maxWidth: 720 },
};

export function isBrowserStreamChoice(value: unknown): value is BrowserStreamChoice {
	return value === "sharp" || value === "balanced" || value === "light";
}
export type GuiSettings = {
	/**
	 * Every agent action starts closed, so a turn reads as a list of steps instead of
	 * a wall of tool output. The rows are still there and still open on a click.
	 */
	collapseAgentActions: boolean;
	/**
	 * Reasoning blocks are not drawn at all. The text still arrives and is still
	 * searchable; this only stops it from taking room in the transcript.
	 */
	hideReasoning: boolean;
	/** Light, dark, or follow the operating system. */
	mode: ModeChoice;
	/** The local accent preset used by the browser UI. */
	accentColor: AccentChoice;
	/** Show what is left of each provider's limit under the new session box. */
	usageOnStart: boolean;
	/**
	 * Post a notice to the operating system as a browser notification.
	 *
	 * Off until you switch it on. A browser only grants the permission from a click,
	 * and asking for it unbidden is rude. Switching this on is that click.
	 *
	 * Only this one needs permission. Marking the tab and playing a sound do not.
	 */
	notificationsEnabled: boolean;
	/** Tell me when the agent finishes a turn. */
	notifyOnTurnEnd: boolean;
	/** Tell me when the agent stops with an error. */
	notifyOnFailure: boolean;
	/** Tell me when the agent stops and waits for me to answer. */
	notifyOnDecision: boolean;
	/** Tell me when the agent asks me a question. */
	notifyOnQuestion: boolean;
	/** Play a short sound with every notice. */
	notifySound: boolean;
	/**
	 * How much a watched browser page costs on the wire.
	 *
	 * The server may be nowhere near the client, and only the client knows which.
	 * Measured on a 1500x1000 page: `balanced` gives about a 54KB frame, and an idle
	 * page sends nothing at all, because frames are only produced on a repaint.
	 */
	browserStream: BrowserStreamChoice;
};

export type GuiSettingKey = keyof GuiSettings;

export const GUI_SETTING_DEFAULTS: GuiSettings = {
	collapseAgentActions: false,
	hideReasoning: false,
	mode: DEFAULT_MODE,
	accentColor: DEFAULT_ACCENT,
	usageOnStart: true,
	notificationsEnabled: false,
	notifyOnTurnEnd: true,
	notifyOnFailure: true,
	notifyOnDecision: true,
	notifyOnQuestion: true,
	notifySound: false,
	browserStream: "balanced",
};

/**
 * The dialog category these sit under.
 *
 * The id cannot collide with an omp tab id, which are lowercase words like `model` and
 * `context`. Naming it after the product keeps it clear whose setting it is.
 */
export const GUI_SETTINGS_TAB = { id: "mica", label: "Interface" } as const;
export const GUI_MODELS_TAB = { id: "mica-models", label: "Models" } as const;
export const GUI_PROVIDERS_TAB = { id: "mica-providers", label: "Providers" } as const;
export const GUI_AGENTS_TAB = { id: "mica-agents", label: "Agents" } as const;
export const GUI_SKILLS_TAB = { id: "mica-skills", label: "Skills" } as const;
export const GUI_MARKETPLACE_TAB = { id: "mica-marketplace", label: "Marketplace" } as const;
/** MCP servers, reported by the adapter for the selected conversation. */
export const GUI_MCP_TAB = { id: "mica-mcp", label: "MCP" } as const;

type GuiSettingDescriptorBase<K extends GuiSettingKey> = {
	key: K;
	label: string;
	description: string;
	/** Matches the group heading style of the generated tabs. */
	group: string;
};

export type GuiSettingDescriptor =
	| (GuiSettingDescriptorBase<
			| "collapseAgentActions"
			| "hideReasoning"
			| "usageOnStart"
			| "notifyOnTurnEnd"
			| "notifyOnFailure"
			| "notifyOnDecision"
			| "notifyOnQuestion"
			| "notifySound"
	  > & {
			control: "boolean";
	  })
	| (GuiSettingDescriptorBase<"notificationsEnabled"> & { control: "notifications" })
	| (GuiSettingDescriptorBase<"browserStream"> & { control: "browserStream" })
	| (GuiSettingDescriptorBase<"mode"> & { control: "mode" })
	| (GuiSettingDescriptorBase<"accentColor"> & {
			control: "accent";
			choices: typeof ACCENT_CHOICES;
	  });

/**
 * Order is the order they are drawn in.
 *
 * The descriptions are not drawn. This pane is label and control, and the control
 * shows the state. They stay here because search reads them.
 */
export const GUI_SETTING_DESCRIPTORS: readonly GuiSettingDescriptor[] = [
	{
		key: "mode",
		control: "mode",
		label: "Mode",
		description: "Draw light, draw dark, or follow the operating system.",
		group: "Appearance",
	},
	{
		key: "accentColor",
		control: "accent",
		choices: ACCENT_CHOICES,
		label: "Accent",
		description: "The colour of focus, of your own messages, and of the one committing button.",
		group: "Appearance",
	},
	{
		key: "usageOnStart",
		control: "boolean",
		label: "Usage on the new session page",
		description: "Show how much of each provider's weekly or session limit is used.",
		group: "Appearance",
	},
	{
		key: "notificationsEnabled",
		control: "notifications",
		label: "System notifications",
		description:
			"Post a notice to the operating system. Your browser must grant permission, and it only grants it from a click.",
		group: "Notifications",
	},
	{
		key: "notifyOnTurnEnd",
		control: "boolean",
		label: "When a turn finishes",
		description: "Tell me when the agent stops working and nothing went wrong.",
		group: "Notifications",
	},
	{
		key: "notifyOnFailure",
		control: "boolean",
		label: "When a turn fails",
		description: "Tell me when the agent stops because something went wrong.",
		group: "Notifications",
	},
	{
		key: "notifyOnDecision",
		control: "boolean",
		label: "When something waits on me",
		description: "Tell me when the agent cannot go on until I approve a tool call or a plan.",
		group: "Notifications",
	},
	{
		key: "notifyOnQuestion",
		control: "boolean",
		label: "When the agent asks me something",
		description: "Tell me when the agent stops to ask a question and waits for my answer.",
		group: "Notifications",
	},
	{
		key: "notifySound",
		control: "boolean",
		label: "Play a sound",
		description: "Play a short sound with every notice. This needs no permission.",
		group: "Notifications",
	},
	{
		key: "collapseAgentActions",
		control: "boolean",
		label: "Collapse agent actions",
		description:
			"Start every tool step closed. This covers read, bash, grep and the rest. Click a step to open it.",
		group: "Transcript",
	},
	{
		key: "hideReasoning",
		control: "boolean",
		label: "Hide reasoning",
		description: "Never draw reasoning blocks. The model still reasons; you just do not see it.",
		group: "Transcript",
	},
	{
		key: "browserStream",
		control: "browserStream",
		label: "Browser stream",
		description:
			"How sharp the live browser page is, against what it costs to send. Turn it down when the server is not on your network. An idle page sends nothing either way.",
		group: "Browser",
	},
];

/** Search the interface settings the same way the generated ones are searched. */
export function matchesGuiQuery(descriptor: GuiSettingDescriptor, query: string): boolean {
	const needle = query.trim().toLowerCase();
	if (needle.length === 0) return true;
	return (
		descriptor.key.toLowerCase().includes(needle) ||
		descriptor.label.toLowerCase().includes(needle) ||
		descriptor.description.toLowerCase().includes(needle)
	);
}

/**
 * Rebuild the state from whatever was stored.
 *
 * Storage is not trusted. It survives a downgrade, a hand edit, and a half-written
 * envelope, so every field is checked and anything unrecognised falls back to its
 * default. A bad value used to reach the pane and throw there instead.
 *
 * The mode is the one field with history: it had a storage key of its own before it
 * became an interface setting. A browser that still has that key keeps the mode it was
 * using, and the key is never written again.
 */
export function mergeGuiSettings(persisted: unknown, current: GuiSettings): GuiSettings {
	const saved = (
		typeof persisted === "object" && persisted !== null && !Array.isArray(persisted)
			? persisted
			: {}
	) as Partial<Record<GuiSettingKey, unknown>>;
	const flag = (value: unknown, fallback: boolean): boolean =>
		typeof value === "boolean" ? value : fallback;
	return {
		collapseAgentActions: flag(saved.collapseAgentActions, current.collapseAgentActions),
		hideReasoning: flag(saved.hideReasoning, current.hideReasoning),
		mode: resolveStoredMode(saved.mode),
		accentColor: isAccentChoice(saved.accentColor) ? saved.accentColor : current.accentColor,
		usageOnStart: flag(saved.usageOnStart, current.usageOnStart),
		notificationsEnabled: flag(saved.notificationsEnabled, current.notificationsEnabled),
		notifyOnTurnEnd: flag(saved.notifyOnTurnEnd, current.notifyOnTurnEnd),
		notifyOnFailure: flag(saved.notifyOnFailure, current.notifyOnFailure),
		notifyOnDecision: flag(saved.notifyOnDecision, current.notifyOnDecision),
		notifyOnQuestion: flag(saved.notifyOnQuestion, current.notifyOnQuestion),
		notifySound: flag(saved.notifySound, current.notifySound),
		browserStream: isBrowserStreamChoice(saved.browserStream)
			? saved.browserStream
			: current.browserStream,
	};
}

type GuiSettingsStore = GuiSettings & {
	setGuiSetting: <K extends GuiSettingKey>(key: K, value: GuiSettings[K]) => void;
};

export const useGuiSettings = create<GuiSettingsStore>()(
	persist<GuiSettingsStore, [], [], GuiSettings>(
		(set) => ({
			...GUI_SETTING_DEFAULTS,
			setGuiSetting: (key, value) => set({ [key]: value } as Partial<GuiSettings>),
		}),
		{
			name: GUI_SETTINGS_STORAGE_KEY,
			storage: {
				getItem: (name) => {
					const raw = safeStorage().getItem(name);
					// safeStorage's own getItem is always synchronous; the wider return type
					// on StateStorage only exists to allow an async backing store.
					return typeof raw === "string" ? JSON.parse(raw) : null;
				},
				setItem: (name, value) => safeStorage().setItem(name, JSON.stringify(value)),
				removeItem: (name) => safeStorage().removeItem(name),
			},
			// The action is not state. Everything else here is a preference worth keeping.
			partialize: (state) => ({
				collapseAgentActions: state.collapseAgentActions,
				hideReasoning: state.hideReasoning,
				mode: state.mode,
				accentColor: state.accentColor,
				usageOnStart: state.usageOnStart,
				notificationsEnabled: state.notificationsEnabled,
				notifyOnTurnEnd: state.notifyOnTurnEnd,
				notifyOnFailure: state.notifyOnFailure,
				notifyOnDecision: state.notifyOnDecision,
				notifyOnQuestion: state.notifyOnQuestion,
				notifySound: state.notifySound,
				browserStream: state.browserStream,
			}),
			merge: (persisted, current) => ({ ...current, ...mergeGuiSettings(persisted, current) }),
		},
	),
);
