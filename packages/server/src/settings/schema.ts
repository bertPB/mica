/**
 * The settings mica offers, written by hand.
 *
 * This list used to be generated from omp's runtime schema, which described 453 keys
 * and produced 284 rows. Base Pi has no runtime schema: its settings are a plain
 * TypeScript interface, and its own settings screen is hand written for its terminal.
 * So there is nothing to generate from, and generating was never the right idea here
 * anyway. Most of those 284 rows changed how a terminal draws itself, and this
 * application is a web page.
 *
 * Every key below was checked against base Pi 0.84.4 in two ways. First, that a
 * running agent reads it, by finding the call site of the accessor rather than trusting
 * the name. Second, that the default written here is the default base Pi applies when
 * the key is absent, taken from the accessor itself. A row that writes a key nothing
 * reads is worse than a missing row, because it looks like it works.
 *
 * The `mica.compaction.*` keys are the exception to the first check: base Pi never
 * reads them. Mica's own compaction extension (`agent-host/src/compaction.ts`)
 * does, through the same settings files and the same project-over-global rule, and the
 * defaults here are the ones it applies when a key is absent.
 *
 * Deliberately absent, and why:
 *
 * - Terminal drawing: `terminal.*`, `tuiMode`, `fullscreen*`, `editorPaddingX`,
 *   `outputPad`, `autocompleteMaxVisible`, `showHardwareCursor`, `markdown.*`,
 *   `doubleEscapeAction`, `treeFilterMode`, `hideThinkingBlock`, `showCacheMissNotices`,
 *   `quietStartup`, `collapseChangelog`, `externalEditor`, `lastChangelogVersion`,
 *   `warnings.*`, `enableSkillCommands`. None of them can reach a browser.
 * - `theme` and `themes`: this application has its own themes, under Interface.
 * - `sessionDir`: the server passes a session directory to every child it starts, so
 *   our flag wins and this key would do nothing.
 * - `packages`: the list `pi install` maintains. Editing a package source by hand is
 *   not a setting, it is package management.
 * - `enableAnalytics` and `trackingId`: no call site anywhere in 0.84.4.
 * - `httpProxy`: same, no call site.
 */

import { MODELS_TAB_ID, type SettingDescriptor, type SettingsTab } from "@mica/protocol";

/** The levels a setting may hold. Base Pi also names `off` and `minimal`; we do not. */
const THINKING_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

const AGENT_TAB = "agent";

/**
 * Group order within the Agent tab.
 *
 * Ordered by how often someone changes them, not by how base Pi's interface happens to
 * be laid out. Conversation first, because compaction and steering are what a person
 * comes here to change. Telemetry last.
 */
const AGENT_GROUPS = [
	"Conversation",
	"Thinking",
	"Reliability",
	"Shell",
	"Images",
	"Projects",
	"Tools",
	"Resources",
	"Models",
	"Telemetry",
] as const;

type Authored = Omit<SettingDescriptor, "tab" | "secret" | "editable"> & {
	tab?: string;
	/**
	 * Whether the generic control can draw this.
	 *
	 * Defaults to true. False for a list or a map: a generated control over an
	 * arbitrary list is where this kind of interface goes wrong, so those are shown
	 * read-only rather than hidden, because a missing row implies the setting does not
	 * exist. It is **not** a permission flag. `modelRoles` is drawn by its own editor
	 * and is written through `validateSetting`'s structured rules.
	 */
	editable?: boolean;
};

function thinkingOptions(): SettingDescriptor["options"] {
	return THINKING_LEVELS.map((level) => ({ value: level, label: level }));
}

/**
 * The model keys, shown on the Models tab.
 *
 * They carry the Models tab id so the generic renderer never draws them beside the
 * agent settings. That tab has its own editor for a role and for a per-model thinking
 * level, because both are maps and neither reads well as a row.
 *
 * The `default` role is base Pi's own default rather than a copy of it, which is what
 * makes the `pi` command line and this application start a session on the same model.
 */
