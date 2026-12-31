/**
 * Appearance: the mode and the accent.
 *
 * The mode picks light or dark, or follows the operating system. The accent picks one of
 * four colours. Both are browser preferences: they live next to the other interface
 * settings and never travel to the runtime. The palette itself is in `styles/tokens.css`,
 * so applying them is a class and a marker attribute on the document root.
 */
import { safeStorage } from "./safe-storage.ts";

export const GUI_SETTINGS_STORAGE_KEY = "mica.gui-settings";

/**
 * Where the mode lived before it became an interface setting.
 *
 * A browser that already has a mode keeps it. The key is read and never written, so
 * it drains away as people change the setting.
 */
const LEGACY_MODE_KEY = "mica:theme";

/** Light, dark, or whatever the operating system says. */
export type ModeChoice = "light" | "dark" | "system";

/** What a choice comes out as. */
export type ResolvedMode = "light" | "dark";

export const ACCENT_CHOICES = [
	{ id: "copper", label: "Copper", swatchToken: "--accent-copper" },
	{ id: "lilac", label: "Lilac", swatchToken: "--accent-lilac" },
	{ id: "green", label: "Green", swatchToken: "--accent-green" },
	{ id: "silver", label: "Silver", swatchToken: "--accent-silver" },
] as const;

export type AccentChoice = (typeof ACCENT_CHOICES)[number]["id"];

export const DEFAULT_ACCENT: AccentChoice = "copper";
export const DEFAULT_MODE: ModeChoice = "system";

export type Appearance = {
	mode: ModeChoice;
	accent: AccentChoice;
};

export function isAccentChoice(value: unknown): value is AccentChoice {
	return typeof value === "string" && ACCENT_CHOICES.some((choice) => choice.id === value);
}

export function isModeChoice(value: unknown): value is ModeChoice {
	return value === "light" || value === "dark" || value === "system";
}

/** What the operating system asks for. Dark when it will not say. */
export function systemMode(): ResolvedMode {
	if (typeof window === "undefined" || !window.matchMedia) return "dark";
	return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

export function resolveMode(choice: ModeChoice): ResolvedMode {
	return choice === "system" ? systemMode() : choice;
}

/**
 * Watch the operating system preference.
 *
 * Callers ignore this while an explicit mode is set. The system changing must not
 * override something the user picked deliberately.
 */
export function watchSystemMode(onChange: () => void): () => void {
	if (typeof window === "undefined" || !window.matchMedia) return () => undefined;
	const query = window.matchMedia("(prefers-color-scheme: light)");
	query.addEventListener("change", onChange);
	return () => query.removeEventListener("change", onChange);
}

/** Apply the accent to the document root, removing the marker for the default. */
export function applyAccent(choice: unknown): AccentChoice {
	const root = document.documentElement;
	const resolved = isAccentChoice(choice) ? choice : DEFAULT_ACCENT;
	if (resolved === DEFAULT_ACCENT) {
		delete root.dataset.micaAccent;
		return resolved;
	}
	root.dataset.micaAccent = resolved;
	return resolved;
}

/**
 * The colour the browser paints its own strip with.
 *
 * It only shows when the UI is installed as an app, or in a tab on a phone. The strip
 * behind the clock and the battery belongs to the browser, not to the page, so the
 * manifest has to name a colour for it. A fixed one would be wrong in the other mode, so
 * the manifest value is the starting point and this replaces it. A window at the phone
 * breakpoint is a single panel, header included, so the tag that answers to that width
 * carries the panel colour and the other the ground.
 */
function applyBrowserStripColor(): void {
	const style = getComputedStyle(document.documentElement);
	for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
		const token = meta.hasAttribute("media") ? "--panel" : "--ground";
		const color = style.getPropertyValue(token).trim();
		if (color) meta.setAttribute("content", color);
	}
}

/** Paint the mode and the accent, and report the mode that came out. */
export function applyAppearance(appearance: Appearance): ResolvedMode {
	const resolved = resolveMode(appearance.mode);
	document.documentElement.classList.toggle("dark", resolved === "dark");
	applyAccent(appearance.accent);
	applyBrowserStripColor();
	return resolved;
}

/**
 * The mode a stored envelope asks for.
 *
 * An envelope written before the mode moved here has no mode in it, so the old key
 * answers instead.
 */
export function resolveStoredMode(stored: unknown): ModeChoice {
	if (isModeChoice(stored)) return stored;
	const legacy = safeStorage().getItem(LEGACY_MODE_KEY);
	return isModeChoice(legacy) ? legacy : DEFAULT_MODE;
}

/** Safely decode the Zustand persist envelope the interface settings are kept in. */
export function parseStoredAppearance(raw: string | null): Appearance {
	const fallback: Appearance = {
		mode: resolveStoredMode(undefined),
		accent: DEFAULT_ACCENT,
	};
	if (raw === null) return fallback;
	try {
		const envelope: unknown = JSON.parse(raw);
		if (
			typeof envelope !== "object" ||
			envelope === null ||
			Array.isArray(envelope) ||
			!("state" in envelope) ||
			typeof envelope.state !== "object" ||
			envelope.state === null ||
			Array.isArray(envelope.state)
		)
			return fallback;
		const state: Record<string, unknown> = { ...envelope.state };
		return {
			mode: resolveStoredMode(state.mode),
			accent: isAccentChoice(state.accentColor) ? state.accentColor : DEFAULT_ACCENT,
		};
	} catch {
		return fallback;
	}
}

/** Read the stored appearance without letting a storage failure affect first paint. */
export function readStoredAppearance(): Appearance {
	const raw = safeStorage().getItem(GUI_SETTINGS_STORAGE_KEY);
	return parseStoredAppearance(typeof raw === "string" ? raw : null);
}
