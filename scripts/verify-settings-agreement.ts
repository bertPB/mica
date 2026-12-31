/**
 * The acceptance check for the settings panel.
 *
 * The panel used to be generated from omp's runtime schema. Base Pi has none, so the
 * list is written by hand, and a hand-written list can drift from the code that reads
 * it. A row that writes a key nothing reads is worse than a missing row, because it
 * looks like it works.
 *
 * So this check does not test our own code against itself. It writes a value through
 * the real write path, then opens the same file with base Pi's own `SettingsManager`
 * and asks base Pi, through base Pi's own accessors, what it sees. Any row where the
 * two disagree is a row that lies to the user.
 *
 * Three things it holds:
 *
 *  1. Every value the panel can write is the value the agent reads back, including a
 *     model id with a dot in it, which is the reason a map is written whole rather
 *     than one entry at a time.
 *  2. Our own model roles reader agrees, and the `default` role really is base Pi's
 *     own default rather than a second copy of it.
 *  3. Our keys survive base Pi writing the same file, which it does whenever a model
 *     changes mid-session.
 *
 * Needs no provider and no network. Run: bun run scripts/verify-settings-agreement.ts
 */
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { descriptors, validateSetting } from "../packages/server/src/settings/index.ts";
import { readDefaultModel, readModelRoles } from "../packages/server/src/settings/model-roles.ts";
import { SettingsStore } from "../packages/server/src/settings/store.ts";

const REPO_ROOT = dirname(import.meta.dir);
const SCRATCH = join(REPO_ROOT, ".spike-scratch", "settings-agreement");
const AGENT_DIR = join(SCRATCH, "agent");
const WORK_DIR = join(SCRATCH, "work");

rmSync(SCRATCH, { recursive: true, force: true });
mkdirSync(WORK_DIR, { recursive: true });

const failures: string[] = [];
function check(label: string, ok: boolean, detail: string): void {
	if (!ok) failures.push(label);
	console.log(`${ok ? "pass" : "FAIL"}  ${label.padEnd(38)} ${detail}`);
}

const store = new SettingsStore({ agentDir: AGENT_DIR });

/*
 * One value per kind of control the panel offers: a switch, two numbers at different
 * depths, three enums, and both maps. A dotted model id appears twice on purpose.
 */
const writes: Array<[string, unknown]> = [
	["defaultProvider", "anthropic"],
	["defaultModel", "claude-opus-5"],
	["defaultThinkingLevel", "high"],
	["compaction.enabled", false],
	["compaction.keepRecentTokens", 12345],
	["retry.provider.maxRetries", 7],
	["steeringMode", "all"],
	["images.blockImages", true],
	["transport", "websocket"],
	[
		"modelRoles",
		{
			plan: { provider: "openai-codex", modelId: "gpt-5.6-sol", thinkingLevel: "xhigh" },
			cheap: { provider: "openai-codex", modelId: "gpt-5.4-mini" },
		},
	],
	["modelThinkingLevels", { "openai-codex/gpt-5.6-sol": "max" }],
];

for (const [key, value] of writes) {
	await store.write(store.globalPath(), key, validateSetting(key, value));
}

const manager = SettingsManager.create(WORK_DIR, AGENT_DIR);

check("provider", manager.getDefaultProvider() === "anthropic", `${manager.getDefaultProvider()}`);
check("model", manager.getDefaultModel() === "claude-opus-5", `${manager.getDefaultModel()}`);
check(
	"thinking level",
	manager.getDefaultThinkingLevel() === "high",
	`${manager.getDefaultThinkingLevel()}`,
);
check("a switch", manager.getCompactionEnabled() === false, `${manager.getCompactionEnabled()}`);
check(
	"a number two levels down",
	manager.getCompactionKeepRecentTokens() === 12345,
	`${manager.getCompactionKeepRecentTokens()}`,
);
check(
	"a number three levels down",
	manager.getProviderRetrySettings().maxRetries === 7,
	`${manager.getProviderRetrySettings().maxRetries}`,
);
check("an enum", manager.getSteeringMode() === "all", `${manager.getSteeringMode()}`);
check("another switch", manager.getBlockImages() === true, `${manager.getBlockImages()}`);
check("transport", manager.getTransport() === "websocket", `${manager.getTransport()}`);

