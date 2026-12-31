import type { ModelInfo, ThinkingLevel } from "@mica/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { modelKey, modelLabel, providerName } from "../lib/models.ts";
import { AddInlineGlyph, DismissGlyph } from "./icons.tsx";
import { SettingsRow, SettingsSectionHead, SettingsSelect } from "./SettingsRows.tsx";
import { Button } from "./ui/button.tsx";
import { Switch } from "./ui/Switch.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

/** The thinking levels a setting may hold. Base Pi also names `off` and `minimal`. */
export type ModelThinkingLevel = ThinkingLevel;
export const MODEL_THINKING_LEVELS = [
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const satisfies readonly ModelThinkingLevel[];

export type ModelRoleValue = {
	provider: string;
	modelId: string;
	thinkingLevel?: ModelThinkingLevel;
};

export type ModelRoleMap = Record<string, ModelRoleValue>;
export type ModelThinkingLevelMap = Record<string, ModelThinkingLevel>;
export type DefaultModelRoleSettings = {
	defaultProvider: string;
	defaultModel: string;
	defaultThinkingLevel: ModelThinkingLevel | null;
};

/**
 * Translate the pinned role into the three names base Pi stores.
 *
 * Keeping this conversion separate makes it impossible for the default role to
 * accidentally join the `modelRoles` map.
 */
export function defaultRoleSettingValues(
	role: Pick<ModelRoleValue, "provider" | "modelId" | "thinkingLevel">,
): DefaultModelRoleSettings {
	return {
		defaultProvider: role.provider,
		defaultModel: role.modelId,
		defaultThinkingLevel: role.thinkingLevel ?? null,
	};
}

export type ModelGroup = {
	provider: string;
	models: ModelInfo[];
};

function recordValue(value: unknown): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
	return value as Record<string, unknown>;
}

function configuredThinkingLevel(value: unknown): ModelThinkingLevel | undefined {
	if (typeof value !== "string") return undefined;
	return (MODEL_THINKING_LEVELS as readonly string[]).includes(value)
		? (value as ModelThinkingLevel)
		: undefined;
}

function roleValue(value: unknown): ModelRoleValue | undefined {
	const record = recordValue(value);
	if (typeof record.provider !== "string" || typeof record.modelId !== "string") return undefined;
	const thinkingLevel = configuredThinkingLevel(record.thinkingLevel);
	return {
		provider: record.provider,
		modelId: record.modelId,
		...(thinkingLevel === undefined ? {} : { thinkingLevel }),
	};
}

/**
 * Copy a role map for a write while dropping the reserved `default` entry.
 *
 * A copy keeps the other roles in the payload. The default role is represented by
 * three base Pi keys instead, so it must never be put back under `modelRoles`.
 */
export function modelRoleMapForWrite(value: unknown): ModelRoleMap {
	const next = { ...recordValue(value) } as ModelRoleMap;
	delete next.default;
	return next;
}

/** Read valid non-default roles for drawing. */
export function modelRolesFromValue(value: unknown): ModelRoleMap {
	const roles: ModelRoleMap = {};
	for (const [name, valueForRole] of Object.entries(modelRoleMapForWrite(value))) {
		const role = roleValue(valueForRole);
		if (role !== undefined) roles[name] = role;
	}
	return roles;
}

/** Add or replace one role in one complete map value. */
export function setModelRole(value: unknown, name: string, role: ModelRoleValue): ModelRoleMap {
	const next = modelRoleMapForWrite(value);
	if (name !== "default") next[name] = role;
	return next;
}

/**
 * Rename one role in one complete map value.
 *
 * The returned object has either the old key or the new key, never both, so callers
 * can send it as one write.
 */
export function renameModelRole(value: unknown, oldName: string, newName: string): ModelRoleMap {
	const next = modelRoleMapForWrite(value);
	if (oldName === "default" || newName === "default" || oldName === newName) return next;
	if (!(oldName in next) || newName in next) return next;
	const role = next[oldName];
	if (role === undefined) return next;
	delete next[oldName];
	next[newName] = role;
	return next;
}

/** Remove one role, using null when the complete map is now empty. */
export function removeModelRole(value: unknown, name: string): ModelRoleMap | null {
	const next = modelRoleMapForWrite(value);
	if (name !== "default") delete next[name];
	return Object.keys(next).length === 0 ? null : next;
}

/**
 * Set one per-model level in one complete map value.
 *
 * An undefined level means the model should use the default, so its entry is
 * deleted. An empty map is a clear rather than an empty object.
 */