const MODEL_SETTINGS: Authored[] = [
	{
		key: "defaultProvider",
		type: "string",
		tab: MODELS_TAB_ID,
		group: "Default model",
		label: "Provider",
		description: "The provider a new session starts on, for example `anthropic`.",
	},
	{
		key: "defaultModel",
		type: "string",
		tab: MODELS_TAB_ID,
		group: "Default model",
		label: "Model",
		description: "The model id a new session starts on, for example `claude-opus-5`.",
	},
	{
		key: "defaultThinkingLevel",
		type: "enum",
		tab: MODELS_TAB_ID,
		group: "Default model",
		label: "Thinking level",
		description: "How much a model thinks before it answers, where the model offers a choice.",
		defaultValue: "medium",
		options: thinkingOptions(),
	},
	{
		key: "modelRoles",
		type: "record",
		tab: MODELS_TAB_ID,
		group: "Default model",
		label: "Model roles",
		editable: false,
		description:
			"Named models a session can switch to. Plan mode uses `plan`, and approving a plan " +
			"can hand the work to any role named here. Edited on the Models tab.",
	},
	{
		key: "modelThinkingLevels",
		type: "record",
		tab: MODELS_TAB_ID,
		group: "Default model",
		label: "Thinking level per model",
		editable: false,
		description:
			"A thinking level for one model, which wins over the default above. Set on each " +
			"model in the list on the Models tab.",
	},
];

