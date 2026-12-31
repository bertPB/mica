import { describe, expect, test } from "bun:test";
import type { SettingDescriptor, SettingValueView } from "@mica/protocol";
import { type Appearance, parseStoredAppearance } from "../lib/appearance.ts";
import {
	GUI_SETTING_DEFAULTS,
	GUI_SETTING_DESCRIPTORS,
	type GuiSettingDescriptor,
	matchesGuiQuery,
	mergeGuiSettings,
} from "../lib/gui-settings.ts";
import {
	defaultRoleSettingValues,
	groupModels,
	isModelRoleNameAvailable,
	matchesModelQuery,
	modelRoleMapForWrite,
	modelRolesFromValue,
	removeModelRole,
	renameModelRole,
	setModelRole,
	setModelThinkingLevel,
} from "./ModelsSettingsSection.tsx";
import { groupGuiSettings, groupSettings, matchesQuery } from "./SettingsDialog.tsx";
import { settingValueForScope } from "./SettingsRows.tsx";

const setting = (key: string, extra: Partial<SettingDescriptor> = {}): SettingDescriptor => ({
	key,
	type: "boolean",
	tab: "tools",
	label: key,
	description: "",
	editable: true,
	secret: false,
	...extra,
});

const guiSetting = (label: string, group: string): GuiSettingDescriptor => ({
	key: "collapseAgentActions",
	control: "boolean",
	label,
	description: `${label} description`,
	group,
});

const valueView = (extra: Partial<SettingValueView> = {}): SettingValueView => ({
	key: "setting",
	source: "default",
	...extra,
});

describe("searching", () => {
	test("matches the key, the label, or the description", () => {
		const descriptor = setting("tools.approvalMode", {
			label: "Tool Approval",
			description: "How tool calls are gated",
		});
		expect(matchesQuery(descriptor, "approvalmode")).toBe(true);
		expect(matchesQuery(descriptor, "Tool Approval")).toBe(true);
		expect(matchesQuery(descriptor, "gated")).toBe(true);
		expect(matchesQuery(descriptor, "unrelated")).toBe(false);
	});

	test("an empty query matches everything", () => {
		expect(matchesQuery(setting("a.b"), "   ")).toBe(true);
	});
});

describe("interface settings search", () => {
	test("matches the key, label, description, and a blank query", () => {
		const descriptor = guiSetting("Collapse agent actions", "Transcript");
		expect(matchesGuiQuery(descriptor, "collapseAgentActions")).toBe(true);
		expect(matchesGuiQuery(descriptor, "Collapse agent actions")).toBe(true);
		expect(matchesGuiQuery(descriptor, "description")).toBe(true);
		expect(matchesGuiQuery(descriptor, "   ")).toBe(true);
		expect(matchesGuiQuery(descriptor, "unrelated")).toBe(false);
	});
});

describe("stored appearance", () => {
	test("reads the mode and the accent out of one envelope", () => {
		const raw = JSON.stringify({ state: { mode: "dark", accentColor: "lilac" } });
		expect(parseStoredAppearance(raw)).toEqual({ mode: "dark", accent: "lilac" });
	});

	test("falls back for missing, unknown, and broken values", () => {
		const defaults: Appearance = { mode: "system", accent: "copper" };
		expect(parseStoredAppearance(null)).toEqual(defaults);
		expect(parseStoredAppearance("not json")).toEqual(defaults);
		expect(parseStoredAppearance(JSON.stringify({ state: {} }))).toEqual(defaults);
		expect(
			parseStoredAppearance(JSON.stringify({ state: { mode: "sepia", accentColor: "unknown" } })),
		).toEqual(defaults);
	});

	test("an envelope from before mica keeps its mode and loses its accent", () => {
		const raw = JSON.stringify({ state: { mode: "light", theme: "moss", accentColor: "teal" } });
		expect(parseStoredAppearance(raw)).toEqual({ mode: "light", accent: "copper" });
	});
});

