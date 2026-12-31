import type { SettingScope } from "@mica/protocol";
import { createContext, type ReactNode, type RefObject, useContext } from "react";
import { motionTransition } from "../lib/motion.ts";

/** The nav and the page fade before the sidebar and the conversation are back in their place. */
export const settingsLeave = () => ({
	x: motionTransition("pane"),
	opacity: motionTransition("leave"),
});

export const SETTINGS_GROUPS = [
	"General",
	"Models & providers",
	"Agent behaviour",
	"Extensions",
] as const;
export type SettingsGroup = (typeof SETTINGS_GROUPS)[number];

/**
 * One section of the framed settings page. A section whose component draws its own
 * head, because its actions live in its own state, sets `ownHead`.
 */
export type SettingsEntry = {
	group: SettingsGroup;
	title: string;
	description?: string;
	ownHead?: boolean;
	content: ReactNode;
};

/** What the framed nav and page share. `SettingsDialog` owns the state behind it. */
export type SettingsFrameState = {
	group: SettingsGroup;
	query: string;
	scope: SettingScope;
	entries: SettingsEntry[];
	active: string | undefined;
	scopeApplies: boolean;
	chat: boolean;
	project: string | undefined;
	error: string | undefined;
	searchRef: RefObject<HTMLInputElement | null>;
	pageRef: RefObject<HTMLDivElement | null>;
	openGroup: (group: SettingsGroup) => void;
	openSection: (title: string) => void;
	search: (query: string) => void;
	changeScope: (scope: SettingScope) => void;
	spy: (scroller: HTMLElement) => void;
	requestClose: () => void;
};

export const SettingsFrameContext = createContext<SettingsFrameState | null>(null);

export function useSettingsFrame(): SettingsFrameState {
	const state = useContext(SettingsFrameContext);
	if (!state) throw new Error("useSettingsFrame needs a SettingsFrameContext provider");
	return state;
}
