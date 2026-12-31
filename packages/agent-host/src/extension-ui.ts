/**
 * The UI an extension talks to, for a client that is not a terminal.
 *
 * Base Pi hands extensions an `ExtensionUIContext` and they check `hasUI` before
 * reporting anything at all. Binding nothing does not make an extension quiet — it
 * makes it silent: `/mcp` runs, gathers the status it was asked for, finds no UI to
 * put it in, and returns as though nothing happened. The whole MCP adapter is
 * written that way, fifteen `notify` calls each behind a `hasUI` guard.
 *
 * So this exists to say yes. What a web client can serve, it serves; what it cannot
 * serve yet, it declines *out loud*, because a dialog that silently answers "no" is
 * the failure this file was written to end.
 *
 * The rest of the interface is the terminal itself — widgets, footers, headers, the
 * editor, raw key input. Those have no meaning here and are inert. They are spelled
 * out rather than left off: a missing method is a `TypeError` inside the agent, and
 * an extension reaching for a footer should not be able to take a session down.
 */
import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";

export type ExtensionNoticeLevel = "info" | "warning" | "error";

export type ExtensionUiOptions = {
	/** Called with anything the extension wants the person to read. */
	notify: (message: string, level: ExtensionNoticeLevel) => void;
};

export function createExtensionUi(options: ExtensionUiOptions): ExtensionUIContext {
	/*
	 * Declining where the caller can see it.
	 *
	 * `select`, `confirm`, `input` and `editor` are questions, and a question this
	 * client cannot ask has to be answered somehow. Answering "no" quietly would
	 * leave an extension reporting that the person refused something they were never
	 * offered. Saying so costs one line and is true.
	 */
	const cannotAsk = (what: string, title: string): void =>
		options.notify(
			`This command asked for ${what} ("${title}"), which mica cannot show yet, so it was left unanswered.`,
			"warning",
		);

	const noop = (): void => undefined;

	return {
		notify: (message, type) => options.notify(message, type ?? "info"),

		select: async (title) => {
			cannotAsk("a choice", title);
			return undefined;
		},
		confirm: async (title) => {
			cannotAsk("a confirmation", title);
			return false;
		},
		input: async (title) => {
			cannotAsk("some text", title);
			return undefined;
		},
		editor: async (title) => {
			cannotAsk("an editor", title);
			return undefined;
		},
		/*
		 * A component, drawn by the extension itself against a terminal it is handed.
		 * There is no honest stand-in, and the signature promises a value that can only
		 * come from the person. Refusing is the only truthful answer, and it surfaces
		 * as a session error rather than a wait with no end.
		 */
		custom: () =>
			Promise.reject(new Error("this command needs a terminal component, which mica cannot draw")),

		// The terminal's own furniture. Nothing here has a place in a web client, and
		// an extension setting it is not doing anything wrong.
		setStatus: noop,
		setWorkingMessage: noop,
		setWorkingVisible: noop,
		setWorkingIndicator: noop,
		setHiddenThinkingLabel: noop,
		setWidget: noop,
		setFooter: noop,
		setHeader: noop,
		setTitle: noop,
		pasteToEditor: noop,
		setEditorText: noop,
		getEditorText: () => "",
		setEditorComponent: noop,
		getEditorComponent: () => undefined,
		addAutocompleteProvider: noop,
		onTerminalInput: () => noop,

		// Themes and tool folding are the terminal's own presentation. Answered
		// truthfully — there are no themes here, and nothing is expanded — rather than
		// refused, because an extension reading them is only trying to render well.
		/*
		 * A terminal theme, read by extensions that draw their own components. There
		 * is nothing here to describe and no honest value to give, so this is an empty
		 * one: a reader gets `undefined` for whatever colour it wanted, rather than a
		 * property access that throws. The single cast is deliberate and is why the
		 * rest of this object needs none.
		 */
		theme: {} as Theme,
		getAllThemes: () => [],
		getTheme: () => undefined,
		setTheme: () => ({ success: false, error: "mica has no terminal theme to set" }),
		getToolsExpanded: () => false,
		setToolsExpanded: noop,
	};
}
