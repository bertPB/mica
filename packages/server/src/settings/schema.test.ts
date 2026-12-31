import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODELS_TAB_ID, SettingDescriptorSchema } from "@mica/protocol";
import { descriptorFor, descriptors, settingsSnapshot, validateSetting } from "./index.ts";
import { settingsTabs } from "./schema.ts";
import { SettingsStore } from "./store.ts";

/**
 * The list is written by hand, so these tests guard the promises the list makes rather
 * than a generator. The strongest one is the last: every key here is a key base Pi
 * actually reads, and a row that writes a key nothing reads is worse than no row.
 */

describe("the settings this surface offers", () => {
	test("every descriptor satisfies the wire contract", () => {
		for (const descriptor of descriptors()) {
			expect(SettingDescriptorSchema.safeParse(descriptor).success).toBe(true);
		}
	});

	test("no key is described twice", () => {
		const keys = descriptors().map((descriptor) => descriptor.key);
		expect([...new Set(keys)].length).toBe(keys.length);
	});

	test("every descriptor carries a label and a written description", () => {
		for (const descriptor of descriptors()) {
			expect(descriptor.label.trim().length).toBeGreaterThan(0);
			// Base Pi ships no text for any setting, so an empty description here would
			// mean a row nobody can read rather than a row waiting for upstream.
			expect(descriptor.description.trim().length).toBeGreaterThan(20);
		}
	});

	test("nothing terminal-only is offered", () => {
		const keys = new Set(descriptors().map((descriptor) => descriptor.key));
		for (const terminal of [
			"terminal.showImages",
			"tuiMode",
			"fullscreenScrollbar",
			"editorPaddingX",
			"showHardwareCursor",
			"markdown.mermaid",
			"doubleEscapeAction",
			"treeFilterMode",
			"hideThinkingBlock",
			"quietStartup",
			"theme",
			"themes",
		]) {
			expect(keys.has(terminal)).toBe(false);
		}
	});

	test("nothing the server itself decides is offered", () => {
		const keys = new Set(descriptors().map((descriptor) => descriptor.key));
		// The server passes a session directory to every child, so its own flag wins and
		// this row would do nothing at all.
		expect(keys.has("sessionDir")).toBe(false);
		// `pi install` maintains this, and editing a package source is not a setting.
		expect(keys.has("packages")).toBe(false);
	});

	test("the agent settings land on the one tab this surface publishes", () => {
		const tabs = settingsTabs();
		expect(tabs.map((tab) => tab.id)).toEqual(["agent"]);

		const groups = new Set(tabs[0]?.groups);
		for (const descriptor of descriptors()) {
			if (descriptor.tab !== "agent") continue;
			expect(groups.has(descriptor.group ?? "")).toBe(true);
		}
	});

	test("the model keys sit on the tab the client draws itself", () => {
		// Published on a tab the client already owns, so the generic renderer never draws
		// a map beside the agent settings, and the client gets no second empty tab.
		for (const key of [
			"defaultProvider",
			"defaultModel",
			"defaultThinkingLevel",
			"modelRoles",
			"modelThinkingLevels",
		]) {
			expect(descriptorFor(key)?.tab).toBe(MODELS_TAB_ID);
		}
		expect(settingsTabs().some((tab) => tab.id === MODELS_TAB_ID)).toBe(false);
	});

	test("an enum carries its choices, so a control can be drawn from it alone", () => {
		for (const descriptor of descriptors()) {
			if (descriptor.type !== "enum") continue;
			expect(descriptor.options?.length ?? 0).toBeGreaterThan(1);
		}
	});

	test("a thinking level offers only the levels this product allows", () => {
		const options = descriptorFor("defaultThinkingLevel")?.options?.map((o) => o.value);
		expect(options).toEqual(["low", "medium", "high", "xhigh", "max"]);
	});

	test("a list or a map is shown, and not drawn by the generic control", () => {
		for (const descriptor of descriptors()) {
			if (descriptor.type !== "array" && descriptor.type !== "record") continue;
			expect(descriptor.editable).toBe(false);
		}
		// Shown rather than hidden: a missing row implies the setting does not exist.
		expect(descriptorFor("extensions")).toBeDefined();
		expect(descriptorFor("enabledModels")).toBeDefined();
	});

	test("no setting is a credential, because those live in another file", () => {
		// Authentication is in `auth.json`, which this surface never reads.
		for (const descriptor of descriptors()) expect(descriptor.secret).toBe(false);
	});

	test("a declared default matches what base Pi applies when the key is absent", () => {
		// Read from base Pi's own accessors. If a version bump changes one, the row would
		// otherwise keep telling the user the old story about what "unset" means.
		const expected: Record<string, unknown> = {
			"compaction.enabled": true,
			"compaction.reserveTokens": 16384,
			"compaction.keepRecentTokens": 20000,
			"branchSummary.reserveTokens": 16384,
			steeringMode: "one-at-a-time",
			followUpMode: "one-at-a-time",
			"retry.maxRetries": 3,
			"retry.baseDelayMs": 2000,
			"retry.provider.maxRetryDelayMs": 60000,
			"thinkingBudgets.low": 2048,
			"thinkingBudgets.medium": 8192,
			"thinkingBudgets.high": 16384,
			"images.autoResize": true,
			"images.blockImages": false,
			defaultProjectTrust: "ask",
			httpIdleTimeoutMs: 300000,
			transport: "auto",
			enableInstallTelemetry: true,
			defaultThinkingLevel: "medium",
			// Read by mica's compaction extension and its Pi patch, which apply these when absent.
			"mica.compaction.method": "checkpoint",
			"mica.compaction.pruneToolOutputs": true,
			"mica.compaction.shakeFirst": false,
			"mica.compaction.thresholdTokens": 250000,
			"mica.compaction.thresholdPercent": 0,
			"mica.compaction.idleMinutes": 0,
		};
		for (const [key, value] of Object.entries(expected)) {
			expect(descriptorFor(key)?.defaultValue).toEqual(value);
		}
	});
});