const perModel = manager.getAllModelThinkingLevels();
check(
	"a model id keeps its dots",
	perModel?.["openai-codex/gpt-5.6-sol"] === "max",
	JSON.stringify(perModel),
);

const roles = await readModelRoles(store, WORK_DIR);
const listed = roles.map((role) => `${role.role}=${role.model}`).join(", ");
check(
	"our reader lists every role",
	listed ===
		"cheap=openai-codex/gpt-5.4-mini, default=anthropic/claude-opus-5, plan=openai-codex/gpt-5.6-sol",
	listed,
);

const configured = await readDefaultModel(store, WORK_DIR);
check(
	"the default role is base Pi's own default",
	configured?.model.provider === "anthropic" &&
		configured?.model.id === "claude-opus-5" &&
		configured?.thinkingLevel === "high",
	JSON.stringify(configured),
);

/*
 * Base Pi writes this file itself when a model changes. If it dropped what it does not
 * know, every role would vanish the first time somebody switched model mid-session.
 */
manager.setDefaultThinkingLevel("low");
const reopened = SettingsManager.create(WORK_DIR, AGENT_DIR);
const rolesAfter = await readModelRoles(store, WORK_DIR);
check(
	"our keys survive a write by base Pi",
	reopened.getAllModelThinkingLevels()?.["openai-codex/gpt-5.6-sol"] === "max" &&
		rolesAfter.some((role) => role.role === "plan"),
	`${rolesAfter.length} roles still listed`,
);

/**
 * Keys that are ours rather than base Pi's.
 *
 * `modelRoles` is a mica feature: base Pi names one model, not a set of named
 * roles. It carries the key through its own writes without reading it, which is what
 * lets the feature live in the same file. The `default` role is deliberately not in
 * here, because it is base Pi's own `defaultProvider` and `defaultModel`, and the
 * check above proves base Pi reads those.
 *
 * `admission` is read by mica's server, which schedules provider requests across
 * every host, and `commandOutput` by mica's agent host, which runs `bash` through
 * RTK. Base Pi has neither, and keeps both keys through its own writes like `modelRoles`.
 */
const OURS = new Set(["modelRoles", "admission", "commandOutput"]);

/*
 * Every other row, checked for a read site in base Pi. Not by name: by finding the
 * code that reads the key off a settings object. A row that writes a key nothing reads
 * is the fault this rework was meant to remove, so it fails the gate rather than being
 * noted somewhere.
 *
 * The top-level segment is what gets checked, because that is the claim worth making:
 * base Pi looks at this setting at all. Some are read whole and taken apart further in,
 * `thinkingBudgets` and `compaction` among them, so looking for the leaf would report a
 * setting as ignored when it is not. Checking the leaf on its own would be worse than
 * useless: the leaf of `compaction.enabled` is `enabled`, which appears in almost any
 * file and would make this check pass for anything.
 */
const piRoot = dirname(Bun.resolveSync("@earendil-works/pi-coding-agent/package.json", REPO_ROOT));
const sources = new Bun.Glob("**/*.js");
let code = "";
for await (const file of sources.scan({ cwd: join(piRoot, "dist"), absolute: true })) {
	code += await Bun.file(file).text();
}

/** `this.settings.compaction`, `globalSettings.skills`, `settings?.transport`. */
function readsSetting(top: string): boolean {
	return new RegExp(`[sS]ettings\\??\\.${top}\\b`).test(code);
}

const unread = [
	...new Set(
		descriptors()
			.map((descriptor) => descriptor.key.split(".")[0] ?? descriptor.key)
			.filter((top) => !OURS.has(top)),
	),
].filter((top) => !readsSetting(top));
check(
	"every other row is read by base Pi",
	unread.length === 0,
	unread.join(", ") || "all of them",
);

// And the check above can fail, which is the only way to know it means anything.
check(
	"a setting base Pi does not have is caught",
	!readsSetting("settingBasePiNeverHad"),
	"the read-site check is not vacuous",
);

rmSync(SCRATCH, { recursive: true, force: true });

if (failures.length > 0) {
	console.log(`\nFAIL  ${failures.length} disagreement(s): ${failures.join(", ")}`);
	process.exit(1);
}
console.log("\nPASS  the panel writes what the agent reads");
