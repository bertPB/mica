import type { SettingDescriptor, SettingScope, SettingValueView } from "@mica/protocol";
import { type AdmissionSettings, AdmissionSettingsSchema } from "@mica/protocol";
import { type ComponentProps, type CSSProperties, type ReactNode, useState } from "react";
import { ACCENT_CHOICES, type ModeChoice } from "../lib/appearance.ts";
import {
	type BrowserStreamChoice,
	type GuiSettingDescriptor,
	useGuiSettings,
} from "../lib/gui-settings.ts";
import {
	askForNotificationPermission,
	type NotificationPermission,
	notificationPermission,
} from "../lib/notifications.ts";
import { CaretDownGlyph, ResetGlyph } from "./icons.tsx";
import { SegmentedControl, type SegmentedOption } from "./ui/SegmentedControl.tsx";
import { Switch } from "./ui/Switch.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

/** The head of one settings section: a title, an optional line under it, and its actions. */
export function SettingsSectionHead({
	title,
	description,
	actions,
}: {
	title: string;
	description?: ReactNode;
	actions?: ReactNode;
}) {
	return (
		<header className="settings-section__head">
			<div className="settings-section__text">
				<h2 className="settings-section__title">{title}</h2>
				{description ? <p className="settings-section__description">{description}</p> : null}
			</div>
			{actions ? <div className="settings-section__actions">{actions}</div> : null}
		</header>
	);
}

/** Label and help on the left, the control on the right. */
export function SettingsRow({
	label,
	help,
	badge,
	stacked = false,
	children,
}: {
	label: ReactNode;
	help?: ReactNode;
	badge?: ReactNode;
	stacked?: boolean;
	children: ReactNode;
}) {
	return (
		<div className={stacked ? "settings-row settings-row--stacked" : "settings-row"}>
			<div className="settings-row__text">
				<h3 className="settings-row__label">
					{label}
					{badge}
				</h3>
				{help ? <p className="settings-row__help">{help}</p> : null}
			</div>
			<div className="settings-row__control">{children}</div>
		</div>
	);
}

/** A native select drawn as a field. */
export function SettingsSelect({ className, children, ...props }: ComponentProps<"select">) {
	return (
		<label className={className ? `field settings-select ${className}` : "field settings-select"}>
			<select {...props}>{children}</select>
			<CaretDownGlyph />
		</label>
	);
}

/** How a value reads when nothing has been set. */
function describeDefault(descriptor: SettingDescriptor): string {
	if (descriptor.secret) return "hidden";
	const value = descriptor.defaultValue;
	if (value === undefined || value === null) return "unset";
	if (typeof value === "object") return Array.isArray(value) ? `${value.length} entries` : "…";
	return String(value);
}

/**
 * Show the value that applies while editing one scope.
 *
 * An empty scope inherits the other scope or the schema default. Keep explicit false,
 * zero, and empty string values instead of treating them as missing.
 */
export function settingValueForScope(
	descriptor: SettingDescriptor,
	view: SettingValueView | undefined,
	scope: SettingScope,
): unknown {
	const scopedValue = scope === "global" ? view?.global : view?.project;
	if (scopedValue !== undefined) return scopedValue;
	if (!view?.source || view.source === "default") return descriptor.defaultValue;
	return view.effective;
}

function displayValue(value: unknown): string {
	if (value === undefined) return "";
	if (value === null) return "null";
	if (typeof value === "object") return JSON.stringify(value);
	return String(value);
}

const ADMISSION_FIELDS = [
	["maxConcurrentRequests", "Concurrent requests", "Requests in flight per provider."],
	["rootTokenLimit", "Root token limit", "Shared by the parent and its workers."],
	[
		"rootCostLimit",
		"Root cost limit ($)",
		"API-equivalent cost, shared by the parent and its workers. A request whose cost is unknown is blocked while a limit is set.",
	],
] as const;