export function setModelThinkingLevel(
	value: unknown,
	key: string,
	level: ModelThinkingLevel | undefined,
): ModelThinkingLevelMap | null {
	const next = { ...recordValue(value) } as ModelThinkingLevelMap;
	if (level === undefined) delete next[key];
	else next[key] = level;
	return Object.keys(next).length === 0 ? null : next;
}

/** Read valid per-model levels for drawing. */
export function modelThinkingLevelsFromValue(value: unknown): ModelThinkingLevelMap {
	const levels: ModelThinkingLevelMap = {};
	for (const [key, valueForKey] of Object.entries(recordValue(value))) {
		const level = configuredThinkingLevel(valueForKey);
		if (level !== undefined) levels[key] = level;
	}
	return levels;
}

/**
 * A role name is checked before any model picker change can write it. Names are
 * case-sensitive because base Pi uses the key as written.
 */
export function isModelRoleNameAvailable(
	name: string,
	existingNames: Iterable<string>,
	currentName?: string,
): boolean {
	const candidate = name.trim();
	if (candidate.length === 0 || candidate === "default") return false;
	for (const existing of existingNames) {
		if (existing !== currentName && existing === candidate) return false;
	}
	return true;
}

export function groupModels(models: readonly ModelInfo[]): ModelGroup[] {
	const groups = new Map<string, ModelInfo[]>();
	for (const model of models) {
		const group = groups.get(model.provider) ?? [];
		group.push(model);
		groups.set(model.provider, group);
	}
	return Array.from(groups, ([provider, groupedModels]) => ({
		provider,
		models: groupedModels,
	}));
}

export function matchesModelQuery(model: ModelInfo, query: string): boolean {
	const needle = query.trim().toLowerCase();
	if (needle.length === 0) return true;
	return `${model.provider}/${model.id} ${model.name ?? ""}`.toLowerCase().includes(needle);
}

type ModelPickerProps = {
	models: readonly ModelInfo[];
	provider: string;
	modelId: string;
	label: string;
	onChange: (provider: string, modelId: string) => void;
	/** Offers "Default" as a choice, for a model that may be left unset. */
	onClear?: () => void;
};

function providerChoices(models: readonly ModelInfo[], currentProvider: string): string[] {
	const providers = Array.from(new Set(models.map((model) => model.provider)));
	if (currentProvider.length > 0 && !providers.includes(currentProvider))
		providers.push(currentProvider);
	return providers;
}

function modelChoices(
	models: readonly ModelInfo[],
	provider: string,
	currentModelId: string,
): ModelInfo[] {
	const choices = models.filter((model) => model.provider === provider);
	if (
		currentModelId.length > 0 &&
		!choices.some((model) => model.id === currentModelId) &&
		provider.length > 0
	) {
		return [
			{
				provider,
				id: currentModelId,
				name: `${currentModelId} (not in catalog)`,
				thinkingLevels: [],
			},
			...choices,
		];
	}
	return choices;
}

/** One select for the pair, grouped by provider, as a model id only means something with its provider. */
export function ModelPicker({
	models,
	provider,
	modelId,
	label,
	onChange,
	onClear,
}: ModelPickerProps) {
	return (
		<SettingsSelect
			value={provider && modelId ? JSON.stringify([provider, modelId]) : ""}
			aria-label={label}
			onChange={(event) => {
				if (event.target.value === "") {
					onClear?.();
					return;
				}
				const [nextProvider, nextModelId] = JSON.parse(event.target.value) as [string, string];
				onChange(nextProvider, nextModelId);
			}}
		>
			<option value="" disabled={!onClear}>
				{onClear ? "Default" : "Choose a model"}
			</option>
			{providerChoices(models, provider).map((name) => (
				<optgroup key={name} label={name}>
					{modelChoices(models, name, name === provider ? modelId : "").map((model) => (
						<option key={model.id} value={JSON.stringify([name, model.id])}>
							{model.name?.trim() || model.id}
						</option>
					))}
				</optgroup>
			))}
		</SettingsSelect>
	);
}

export function ThinkingPicker({
	value,
	label,
	levels = MODEL_THINKING_LEVELS,
	onChange,
}: {
	value: ModelThinkingLevel | undefined;
	label: string;
	levels?: readonly ModelThinkingLevel[];
	onChange: (level: ModelThinkingLevel | undefined) => void;
}) {
	return (
		<SettingsSelect
			value={value ?? ""}
			aria-label={label}
			onChange={(event) => onChange(configuredThinkingLevel(event.target.value))}
		>
			<option value="">Default</option>
			{levels.map((level) => (
				<option key={level} value={level}>
					{level}
				</option>
			))}
		</SettingsSelect>
	);
}