const AGENT_SETTINGS: Authored[] = [
	{
		key: "admission",
		type: "record",
		group: "Reliability",
		label: "Provider request admission",
		description: "Concurrent provider requests and optional root token and cost budgets.",
		defaultValue: { maxConcurrentRequests: 4 },
		editable: false,
	},
	{
		key: "commandOutput.rtk",
		type: "enum",
		group: "Shell",
		label: "Command output reduction",
		description:
			"Use an installed RTK 0.51.0 or newer to reduce supported command output. Never installs RTK. Applies before the next bash call.",
		defaultValue: "auto",
		options: [
			{ value: "auto", label: "Auto" },
			{ value: "off", label: "Off" },
		],
	},
	{
		key: "compaction.enabled",
		type: "boolean",
		group: "Conversation",
		label: "Summarise a long conversation",
		description:
			"When the context is nearly full, replace the older messages with a summary so the " +
			"conversation can continue. Turning this off means a long conversation eventually " +
			"stops instead.",
		defaultValue: true,
	},
	{
		key: "compaction.reserveTokens",
		type: "number",
		group: "Conversation",
		label: "Tokens kept free for the summary",
		description: "Room left in the context window for the summary itself.",
		defaultValue: 16384,
	},
	{
		key: "compaction.keepRecentTokens",
		type: "number",
		group: "Conversation",
		label: "Recent tokens kept whole",
		description:
			"How much of the end of the conversation survives a summary word for word. Raise it " +
			"to keep more of what was just said, at the cost of summarising more of the rest.",
		defaultValue: 20000,
	},
	{
		key: "branchSummary.reserveTokens",
		type: "number",
		group: "Conversation",
		label: "Tokens kept free for a branch summary",
		description:
			"The same room, for the summary written when you branch away from part of a " +
			"conversation.",
		defaultValue: 16384,
	},
	{
		key: "mica.compaction.method",
		type: "enum",
		group: "Conversation",
		label: "How to shorten a long conversation",
		description:
			"A checkpoint preserves your messages and the file list alongside a structured summary. " +
			"Summary uses Pi's built-in compaction.",
		defaultValue: "checkpoint",
		options: [
			{ value: "checkpoint", label: "Checkpoint" },
			{ value: "summary", label: "Summary" },
		],
	},
	{
		key: "mica.compaction.pruneToolOutputs",
		type: "boolean",
		group: "Conversation",
		label: "Set aside old tool output",
		description:
			"Replace old or superseded tool output with a note the model can use to read it " +
			"again, so less of the context goes on output it has already acted on.",
		defaultValue: true,
	},
	{
		key: "mica.compaction.shakeFirst",
		type: "boolean",
		group: "Conversation",
		label: "Set output aside before summarising",
		description:
			"When the context is nearly full, first try setting aside more old tool output, and " +
			"only summarise if that does not free enough.",
		defaultValue: false,
	},
	{
		key: "mica.compaction.thresholdTokens",
		type: "number",
		group: "Conversation",
		label: "Compact above this many tokens",
		description:
			"Keeps a conversation from growing past this size on any model, including ones with a " +
			"much larger window. Checked between tool calls, at the end of a turn and before a new " +
			"message is read. 0 removes the limit.",
		defaultValue: 250000,
	},
	{
		key: "mica.compaction.thresholdPercent",
		type: "number",
		group: "Conversation",
		label: "Compact at this much context",
		description:
			"A percentage of the context window, checked at the same points as the token limit. " +
			"Whichever of the two, or the reserve above, is reached first compacts. 0 turns it off.",
		defaultValue: 0,
	},
	{
		key: "mica.compaction.idleMinutes",
		type: "number",
		group: "Conversation",
		label: "Compact an idle session after",
		description:
			"Minutes without a turn before a session more than half full is compacted, so it is " +
			"short when you come back to it. 0 turns this off.",
		defaultValue: 0,
	},
	{
		key: "steeringMode",
		type: "enum",
		group: "Conversation",
		label: "Sending while it works",
		description:
			"`one-at-a-time` delivers one steering message and holds the rest until the next " +
			"turn. `all` delivers everything you send.",
		defaultValue: "one-at-a-time",
		options: [
			{ value: "one-at-a-time", label: "One at a time" },
			{ value: "all", label: "All of them" },
		],
	},
	{
		key: "followUpMode",
		type: "enum",
		group: "Conversation",
		label: "Sending after it finishes",
		description: "The same choice, for messages queued while a turn is ending.",
		defaultValue: "one-at-a-time",
		options: [
			{ value: "one-at-a-time", label: "One at a time" },
			{ value: "all", label: "All of them" },
		],
	},

	{
		key: "thinkingBudgets.low",
		type: "number",
		group: "Thinking",
		label: "Low budget",
		description: "Tokens a model may spend thinking at the `low` level.",
		defaultValue: 2048,
	},
	{
		key: "thinkingBudgets.medium",
		type: "number",
		group: "Thinking",
		label: "Medium budget",
		description: "Tokens a model may spend thinking at the `medium` level.",
		defaultValue: 8192,
	},
	{
		key: "thinkingBudgets.high",
		type: "number",
		group: "Thinking",
		label: "High budget",
		description:
			"Tokens a model may spend thinking at the `high` level. `xhigh` and `max` are set " +
			"by the model rather than here.",
		defaultValue: 16384,
	},

	{
		key: "retry.enabled",
		type: "boolean",
		group: "Reliability",
		label: "Retry a failed request",
		description: "Try again when a provider returns an error that may not happen twice.",
		defaultValue: true,
	},
	{
		key: "retry.maxRetries",
		type: "number",
		group: "Reliability",
		label: "Attempts",
		description: "How many times to try again before giving up and reporting the error.",
		defaultValue: 3,
	},
	{
		key: "retry.baseDelayMs",
		type: "number",
		group: "Reliability",
		label: "First wait",
		unit: "ms",
		description: "The wait before the first retry. Each further wait grows from it.",
		defaultValue: 2000,
	},
	{
		key: "retry.provider.timeoutMs",
		type: "number",
		group: "Reliability",
		label: "Provider timeout",
		unit: "ms",
		description: "How long to wait for a provider before treating the request as failed.",
	},
	{
		key: "retry.provider.maxRetries",
		type: "number",
		group: "Reliability",
		label: "Provider attempts",
		description: "Retries inside the provider client, which happen underneath the attempts above.",
	},
	{
		key: "retry.provider.maxRetryDelayMs",
		type: "number",
		group: "Reliability",
		label: "Longest provider wait",
		unit: "ms",
		description: "A ceiling on the growing wait, so a retry cannot be put off indefinitely.",
		defaultValue: 60000,
	},
	{
		key: "transport",
		type: "enum",
		group: "Reliability",
		label: "How replies stream",
		description:
			"`auto` lets the provider client choose. The others force one connection style, " +
			"which is worth trying when a network drops long streams.",
		defaultValue: "auto",
		options: [
			{ value: "auto", label: "Automatic" },
			{ value: "sse", label: "Server-sent events" },
			{ value: "websocket", label: "WebSocket" },
			{ value: "websocket-cached", label: "WebSocket, reused" },
		],
	},
	{
		key: "httpIdleTimeoutMs",
		type: "number",
		group: "Reliability",
		label: "Idle connection timeout",
		unit: "ms",
		description: "How long a quiet connection to a provider is held open before it is dropped.",
		defaultValue: 300000,
	},
	{
		key: "websocketConnectTimeoutMs",
		type: "number",
		group: "Reliability",
		label: "WebSocket connect timeout",
		unit: "ms",
		description: "How long to wait for a WebSocket to open before falling back.",
	},

	{
		key: "shellPath",
		type: "string",
		group: "Shell",
		label: "Shell",
		description:
			"The shell that runs a command, for example `/bin/bash`. Left empty, base Pi picks " +
			"the first shell it finds on the machine.",
	},
	{
		key: "shellCommandPrefix",
		type: "string",
		group: "Shell",
		label: "Command prefix",
		description:
			"Text put in front of every command the agent runs. A wrapper such as a sandbox " +
			"goes here.",
	},
	{
		key: "npmCommand",
		type: "array",
		group: "Shell",
		label: "npm command",
		editable: false,
		description:
			"The command used to install a package, when something asks for one. Read-only " +
			"here: edit it in the file.",
	},

	{
		key: "images.autoResize",
		type: "boolean",
		group: "Images",
		label: "Resize a large image",
		description:
			"Shrink an image before sending it, so a screenshot does not spend the whole " +
			"context window.",
		defaultValue: true,
	},
	{
		key: "images.blockImages",
		type: "boolean",
		group: "Images",
		label: "Never send an image",
		description:
			"Refuse to send an image at all. Useful on a model that charges for one and cannot " +
			"read it.",
		defaultValue: false,
	},

	{
		key: "defaultProjectTrust",
		type: "enum",
		group: "Projects",
		label: "Trusting a new project",
		description:
			"Whether a repository's own extensions, MCP servers, skills and settings load. " +
			"A repository you already answered for keeps its answer. A project value is ignored.",
		defaultValue: "ask",
		options: [
			{ value: "ask", label: "Ask me" },
			{ value: "always", label: "Trust it" },
			{ value: "never", label: "Do not trust it" },
		],
	},

	{
		key: "defaultTools",
		type: "array",
		group: "Tools",
		label: "Tools a session starts with",
		editable: false,
		description:
			"Names the tools available to a new session. Empty means every built-in tool. " +
			"Read-only here: edit it in the file.",
	},

	{
		key: "skills",
		type: "array",
		group: "Resources",
		label: "Skill directories",
		editable: false,
		description:
			"Directories searched for skills, which the agent can read on demand. Read-only " +
			"here: edit it in the file.",
	},
	{
		key: "prompts",
		type: "array",
		group: "Resources",
		label: "Prompt template directories",
		editable: false,
		description: "Directories searched for prompt templates. Read-only here.",
	},
	{
		key: "extensions",
		type: "array",
		group: "Resources",
		label: "Extension paths",
		editable: false,
		description:
			"Extensions loaded into every session, including the ones this application starts. " +
			"Read-only here, because a bad path here stops a session from starting.",
	},

	{
		key: "enabledModels",
		type: "array",
		group: "Models",
		label: "Models the agent may use",
		editable: false,
		description:
			"Base Pi's own model scope, as patterns. Shown because it silently narrows what a " +
			"session can reach. Hiding a model in this application is a separate list, on the " +
			"Models tab, and it does not write this key.",
	},

	{
		key: "enableInstallTelemetry",
		type: "boolean",
		group: "Telemetry",
		label: "Report an install",
		description: "Let base Pi tell its own service that it was installed or updated.",
		defaultValue: true,
	},
];

/**
 * Every setting, in tab and group order.
 *
 * Nothing in base Pi's `settings.json` holds a credential: authentication lives in
 * `auth.json`, which this surface never reads. So `secret` is false throughout, and
 * kept because it still guards the write path if that ever changes.
 */
function build(): SettingDescriptor[] {
	return [...MODEL_SETTINGS, ...AGENT_SETTINGS].map((authored) => ({
		...authored,
		tab: authored.tab ?? AGENT_TAB,
		editable: authored.editable ?? true,
		secret: false,
	}));
}

let cached: SettingDescriptor[] | undefined;

export function settingDescriptors(): SettingDescriptor[] {
	cached ??= build();
	return cached;
}

/**
 * The tabs this surface owns.
 *
 * Only the Agent tab: the model keys sit on a tab the client draws itself, so listing
 * it here would give the client a second, empty copy of a tab it already has.
 */
export function settingsTabs(): SettingsTab[] {
	return [{ id: AGENT_TAB, label: "Agent", groups: [...AGENT_GROUPS] }];
}