export function AdmissionSettingsSection({
	value,
	onSet,
}: {
	value: unknown;
	onSet: (value: AdmissionSettings) => void;
}) {
	const settings = AdmissionSettingsSchema.parse(value ?? {});
	const [error, setError] = useState<string>();
	return (
		<>
			{ADMISSION_FIELDS.map(([key, label, description]) => (
				<SettingsRow key={key} label={label} help={description}>
					<label className="field settings-row__field settings-row__field--number">
						<input
							type="number"
							key={`${key}:${settings[key]}`}
							defaultValue={settings[key] ?? ""}
							placeholder={key === "maxConcurrentRequests" ? "4" : "No limit"}
							step={key === "maxConcurrentRequests" ? 1 : "any"}
							onBlur={(event) => {
								const raw = event.target.value.trim();
								const next = { ...settings, [key]: raw ? Number(raw) : undefined };
								const parsed = AdmissionSettingsSchema.safeParse(next);
								if (!parsed.success) {
									setError(
										key === "maxConcurrentRequests"
											? "Concurrency must be a positive whole number."
											: "Limits must be finite positive numbers, or empty.",
									);
									return;
								}
								setError(undefined);
								onSet(parsed.data);
							}}
						/>
					</label>
				</SettingsRow>
			))}
			{error ? <p className="settings-dialog__error">{error}</p> : null}
		</>
	);
}

type RowProps = {
	descriptor: SettingDescriptor;
	view: SettingValueView | undefined;
	scope: SettingScope;
	onSet: (key: string, value: unknown) => void;
};

export function SettingRow({ descriptor, view, scope, onSet }: RowProps) {
	const scopedValue = scope === "global" ? view?.global : view?.project;
	const isSet = scopedValue !== undefined;
	const controlValue = settingValueForScope(descriptor, view, scope);
	const controlText =
		controlValue === undefined || (controlValue === null && !isSet) ? "" : String(controlValue);
	const source = view?.source ?? "default";

	const control = (): ReactNode => {
		if (!descriptor.editable) {
			return (
				<span className="settings-row__value">
					{descriptor.secret
						? "hidden"
						: source === "default"
							? describeDefault(descriptor)
							: displayValue(view?.effective)}
				</span>
			);
		}

		if (descriptor.type === "boolean") {
			return (
				<Switch
					label={descriptor.label}
					checked={controlValue === true}
					onChange={(next) => onSet(descriptor.key, next)}
				/>
			);
		}

		if (descriptor.options && descriptor.options.length > 0) {
			return (
				<SettingsSelect
					className="settings-row__field"
					value={controlValue === undefined || controlValue === null ? "" : String(controlValue)}
					onChange={(event) => onSet(descriptor.key, event.target.value)}
				>
					<option value="" disabled>
						Not set
					</option>
					{descriptor.options.map((option) => (
						<option key={option.value} value={option.value}>
							{option.label}
						</option>
					))}
				</SettingsSelect>
			);
		}

		const number = descriptor.type === "number";
		return (
			<label
				className={
					number
						? "field settings-row__field settings-row__field--number"
						: "field settings-row__field"
				}
			>
				<input
					/*
					 * Remount when the scope or the displayed value changes.
					 *
					 * This field is uncontrolled so that typing does not fight a round trip on
					 * every keystroke. The displayed value can come from the other scope or the
					 * schema default, so the key must use that value instead of only the selected
					 * scope. This keeps a scope switch from leaving stale text in the field.
					 */
					key={`${descriptor.key}:${scope}:${String(controlValue)}`}
					type={number ? "number" : "text"}
					defaultValue={controlText}
					placeholder="Not set"
					onBlur={(event) => {
						const raw = event.target.value.trim();
						if (!isSet && raw === controlText) return;
						// An emptied field means "clear", which is not the same as writing "".
						if (raw.length === 0) {
							if (isSet) onSet(descriptor.key, null);
							return;
						}
						if (number) {
							const parsed = Number(raw);
							if (!Number.isFinite(parsed)) return;
							onSet(descriptor.key, parsed);
							return;
						}
						onSet(descriptor.key, raw);
					}}
				/>
				{number && descriptor.unit ? <span>{descriptor.unit}</span> : null}
			</label>
		);
	};

	return (
		<SettingsRow
			label={descriptor.label}
			help={descriptor.description}
			badge={
				descriptor.secret ? (
					<span className="settings-badge">credential</span>
				) : !descriptor.editable ? (
					<span className="settings-badge">read-only</span>
				) : null
			}
		>
			{/* Before the control, so the control keeps its place when a setting goes from inherited to set. */}
			{descriptor.editable && isSet ? (
				<Tooltip content={`Clear from ${scope}`} delay={200}>
					<button
						type="button"
						className="icon-btn settings-row__reset"
						onClick={() => onSet(descriptor.key, null)}
						aria-label={`Clear ${descriptor.label} from ${scope}`}
					>
						<ResetGlyph size={14} />
					</button>
				</Tooltip>
			) : null}
			{control()}
		</SettingsRow>
	);
}

const MODE_OPTIONS: readonly SegmentedOption<ModeChoice>[] = [
	{ value: "light", label: "Light" },
	{ value: "dark", label: "Dark" },
	{ value: "system", label: "System" },
];