type RoleRowProps = {
	name: string;
	role: ModelRoleValue;
	existingNames: readonly string[];
	models: readonly ModelInfo[];
	onChange: (name: string, role: ModelRoleValue) => void;
	onRename: (oldName: string, newName: string) => void;
	onRemove: (name: string) => void;
};

function RoleRow({
	name,
	role,
	existingNames,
	models,
	onChange,
	onRename,
	onRemove,
}: RoleRowProps) {
	const [storedName, setStoredName] = useState(name);
	const [draftName, setDraftName] = useState(name);
	const [currentRole, setCurrentRole] = useState(role);
	const [nameError, setNameError] = useState<string>();

	useEffect(() => {
		setStoredName(name);
		setDraftName(name);
	}, [name]);
	useEffect(() => {
		setCurrentRole(role);
	}, [role.provider, role.modelId, role.thinkingLevel, role]);

	const updateRole = (next: ModelRoleValue): void => {
		setCurrentRole(next);
		onChange(storedName, next);
	};

	const commitName = (): void => {
		const nextName = draftName.trim();
		if (!isModelRoleNameAvailable(nextName, existingNames, storedName)) {
			setNameError("Role names must be unique and non-empty.");
			return;
		}
		setNameError(undefined);
		if (nextName === storedName) return;
		setStoredName(nextName);
		setDraftName(nextName);
		onRename(storedName, nextName);
	};

	return (
		<>
			<div className="settings-roles__row">
				<input
					className="settings-roles__name"
					value={draftName}
					aria-label={`${storedName} role name`}
					onChange={(event) => {
						setDraftName(event.target.value);
						setNameError(undefined);
					}}
					onBlur={commitName}
				/>
				<ModelPicker
					models={models}
					provider={currentRole.provider}
					modelId={currentRole.modelId}
					label={`${storedName} model`}
					onChange={(provider, modelId) => updateRole({ ...currentRole, provider, modelId })}
				/>
				<ThinkingPicker
					value={currentRole.thinkingLevel}
					label={`${storedName} thinking level`}
					onChange={(thinkingLevel) => {
						if (thinkingLevel === undefined) {
							const { thinkingLevel: _removed, ...withoutThinking } = currentRole;
							updateRole(withoutThinking);
						} else {
							updateRole({ ...currentRole, thinkingLevel });
						}
					}}
				/>
				<Tooltip content="Remove role" delay={200}>
					<button
						type="button"
						className="icon-btn"
						aria-label={`Remove ${storedName} role`}
						onClick={() => onRemove(storedName)}
					>
						<DismissGlyph />
					</button>
				</Tooltip>
			</div>
			{nameError ? <p className="settings-roles__error">{nameError}</p> : null}
		</>
	);
}

type DraftRole = {
	name: string;
	provider: string;
	modelId: string;
	thinkingLevel?: ModelThinkingLevel;
};

function NewRoleRow({
	models,
	existingNames,
	onSave,
	onCancel,
}: {
	models: readonly ModelInfo[];
	existingNames: readonly string[];
	onSave: (name: string, role: ModelRoleValue) => void;
	onCancel: () => void;
}) {
	const firstModel = models[0];
	const [draft, setDraft] = useState<DraftRole>({
		name: "",
		provider: firstModel?.provider ?? "",
		modelId: firstModel?.id ?? "",
	});
	const [error, setError] = useState<string>();

	const save = (): void => {
		const name = draft.name.trim();
		if (!isModelRoleNameAvailable(name, existingNames)) {
			setError("Role names must be unique and non-empty.");
			return;
		}
		if (draft.provider.length === 0 || draft.modelId.length === 0) {
			setError("Choose a provider and model.");
			return;
		}
		setError(undefined);
		onSave(name, {
			provider: draft.provider,
			modelId: draft.modelId,
			...(draft.thinkingLevel === undefined ? {} : { thinkingLevel: draft.thinkingLevel }),
		});
	};

	return (
		<>
			<div className="settings-roles__row">
				<label className="field">
					<input
						value={draft.name}
						aria-label="New role name"
						placeholder="Role name"
						onChange={(event) => {
							setDraft((current) => ({ ...current, name: event.target.value }));
							setError(undefined);
						}}
					/>
				</label>
				<ModelPicker
					models={models}
					provider={draft.provider}
					modelId={draft.modelId}
					label="New role model"
					onChange={(provider, modelId) => {
						setDraft((current) => ({ ...current, provider, modelId }));
						setError(undefined);
					}}
				/>
				<ThinkingPicker
					value={draft.thinkingLevel}
					label="New role thinking level"
					onChange={(thinkingLevel) => {
						setDraft((current) => ({ ...current, thinkingLevel }));
						setError(undefined);
					}}
				/>
			</div>
			<div className="settings-roles__new-actions">
				{error ? <p className="settings-roles__error">{error}</p> : null}
				<Button size="sm" variant="dismiss" onClick={onCancel}>
					Cancel
				</Button>
				<Button size="sm" variant="commit" onClick={save}>
					Save role
				</Button>
			</div>
		</>
	);
}

