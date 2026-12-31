/**
 * Settings.
 *
 * Base Pi has no runtime settings schema: its settings are a plain TypeScript
 * interface, and its own settings screen is written by hand for its terminal. So the
 * server carries a hand-written list of the settings a running agent reads, and
 * describes each one here well enough to draw without knowing what it means.
 *
 * There is no RPC path for settings. They live in files on disk, and base Pi reads
 * them when a child starts. Nothing watches them, so a change only reaches an agent
 * that starts afterwards. `SettingsSnapshot` carries that warning to the client rather
 * than leaving the interface to imply an instant effect.
 */
import { z } from "zod";

/** Asked of every tool that runs a command: the words its row shows. */
export const COMMAND_DESCRIPTION =
	"What this is for, in a few words the user reads as it runs: 'Waiting for the CI checks of #12'.";

export const CommandOutputMetadataSchema = z.object({
	originalCommand: z.string(),
	effectiveCommand: z.string(),
	rawLogPath: z.string(),
	status: z.enum(["off", "missing", "incompatible", "unchanged", "rewritten", "timeout"]),
	reason: z.string().optional(),
	captureNote: z.string().optional(),
});
export type CommandOutputMetadata = z.infer<typeof CommandOutputMetadataSchema>;

export const AdmissionSettingsSchema = z.strictObject({
	maxConcurrentRequests: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(4),
	rootTokenLimit: z.number().finite().positive().optional(),
	rootCostLimit: z.number().finite().positive().optional(),
});
export type AdmissionSettings = z.infer<typeof AdmissionSettingsSchema>;

/**
 * Which file a value lives in.
 *
 * `global` is `<agent dir>/settings.json`; `project` is `<session cwd>/.pi/settings.json`.
 * Project wins where both set the same key.
 */
export const SettingScopeSchema = z.enum(["global", "project"]);
export type SettingScope = z.infer<typeof SettingScopeSchema>;

export const SettingTypeSchema = z.enum(["boolean", "number", "string", "enum", "array", "record"]);
export type SettingType = z.infer<typeof SettingTypeSchema>;

const SettingOptionSchema = z.object({
	value: z.string(),
	label: z.string(),
	description: z.string().optional(),
});

/**
 * One setting, described well enough to render without knowing what it means.
 *
 * The label, the description and the option labels are written by us. Base Pi ships no
 * text for any of this, because its own settings screen is hand written too.
 */
export const SettingDescriptorSchema = z.object({
	/**
	 * Dotted path, e.g. `compaction.enabled`, which maps onto nested keys in the JSON.
	 *
	 * A dot is always nesting, so a key whose own name contains a dot cannot be
	 * addressed this way. That is why a map such as `modelThinkingLevels` is written
	 * whole: a model id like `gpt-5.6-sol` would otherwise arrive as two levels.
	 */
	key: z.string(),
	type: SettingTypeSchema,
	tab: z.string(),
	group: z.string().optional(),
	label: z.string(),
	description: z.string(),
	unit: z.string().optional(),
	/** What base Pi applies when the key is absent, so "unset" can be read. */
	defaultValue: z.unknown().optional(),
	/** Choices, where the setting has a fixed set. */
	options: z.array(SettingOptionSchema).optional(),
	/**
	 * Whether the generic control can draw this.
	 *
	 * False for a list or a map: a generated control over an arbitrary list is where
	 * this kind of interface goes wrong, so those are shown read-only rather than
	 * hidden, because a missing row implies the setting does not exist.
	 *
	 * This is not a permission flag. `modelRoles` is false here and is still written,
	 * by its own editor, through the server's structured rules for that key.
	 */
	editable: z.boolean(),
	/**
	 * Holds a credential. The value is **never sent to a client**, in either scope,
	 * and cannot be edited here.
	 *
	 * Nothing in base Pi's `settings.json` is a credential today: authentication lives
	 * in `auth.json`, which this surface never reads. Kept because it guards the write
	 * path if that ever changes.
	 */
	secret: z.boolean(),
});
export type SettingDescriptor = z.infer<typeof SettingDescriptorSchema>;

/** What each scope currently holds for one key, and which one wins. */
export const SettingValueViewSchema = z.object({
	key: z.string(),
	/** Absent when that scope does not set the key. Always absent for secrets. */
	global: z.unknown().optional(),
	project: z.unknown().optional(),
	/** What base Pi would use: project, else global, else the default above. */
	effective: z.unknown().optional(),
	source: z.enum(["global", "project", "default"]),
});
export type SettingValueView = z.infer<typeof SettingValueViewSchema>;

/**
 * The tab the client draws itself for anything about models.
 *
 * Shared, because the server puts the model keys on it so the generic renderer leaves
 * them alone, and the client has to know it is the same tab.
 */
export const MODELS_TAB_ID = "mica-models";

export const SettingsTabSchema = z.object({
	id: z.string(),
	label: z.string(),
	/** Group order within this tab. A group with no settings on it is not drawn. */
	groups: z.array(z.string()),
});
export type SettingsTab = z.infer<typeof SettingsTabSchema>;

export const SettingsSnapshotSchema = z.object({
	tabs: z.array(SettingsTabSchema),
	descriptors: z.array(SettingDescriptorSchema),
	values: z.array(SettingValueViewSchema),
	/** Where the two files are, so the UI can say what it is editing. */
	files: z.object({
		global: z.string(),
		project: z.string(),
		/** False when the file does not exist yet; writing creates it. */
		globalExists: z.boolean(),
		projectExists: z.boolean(),
	}),
});
export type SettingsSnapshot = z.infer<typeof SettingsSnapshotSchema>;