describe("hydrating the interface settings", () => {
	test("keeps every stored value that is one of its own", () => {
		expect(
			mergeGuiSettings(
				{
					collapseAgentActions: true,
					hideReasoning: true,
					mode: "light",
					accentColor: "green",
				},
				GUI_SETTING_DEFAULTS,
			),
		).toEqual({
			...GUI_SETTING_DEFAULTS,
			collapseAgentActions: true,
			hideReasoning: true,
			mode: "light",
			accentColor: "green",
		});
	});

	test("replaces a value it does not recognise", () => {
		expect(
			mergeGuiSettings(
				{ collapseAgentActions: "yes", mode: "sepia", accentColor: 7 },
				GUI_SETTING_DEFAULTS,
			),
		).toEqual(GUI_SETTING_DEFAULTS);
	});

	test("survives an empty, a missing, and a nonsense envelope", () => {
		expect(mergeGuiSettings({}, GUI_SETTING_DEFAULTS)).toEqual(GUI_SETTING_DEFAULTS);
		expect(mergeGuiSettings(undefined, GUI_SETTING_DEFAULTS)).toEqual(GUI_SETTING_DEFAULTS);
		expect(mergeGuiSettings([1, 2], GUI_SETTING_DEFAULTS)).toEqual(GUI_SETTING_DEFAULTS);
	});
});

describe("appearance settings", () => {
	test("lists what Appearance holds in that order", () => {
		const appearance = GUI_SETTING_DESCRIPTORS.filter((item) => item.group === "Appearance");
		expect(appearance.map((item) => item.key)).toEqual(["mode", "accentColor", "usageOnStart"]);
		expect(appearance.map((item) => item.control)).toEqual(["mode", "accent", "boolean"]);
	});

	test("the interface tab counts every setting it draws", () => {
		expect(GUI_SETTING_DESCRIPTORS.length).toBe(12);
	});

	/*
	 * The pair behind this used to be two constants in the store, so a server across
	 * a slow link could not be sent less. It is one row because quality and width
	 * trade against each other.
	 */
	test("the browser stream is one row with its own group", () => {
		const browser = GUI_SETTING_DESCRIPTORS.filter((item) => item.group === "Browser");
		expect(browser.map((item) => item.key)).toEqual(["browserStream"]);
		expect(browser.map((item) => item.control)).toEqual(["browserStream"]);
	});
});

describe("notification settings", () => {
	test("lists the permission switch first, then what each one covers", () => {
		const notifications = GUI_SETTING_DESCRIPTORS.filter((item) => item.group === "Notifications");
		expect(notifications.map((item) => item.key)).toEqual([
			"notificationsEnabled",
			"notifyOnTurnEnd",
			"notifyOnFailure",
			"notifyOnDecision",
			"notifyOnQuestion",
			"notifySound",
		]);
	});

	/*
	 * A browser only grants the permission from a click, and asking unbidden is rude.
	 * Everything the permission gates therefore starts off.
	 */
	test("asks for nothing until a person switches notifications on", () => {
		expect(GUI_SETTING_DEFAULTS.notificationsEnabled).toBe(false);
	});

	test("keeps the kind switches on, so switching notifications on says something", () => {
		expect(GUI_SETTING_DEFAULTS.notifyOnTurnEnd).toBe(true);
		expect(GUI_SETTING_DEFAULTS.notifyOnFailure).toBe(true);
		expect(GUI_SETTING_DEFAULTS.notifyOnDecision).toBe(true);
	});
});

describe("setting display values", () => {
	test("uses the schema default when the selected scope is empty", () => {
		const booleanSetting = setting("feature.enabled", { defaultValue: false });
		const enumSetting = setting("mode", { type: "enum", defaultValue: "auto" });

		expect(settingValueForScope(booleanSetting, valueView(), "project")).toBe(false);
		expect(settingValueForScope(enumSetting, valueView(), "project")).toBe("auto");
	});

	test("uses inherited values and preserves explicit falsy values", () => {
		const inherited = setting("feature.enabled", { defaultValue: true });
		const limit = setting("limit", { type: "number", defaultValue: 10 });
		const name = setting("name", { type: "string", defaultValue: "default" });

		expect(
			settingValueForScope(
				inherited,
				valueView({ source: "global", global: false, effective: false }),
				"project",
			),
		).toBe(false);
		expect(
			settingValueForScope(
				limit,
				valueView({ source: "project", project: 0, effective: 0 }),
				"project",
			),
		).toBe(0);
		expect(
			settingValueForScope(
				name,
				valueView({ source: "project", project: "", effective: "" }),
				"project",
			),
		).toBe("");
	});
});