const BROWSER_STREAM_OPTIONS: readonly SegmentedOption<BrowserStreamChoice>[] = [
	{ value: "light", label: "Light" },
	{ value: "balanced", label: "Balanced" },
	{ value: "sharp", label: "Sharp" },
];

/**
 * One interface setting.
 *
 * There is no description here: a label and a control are enough, because the control
 * shows the state. The descriptions stay in the descriptors so that search can still
 * read them.
 */
export function GuiSettingRow({ descriptor }: { descriptor: GuiSettingDescriptor }) {
	if (descriptor.control === "mode") return <ModeRow label={descriptor.label} />;
	if (descriptor.control === "accent") return <AccentRow label={descriptor.label} />;
	if (descriptor.control === "notifications") return <NotificationRow label={descriptor.label} />;
	if (descriptor.control === "browserStream") return <BrowserStreamRow label={descriptor.label} />;
	return <SwitchRow descriptor={descriptor} />;
}

/**
 * The one switch that needs the browser's permission.
 *
 * Switching it on asks for permission, because a browser only grants it from a click
 * and this click is the only one there is. A browser that refuses leaves the switch off
 * and says so, since a switch that silently will not stay on is worse than no switch.
 */
function NotificationRow({ label }: { label: string }) {
	const enabled = useGuiSettings((state) => state.notificationsEnabled);
	const setGuiSetting = useGuiSettings((state) => state.setGuiSetting);
	const [permission, setPermission] = useState<NotificationPermission>(notificationPermission);

	const choose = (next: boolean): void => {
		if (!next) {
			setGuiSetting("notificationsEnabled", false);
			return;
		}
		void askForNotificationPermission().then((answer) => {
			setPermission(answer);
			setGuiSetting("notificationsEnabled", answer === "granted");
		});
	};

	const refusal =
		permission === "denied"
			? "Your browser blocks notifications for this page. Allow them in its site settings, then switch this on again."
			: permission === "unsupported"
				? "This browser cannot post notifications. The tab title and the sound still work."
				: undefined;

	return (
		<SettingsRow label={label} help={refusal}>
			<Switch label={label} checked={enabled} onChange={choose} />
		</SettingsRow>
	);
}

function SwitchRow({
	descriptor,
}: {
	descriptor: Extract<GuiSettingDescriptor, { control: "boolean" }>;
}) {
	const value = useGuiSettings((state) => state[descriptor.key]);
	const setGuiSetting = useGuiSettings((state) => state.setGuiSetting);
	return (
		<SettingsRow label={descriptor.label}>
			<Switch
				label={descriptor.label}
				checked={value}
				onChange={(next) => setGuiSetting(descriptor.key, next)}
			/>
		</SettingsRow>
	);
}

function ModeRow({ label }: { label: string }) {
	const mode = useGuiSettings((state) => state.mode);
	const setGuiSetting = useGuiSettings((state) => state.setGuiSetting);
	return (
		<SettingsRow label={label}>
			<SegmentedControl
				options={MODE_OPTIONS}
				value={mode}
				onChange={(next) => setGuiSetting("mode", next)}
			/>
		</SettingsRow>
	);
}

/**
 * One control for the pair, because quality and width trade against each other and
 * choosing them apart mostly finds combinations that are worse than these three.
 */
function BrowserStreamRow({ label }: { label: string }) {
	const choice = useGuiSettings((state) => state.browserStream);
	const setGuiSetting = useGuiSettings((state) => state.setGuiSetting);
	return (
		<SettingsRow label={label}>
			<SegmentedControl
				options={BROWSER_STREAM_OPTIONS}
				value={choice}
				onChange={(next) => setGuiSetting("browserStream", next)}
			/>
		</SettingsRow>
	);
}

function AccentRow({ label }: { label: string }) {
	const accent = useGuiSettings((state) => state.accentColor);
	const setGuiSetting = useGuiSettings((state) => state.setGuiSetting);

	return (
		<SettingsRow label={label}>
			<div className="settings-swatches">
				{ACCENT_CHOICES.map((choice) => (
					<button
						key={choice.id}
						type="button"
						className="settings-swatch"
						aria-pressed={accent === choice.id}
						style={{ "--settings-swatch": `var(${choice.swatchToken})` } as CSSProperties}
						onClick={() => setGuiSetting("accentColor", choice.id)}
					>
						{choice.label}
					</button>
				))}
			</div>
		</SettingsRow>
	);
}
