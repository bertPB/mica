import { commandOutputIsVisible, type SlashCommand } from "@mica/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { RefreshGlyph, SearchGlyph } from "./icons.tsx";
import { Modal } from "./ui/Modal.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

/**
 * What choosing a command should do.
 *
 * A command that takes arguments cannot just be run — `/rename` with no title does
 * nothing at all — so it is written into the composer for the user to finish instead.
 * `hint` and `subcommands` are omp's own declarations of that, so this needs no
 * per-command knowledge.
 */
export type CommandChoice = { kind: "run"; text: string } | { kind: "edit"; text: string };

export function chooseCommand(command: SlashCommand): CommandChoice {
	const needsArguments =
		command.source === "skill" ||
		command.hint !== undefined ||
		(command.subcommands?.length ?? 0) > 0;
	return needsArguments
		? { kind: "edit", text: `/${command.name} ` }
		: { kind: "run", text: `/${command.name}` };
}

/**
 * Rank commands against what has been typed.
 *
 * A prefix match on the name beats a match anywhere, which keeps `/context` above
 * `/add-dir` when the query is "co" — substring-only ordering put alphabetical
 * accidents first. Aliases and descriptions still match, just lower.
 */
export function filterCommands(commands: SlashCommand[], query: string): SlashCommand[] {
	const needle = query.trim().replace(/^\//, "").toLowerCase();
	if (needle.length === 0) return commands;

	const scored: Array<{ command: SlashCommand; score: number }> = [];
	for (const command of commands) {
		const name = command.name.toLowerCase();
		const aliases = (command.aliases ?? []).map((alias) => alias.toLowerCase());
		let score = -1;

		if (name.startsWith(needle)) score = 0;
		else if (aliases.some((alias) => alias.startsWith(needle))) score = 1;
		else if (name.includes(needle)) score = 2;
		else if ((command.description ?? "").toLowerCase().includes(needle)) score = 3;

		if (score >= 0) scored.push({ command, score });
	}

	return scored
		.sort((a, b) => a.score - b.score || a.command.name.localeCompare(b.command.name))
		.map((entry) => entry.command);
}

const SOURCE_LABEL: Record<SlashCommand["source"], string> = {
	builtin: "Built in",
	skill: "Skill",
	extension: "Extension",
	custom: "Custom",
	mcp_prompt: "MCP",
	file: "File",
};

type Props = {
	commands: SlashCommand[];
	/** Prefills the filter, so typing "/co" in the composer carries over. */
	initialQuery?: string;
	onRun: (text: string) => void;
	onEdit: (text: string, command?: SlashCommand) => void;
	onClose: () => void;
	/**
	 * Ask the server for the list again, or absent where there is nothing to ask.
	 *
	 * Awaited so the control can say it is working, and expected to reject so it can say
	 * it did not. A refetch has to queue behind whatever the child is already running,
	 * and while a `/skill:…` turn holds that queue the answer is up to 30s away, long
	 * enough that a button with no feedback reads as broken.
	 */
	onReload?: () => void | Promise<void>;
};

/**
 * Slash-command palette.
 *
 * omp exposes 34 builtins that work outside its terminal UI, plus whatever skills,
 * extensions, project command files, and MCP prompts a directory contributes. None of
 * them had any UI before this.
 */
export function CommandPalette({
	commands,
	initialQuery = "",
	onRun,
	onEdit,
	onClose,
	onReload,
}: Props) {
	const [query, setQuery] = useState(initialQuery);
	const [active, setActive] = useState(0);
	const [reloading, setReloading] = useState(false);
	const [failed, setFailed] = useState(false);
	const listRef = useRef<HTMLDivElement>(null);
	const inputRef = useRef<HTMLInputElement>(null);

	const reload = async (): Promise<void> => {
		if (reloading || !onReload) return;
		setReloading(true);
		setFailed(false);
		try {
			await onReload();
		} catch {
			setFailed(true);
		} finally {
			setReloading(false);
			// A disabled button loses focus to the body, and every key this panel
			// handles is bound to the filter, so navigation would silently stop working.
			inputRef.current?.focus();
		}
	};

	const shown = useMemo(() => filterCommands(commands, query), [commands, query]);

	// Keep the highlight in range as the list narrows, or Enter fires on nothing.
	const index = Math.min(active, Math.max(0, shown.length - 1));

	useEffect(() => {
		const element = listRef.current?.children[index];
		if (element instanceof HTMLElement) element.scrollIntoView({ block: "nearest" });
	}, [index]);
	useEffect(() => {
		inputRef.current?.focus();
	}, []);
	/*
	 * Ask on open when there is nothing to show.
	 *
	 * Opening the palette is usually the first thing done to a session, and a session is
	 * not attached until something needs it. So the common case is that the child is
	 * still starting and no list exists yet — several seconds of a panel reading "No
	 * commands yet", which says there are none rather than that it is still coming.
	 * Asking here both starts the attach and gives the wait something to say.
	 *
	 * Mount only. A list that arrives while this is in flight simply renders.
	 */
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs on open, not on change.
	useEffect(() => {
		if (commands.length === 0) void reload();
	}, []);

	const choose = (command: SlashCommand): void => {
		const choice = chooseCommand(command);
		if (choice.kind === "run") onRun(choice.text);
		else onEdit(choice.text, command);
		onClose();
	};

	return (
		<Modal
			width="form"
			onClose={onClose}
			className="command-menu picker"
			role="dialog"
			aria-modal="true"
			aria-label="Run a slash command"
		>
			<header className="picker__field">
				<SearchGlyph />
				<input
					ref={inputRef}
					value={query}
					onChange={(event) => {
						setQuery(event.target.value);
						setActive(0);
					}}
					onKeyDown={(event) => {
						if (event.key === "ArrowDown") {
							event.preventDefault();
							setActive(Math.min(index + 1, shown.length - 1));
						} else if (event.key === "ArrowUp") {
							event.preventDefault();
							setActive(Math.max(index - 1, 0));
						} else if (event.key === "Enter") {
							event.preventDefault();
							const command = shown[index];
							if (command) choose(command);
						} else if (event.key === "Escape") {
							event.preventDefault();
							onClose();
						}
					}}
					placeholder="Find a command"
				/>
				{/*
				 * Always reachable, not only when the list is empty. A list that arrived
				 * short — the first read beat the MCP servers to it, or a push landed while
				 * a source was mid-reload — looks complete, so the one case that needs this
				 * most is the one where the empty state never shows.
				 *
				 * Absent where there is no session to ask, as on the new-session composer.
				 * A control that cannot do anything is worse than no control.
				 */}
				{onReload ? (
					<Tooltip content="Reload" delay={200}>
						<button
							type="button"
							className="icon-btn"
							aria-label="Reload"
							onClick={() => void reload()}
							disabled={reloading}
						>
							<RefreshGlyph />
						</button>
					</Tooltip>
				) : null}
			</header>

			<div ref={listRef} className="picker__rows">
				{commands.length === 0 ? (
					<p className="picker__empty" role="status">
						{failed
							? "Could not read the command list. The agent may be busy."
							: reloading
								? "Asking the agent"
								: "No commands yet"}
					</p>
				) : null}

				{commands.length > 0 && shown.length === 0 ? (
					<p className="picker__empty">Nothing matches</p>
				) : null}

				{shown.map((command, at) => (
					<button
						key={`${command.source}/${command.name}`}
						type="button"
						onClick={() => choose(command)}
						onMouseEnter={() => setActive(at)}
						className="picker__row"
						data-selected={at === index}
					>
						<span className="command-menu__name">
							/{command.name}
							{command.hint ? <small>{command.hint}</small> : null}
						</span>
						<span className="command-menu__description">{command.description}</span>
						<span className="command-menu__aside">{SOURCE_LABEL[command.source]}</span>
					</button>
				))}
			</div>

			{/* Said once here: nearly every command is built in, and each row names its source. */}
			{shown.some((entry) => !commandOutputIsVisible(entry.source)) ? (
				<footer className="command-menu__foot">
					What built-in and extension commands print cannot be shown here.
				</footer>
			) : null}
		</Modal>
	);
}