describe("grouping within a tab", () => {
	test("follows omp's group order", () => {
		const descriptors = [
			setting("c", { group: "Second" }),
			setting("a", { group: "First" }),
			setting("b", { group: "Second" }),
		];
		const sections = groupSettings(descriptors, ["First", "Second"]);
		expect(sections.map((section) => section.group)).toEqual(["First", "Second"]);
		expect(sections[1]?.items.map((item) => item.key)).toEqual(["c", "b"]);
	});

	test("ungrouped settings come first, as omp's own panel does", () => {
		const sections = groupSettings([setting("g", { group: "First" }), setting("u")], ["First"]);
		expect(sections[0]?.group).toBeUndefined();
		expect(sections[0]?.items.map((item) => item.key)).toEqual(["u"]);
	});

	test("a group omp did not list still appears, rather than vanishing", () => {
		// Otherwise an omp version that adds a group silently drops its settings.
		const sections = groupSettings([setting("x", { group: "Unlisted" })], ["First"]);
		expect(sections.map((section) => section.group)).toEqual(["Unlisted"]);
	});

	test("a listed group with no settings is skipped", () => {
		const sections = groupSettings([setting("a", { group: "First" })], ["First", "Empty"]);
		expect(sections.map((section) => section.group)).toEqual(["First"]);
	});
});

describe("grouping interface settings", () => {
	test("keeps first-seen group order and keeps every descriptor", () => {
		const first = guiSetting("First item", "Transcript");
		const second = guiSetting("Second item", "Display");
		const third = guiSetting("Third item", "Transcript");

		const sections = groupGuiSettings([first, second, third]);

		expect(sections.map((section) => section.group)).toEqual(["Transcript", "Display"]);
		expect(sections[0]?.items).toEqual([first, third]);
		expect(sections[1]?.items).toEqual([second]);
	});
});

describe("model settings", () => {
	test("groups models by provider in first-seen order", () => {
		const models = [
			{ provider: "openai", id: "gpt-5.6", thinkingLevels: [] },
			{ provider: "anthropic", id: "claude-3", thinkingLevels: [] },
			{ provider: "openai", id: "gpt-5.6-mini", thinkingLevels: [] },
		];

		const groups = groupModels(models);
		expect(groups.map((group) => group.provider)).toEqual(["openai", "anthropic"]);
		expect(groups[0]?.models.map((model) => model.id)).toEqual(["gpt-5.6", "gpt-5.6-mini"]);
	});

	test("searches provider, id, and display name", () => {
		const model = {
			provider: "anthropic",
			id: "claude-3",
			name: "Haiku",
			thinkingLevels: [],
		};

		expect(matchesModelQuery(model, "anthropic")).toBe(true);
		expect(matchesModelQuery(model, "claude-3")).toBe(true);
		expect(matchesModelQuery(model, "haiku")).toBe(true);
		expect(matchesModelQuery(model, "gpt")).toBe(false);
	});
});

describe("model setting writes", () => {
	const smol = { provider: "openai-codex", modelId: "gpt-5.4-mini" } as const;
	const plan = { provider: "anthropic", modelId: "claude-opus-5", thinkingLevel: "high" } as const;

	test("keeps other roles in a whole-map role write", () => {
		expect(setModelRole({ plan }, "smol", smol)).toEqual({ plan, smol });
	});

	test("renames a role in one map result", () => {
		const renamed = renameModelRole({ plan, smol }, "smol", "fast");
		expect(renamed).toEqual({ plan, fast: smol });
		expect(renamed).not.toHaveProperty("smol");
	});

	test("clears a map when removing its last role", () => {
		expect(removeModelRole({ plan }, "plan")).toBeNull();
	});

	test("clears only one per-model level", () => {
		expect(
			setModelThinkingLevel(
				{
					"openai-codex/gpt-5.4-mini": "high",
					"anthropic/claude-opus-5": "low",
				},
				"openai-codex/gpt-5.4-mini",
				undefined,
			),
		).toEqual({ "anthropic/claude-opus-5": "low" });
	});

	test("keeps the default role in base Pi keys", () => {
		expect(
			defaultRoleSettingValues({
				provider: smol.provider,
				modelId: smol.modelId,
				thinkingLevel: "medium",
			}),
		).toEqual({
			defaultProvider: "openai-codex",
			defaultModel: "gpt-5.4-mini",
			defaultThinkingLevel: "medium",
		});
		expect(modelRolesFromValue({ default: plan, plan: smol })).toEqual({ plan: smol });
		expect(modelRoleMapForWrite({ default: plan, plan: smol })).not.toHaveProperty("default");
		expect(setModelRole({ plan }, "default", smol)).not.toHaveProperty("default");
	});

	test("refuses empty and duplicate role names", () => {
		expect(isModelRoleNameAvailable("   ", ["plan"])).toBe(false);
		expect(isModelRoleNameAvailable("plan", ["plan", "smol"])).toBe(false);
		expect(isModelRoleNameAvailable("default", ["plan"])).toBe(false);
		expect(isModelRoleNameAvailable("fast", ["plan", "smol"])).toBe(true);
	});
});