type DefaultRoleRowProps = {
	models: readonly ModelInfo[];
	provider?: string;
	modelId?: string;
	thinkingLevel?: unknown;
	onSet: (key: string, value: unknown) => void;
};

function DefaultRoleRow({
	models,
	provider: initialProvider,
	modelId: initialModelId,
	thinkingLevel: initialThinkingLevel,
	onSet,
}: DefaultRoleRowProps) {
	const parsedInitialThinking = configuredThinkingLevel(initialThinkingLevel);
	const [current, setCurrent] = useState({
		provider: initialProvider ?? "",
		modelId: initialModelId ?? "",
		thinkingLevel: parsedInitialThinking,
	});

	useEffect(() => {
		setCurrent({
			provider: initialProvider ?? "",
			modelId: initialModelId ?? "",
			thinkingLevel: parsedInitialThinking,
		});
	}, [initialProvider, initialModelId, parsedInitialThinking]);

	const setModel = (provider: string, modelId: string): void => {
		const nextRole = { ...current, provider, modelId };
		const nextSettings = defaultRoleSettingValues(nextRole);
		setCurrent(nextRole);
		if (provider !== current.provider) onSet("defaultProvider", nextSettings.defaultProvider);
		if (modelId !== current.modelId) onSet("defaultModel", nextSettings.defaultModel);
	};

	return (
		<div className="settings-roles__row">
			<span className="settings-roles__name">default</span>
			<ModelPicker
				models={models}
				provider={current.provider}
				modelId={current.modelId}
				label="Default role model"
				onChange={setModel}
			/>
			<ThinkingPicker
				value={current.thinkingLevel}
				label="Default role thinking level"
				onChange={(thinkingLevel) => {
					const nextRole = { ...current, thinkingLevel };
					const nextSettings = defaultRoleSettingValues(nextRole);
					setCurrent(nextRole);
					onSet("defaultThinkingLevel", nextSettings.defaultThinkingLevel);
				}}
			/>
		</div>
	);
}

type Props = {
	models: readonly ModelInfo[];
	allModels: readonly ModelInfo[];
	hiddenModels: readonly string[];
	onSetModelVisibility: (model: ModelInfo, visible: boolean) => void;
	onSetProviderVisibility: (models: readonly ModelInfo[], visible: boolean) => void;
	showRoleEditor?: boolean;
	defaultProvider?: string;
	defaultModel?: string;
	defaultThinkingLevel?: unknown;
	modelRoles?: unknown;
	modelThinkingLevels?: unknown;
	onSetSetting?: (key: string, value: unknown) => void;
};

/**
 * The Models tab has file-backed role controls above the browser-only visibility list.
 *
 * Visibility remains a browser setting. Roles and effort overrides are complete map
 * writes to the selected base Pi settings file.
 */