describe("reading a snapshot", () => {
	test("reports both files and what each scope holds", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-schema-"));
		try {
			const agentDir = join(root, "agent");
			const cwd = join(root, "work");
			const store = new SettingsStore({ agentDir });
			// The store's own writer, so the file and its directory come into being the
			// way they do in the application rather than by hand in the test.
			await store.write(store.globalPath(), "compaction.enabled", false);

			const snapshot = await settingsSnapshot(store, cwd);
			expect(snapshot.files.global).toBe(store.globalPath());
			expect(snapshot.files.project).toBe(store.projectPath(cwd));
			expect(snapshot.files.projectExists).toBe(false);

			const view = snapshot.values.find((value) => value.key === "compaction.enabled");
			expect(view).toMatchObject({ effective: false, source: "global" });
			// Every descriptor gets a value entry, so the client never has to guess whether
			// a missing entry means unset or means not asked for.
			expect(snapshot.values.length).toBe(snapshot.descriptors.length);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

describe("validating a write", () => {
	test("accepts a valid enum choice", () => {
		expect(validateSetting("steeringMode", "all")).toBe("all");
	});

	test("refuses a value outside the enum", () => {
		expect(() => validateSetting("steeringMode", "sometimes")).toThrow(/accepts/);
	});

	test("refuses the wrong type", () => {
		expect(() => validateSetting("compaction.enabled", "yes")).toThrow(/true\/false/);
	});

	test("the compaction method accepts only the methods the extension knows", () => {
		expect(() => validateSetting("mica.compaction.method", "checkpoint")).not.toThrow();
		expect(() => validateSetting("mica.compaction.method", "handoff")).toThrow();
		expect(() => validateSetting("mica.compaction.method", "sideways")).toThrow();
	});

	test("refuses a key this surface does not offer", () => {
		expect(() => validateSetting("tuiMode", "fullscreen")).toThrow(/not a setting/);
		expect(() => validateSetting("sessionDir", "/tmp/elsewhere")).toThrow(/not a setting/);
	});

	test("refuses to write a list, and says where to edit it", () => {
		expect(() => validateSetting("extensions", ["./ext.ts"])).toThrow(/read-only/);
	});

	test("null is always allowed, because clearing is not writing", () => {
		expect(validateSetting("steeringMode", null)).toBeNull();
		expect(validateSetting("extensions", null)).toBeNull();
	});

	test("refuses a number that is not one", () => {
		expect(() => validateSetting("retry.maxRetries", Number.NaN)).toThrow(/needs a number/);
		expect(() => validateSetting("retry.maxRetries", "3")).toThrow(/needs a number/);
	});
});

describe("validating a map, which is written whole", () => {
	test("keeps a role with a provider, a model, and an optional level", () => {
		expect(
			validateSetting("modelRoles", {
				plan: { provider: "anthropic", modelId: "claude-opus-5", thinkingLevel: "high" },
				cheap: { provider: "openai-codex", modelId: "gpt-5.4-mini" },
			}),
		).toEqual({
			plan: { provider: "anthropic", modelId: "claude-opus-5", thinkingLevel: "high" },
			cheap: { provider: "openai-codex", modelId: "gpt-5.4-mini" },
		});
	});

	test("a map is written even though the generic control cannot draw it", () => {
		// `editable: false` says the generated row cannot render a map. It is not a
		// statement about permission, and a role editor has to be able to save.
		expect(descriptorFor("modelRoles")?.editable).toBe(false);
		expect(validateSetting("modelRoles", { plan: { provider: "a", modelId: "b" } })).toEqual({
			plan: { provider: "a", modelId: "b" },
		});
	});

	test("an emptied map is refused, because clearing is null", () => {
		// A `Map` becomes `{}` on the way here, so accepting an empty object as a clear
		// would let a client bug delete every role while reporting success.
		expect(() => validateSetting("modelRoles", {})).toThrow(/clear it with null/);
		expect(() => validateSetting("modelThinkingLevels", {})).toThrow(/clear it with null/);
		expect(validateSetting("modelRoles", null)).toBeNull();
	});

	test("the default role is refused, because it is base Pi's own default", () => {
		expect(() =>
			validateSetting("modelRoles", { default: { provider: "a", modelId: "b" } }),
		).toThrow(/defaultProvider/);
	});

	test("a role needs both halves of a model", () => {
		expect(() => validateSetting("modelRoles", { plan: { provider: "anthropic" } })).toThrow(
			/needs a model/,
		);
		expect(() => validateSetting("modelRoles", { plan: { modelId: "claude-opus-5" } })).toThrow(
			/needs a provider/,
		);
		expect(() => validateSetting("modelRoles", { plan: "anthropic/claude-opus-5" })).toThrow(
			/needs a provider and a model/,
		);
	});

	test("a role with no name is refused", () => {
		expect(() => validateSetting("modelRoles", { "  ": { provider: "a", modelId: "b" } })).toThrow(
			/no name/,
		);
	});

	test("a field base Pi would ignore is refused rather than written", () => {
		expect(() =>
			validateSetting("modelRoles", { plan: { provider: "a", modelId: "b", model: "a/b" } }),
		).toThrow(/does not take model/);
	});

	test("a thinking level per model is checked, and a model id keeps its dots", () => {
		// The reason a map is written whole: this key would otherwise split into
		// `openai-codex/gpt-5` and `6-sol` on the way to disk.
		expect(validateSetting("modelThinkingLevels", { "openai-codex/gpt-5.6-sol": "xhigh" })).toEqual(
			{ "openai-codex/gpt-5.6-sol": "xhigh" },
		);
		expect(() => validateSetting("modelThinkingLevels", { "a/b": "vigorous" })).toThrow(
			/needs a thinking level/,
		);
	});

	test("off, minimal and inherit are refused: this product does not offer them", () => {
		for (const level of ["off", "minimal", "inherit"]) {
			expect(() => validateSetting("defaultThinkingLevel", level)).toThrow(/accepts/);
			expect(() => validateSetting("modelThinkingLevels", { "a/b": level })).toThrow(
				/needs a thinking level/,
			);
		}
	});

	test("a map has to be a map", () => {
		expect(() => validateSetting("modelRoles", ["plan"])).toThrow(/needs a set of entries/);
		expect(() => validateSetting("modelRoles", "plan")).toThrow(/needs a set of entries/);
	});
});

test("command output settings validate and persist the explicit RTK control", async () => {
	expect(validateSetting("commandOutput.rtk", "auto")).toBe("auto");
	expect(validateSetting("commandOutput.rtk", "off")).toBe("off");
	expect(() => validateSetting("commandOutput.rtk", "install")).toThrow();
	const directory = await mkdtemp(join(tmpdir(), "mica-command-settings-"));
	try {
		const store = new SettingsStore({ agentDir: directory });
		await store.write(store.globalPath(), "commandOutput.rtk", "off");
		expect((await store.read(store.globalPath())).commandOutput).toEqual({ rtk: "off" });
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
