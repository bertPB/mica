import { useEffect, useRef, useState } from "react";
import { SearchGlyph } from "./icons.tsx";
import { Modal } from "./ui/Modal.tsx";

export type AppCommand = {
	label: string;
	shortcut?: string;
	run: () => void;
	disabled?: boolean;
};

export function formatShortcut(shortcut: string, mac: boolean): string {
	return shortcut
		.split("+")
		.map(
			(key) =>
				({ Mod: mac ? "⌘" : "Ctrl", Alt: mac ? "⌥" : "Alt", Shift: mac ? "⇧" : "Shift" })[key] ??
				key,
		)
		.join(mac ? " " : "+");
}

export function matchesAppCommand(label: string, query: string): boolean {
	const words = query.trim().toLowerCase().split(/\s+/);
	return words.every((word) => label.toLowerCase().includes(word));
}

const references = [
	["Focus session search", "Mod+K"],
	["Step model pairing (Alt reverses)", "Mod+."],
	["Open model palette", "Mod+Shift+."],
	["Send or interject", "Enter"],
	["Insert newline", "Shift+Enter"],
	["Queue while running", "Mod+Enter"],
	["Stop running turn or dismiss picker", "Escape"],
	["Recall older / newer prompt", "↑ / ↓"],
	["Row menu: rename", "R"],
	["Row menu: archive", "A"],
	["Row menu: delete", "D"],
	["Row menu: pin / unpin", "P / U"],
];

export function AppCommandMenu({
	commands,
	onClose,
}: {
	commands: AppCommand[];
	onClose: () => void;
}) {
	const [query, setQuery] = useState("");
	const [active, setActive] = useState(0);
	const inputRef = useRef<HTMLInputElement>(null);
	const activeRef = useRef<HTMLButtonElement>(null);
	const mac = /Mac|iPhone|iPad/.test(navigator.platform);
	const shown = commands.filter((command) => matchesAppCommand(command.label, query));
	const runnable = shown.filter((command) => !command.disabled);
	const selected = runnable[Math.min(active, Math.max(0, runnable.length - 1))];
	const shownReferences = references.filter(([label]) => matchesAppCommand(label ?? "", query));
	useEffect(() => {
		inputRef.current?.focus();
	}, []);
	useEffect(() => {
		if (selected) activeRef.current?.scrollIntoView({ block: "nearest" });
	}, [selected]);
	const choose = (command: AppCommand): void => {
		if (command.disabled) return;
		onClose();
		command.run();
	};
	return (
		<Modal
			width="form"
			onClose={onClose}
			className="command-menu picker"
			role="dialog"
			aria-label="Commands and shortcuts"
		>
			<header className="picker__field">
				<SearchGlyph />
				<input
					ref={inputRef}
					aria-label="Filter app commands"
					placeholder="Find an action or shortcut"
					value={query}
					onChange={(event) => {
						setQuery(event.target.value);
						setActive(0);
					}}
					onKeyDown={(event) => {
						if (event.nativeEvent.isComposing) return;
						if (event.key === "ArrowDown" || event.key === "ArrowUp") {
							event.preventDefault();
							setActive(
								Math.max(
									0,
									Math.min(runnable.length - 1, active + (event.key === "ArrowDown" ? 1 : -1)),
								),
							);
						} else if (event.key === "Enter") {
							event.preventDefault();
							if (selected) choose(selected);
						} else if (event.key === "Escape") {
							event.preventDefault();
							event.stopPropagation();
							onClose();
						}
					}}
				/>
			</header>
			<div className="picker__rows">
				{shown.map((command) => (
					<button
						key={command.label}
						ref={command === selected ? activeRef : undefined}
						type="button"
						disabled={command.disabled}
						className="picker__row"
						data-selected={command === selected}
						onMouseEnter={() => setActive(runnable.indexOf(command))}
						onClick={() => choose(command)}
					>
						{command.label}
						{command.shortcut ? (
							<kbd className="command-menu__aside">{formatShortcut(command.shortcut, mac)}</kbd>
						) : null}
					</button>
				))}
				{shownReferences.length > 0 ? (
					<section>
						<h3 className="picker__heading">Composer and row shortcuts</h3>
						{shownReferences.map(([label, shortcut]) => (
							<div key={label} className="picker__row command-menu__reference">
								{label}
								<kbd className="command-menu__aside">{formatShortcut(shortcut ?? "", mac)}</kbd>
							</div>
						))}
					</section>
				) : null}
				{shown.length === 0 && shownReferences.length === 0 ? (
					<p className="picker__empty">Nothing matches</p>
				) : null}
			</div>
		</Modal>
	);
}