export function ModelsSettingsSection({
	models,
	allModels,
	hiddenModels,
	onSetModelVisibility,
	onSetProviderVisibility,
	showRoleEditor = true,
	defaultProvider,
	defaultModel,
	defaultThinkingLevel,
	modelRoles,
	modelThinkingLevels,
	onSetSetting,
}: Props) {
	const hidden = new Set(hiddenModels);
	const allModelsByProvider = new Map(
		groupModels(allModels).map((group) => [group.provider, group.models] as const),
	);
	const [roles, setRoles] = useState<ModelRoleMap>(() => modelRoleMapForWrite(modelRoles));
	const rolesRef = useRef(roles);
	const [thinkingLevels, setThinkingLevels] = useState<ModelThinkingLevelMap>(() =>
		modelThinkingLevelsFromValue(modelThinkingLevels),
	);
	const thinkingLevelsRef = useRef(thinkingLevels);
	const [newRole, setNewRole] = useState(false);
	const writeSetting = onSetSetting ?? (() => undefined);

	useEffect(() => {
		const next = modelRoleMapForWrite(modelRoles);
		rolesRef.current = next;
		setRoles(next);
	}, [modelRoles]);
	useEffect(() => {
		const next = modelThinkingLevelsFromValue(modelThinkingLevels);
		thinkingLevelsRef.current = next;
		setThinkingLevels(next);
	}, [modelThinkingLevels]);

	const roleEntries = useMemo(
		() =>
			Object.entries(modelRolesFromValue(roles)).sort(([left], [right]) =>
				left.localeCompare(right),
			),
		[roles],
	);
	const existingRoleNames = roleEntries.map(([name]) => name);
	const commitRoles = (next: ModelRoleMap): void => {
		rolesRef.current = next;
		setRoles(next);
		writeSetting("modelRoles", next);
	};
	const commitThinkingLevels = (key: string, level: ModelThinkingLevel | undefined): void => {
		const next = setModelThinkingLevel(thinkingLevelsRef.current, key, level);
		const stored = next ?? {};
		thinkingLevelsRef.current = stored;
		setThinkingLevels(stored);
		writeSetting("modelThinkingLevels", next);
	};

	return (
		<>
			{showRoleEditor ? (
				<>
					<SettingsSectionHead
						title="Model roles"
						description={
							<>
								New sessions and the <code>pi</code> command start on the default role. Subagents
								ask for a role by name.
							</>
						}
						actions={
							<Button size="sm" disabled={newRole} onClick={() => setNewRole(true)}>
								<AddInlineGlyph />
								Add role
							</Button>
						}
					/>
					<div className="settings-roles">
						<div className="settings-roles__row settings-roles__row--head">
							<span>Role</span>
							<span>Model</span>
							<span>Effort</span>
						</div>
						<DefaultRoleRow
							models={allModels}
							provider={defaultProvider}
							modelId={defaultModel}
							thinkingLevel={defaultThinkingLevel}
							onSet={writeSetting}
						/>
						{roleEntries.map(([name, role]) => (
							<RoleRow
								key={name}
								name={name}
								role={role}
								existingNames={existingRoleNames}
								models={allModels}
								onChange={(roleName, nextRole) => {
									commitRoles(setModelRole(rolesRef.current, roleName, nextRole));
								}}
								onRename={(oldName, newName) => {
									commitRoles(renameModelRole(rolesRef.current, oldName, newName));
								}}
								onRemove={(roleName) => {
									const next = removeModelRole(rolesRef.current, roleName);
									const stored = next ?? {};
									rolesRef.current = stored;
									setRoles(stored);
									writeSetting("modelRoles", next);
								}}
							/>
						))}
						{newRole ? (
							<NewRoleRow
								models={allModels}
								existingNames={existingRoleNames}
								onSave={(name, role) => {
									commitRoles(setModelRole(rolesRef.current, name, role));
									setNewRole(false);
								}}
								onCancel={() => setNewRole(false)}
							/>
						) : null}
					</div>
				</>
			) : null}
			{models.length || !showRoleEditor ? (
				<SettingsSectionHead
					title="Model picker"
					description="A hidden model can still be reached by a fallback chain or by cycling models."
				/>
			) : null}
			{groupModels(models).map((group) => {
				const providerModels = allModelsByProvider.get(group.provider) ?? group.models;
				const allVisible = providerModels.every((model) => !hidden.has(modelKey(model)));
				return (
					<section className="settings-mgroup" key={group.provider}>
						<header className="settings-mgroup__head">
							<h3>{providerName(group.provider)}</h3>
							<Button
								size="xs"
								variant="dismiss"
								aria-label={`${allVisible ? "Hide" : "Show"} all ${providerName(group.provider)} models`}
								onClick={() => onSetProviderVisibility(group.models, !allVisible)}
							>
								{allVisible ? "Hide all" : "Show all"}
							</Button>
						</header>
						{group.models.map((model) => {
							const key = modelKey(model);
							return (
								<SettingsRow
									key={key}
									label={model.name?.trim() || model.id}
									help={<code>{model.id}</code>}
								>
									<ThinkingPicker
										value={configuredThinkingLevel(thinkingLevels[key])}
										label={`${modelLabel(model)} thinking level`}
										onChange={(next) => commitThinkingLevels(key, next)}
									/>
									<Switch
										checked={!hidden.has(key)}
										label={`${hidden.has(key) ? "Show" : "Hide"} ${modelLabel(model)}`}
										onChange={(visible) => onSetModelVisibility(model, visible)}
									/>
								</SettingsRow>
							);
						})}
					</section>
				);
			})}
		</>
	);
}
