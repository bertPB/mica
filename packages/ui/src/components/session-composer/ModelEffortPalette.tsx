import type { ThinkingLevel } from "@mica/protocol";
import {
	Fragment,
	type RefObject,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { type EffortPairing, filterPairings, stepEffort } from "../../lib/effort-mark.ts";
import { formatCount, providerName } from "../../lib/models.ts";
import { usePhone } from "../../lib/phone.ts";
import { useSlidingPlate } from "../../lib/plate.ts";
import { CheckGlyph, SearchGlyph } from "../icons.tsx";
import { Button } from "../ui/button.tsx";
import { Popover, type PopoverPlacement } from "../ui/Popover.tsx";
import { Sheet } from "../ui/Sheet.tsx";

/**
 * The model-and-effort menu, opened by `⌘⇧.` or by the model's name in the composer. A
 * phone gets a sheet instead.
 *
 * One row per model, and one effort row for the model in use: effort belongs to the
 * session's model, so a stop picked here applies at once and the menu stays open.
 * `↑` `↓` walk the models, `↩` sets one, `←` `→` step the effort.
 *
 * No cost column, no latency, nothing that ranks the models for the reader.
 */
export function ModelEffortPalette({
	rows,
	noModels,
	onOpenProviders,
	anchorRef,
	placement,
	focusFilter,
	onPick,
	onPickEffort,
	onClose,
}: {
	rows: readonly EffortPairing[];
	/** No provider offers any. `rows` can still hold the one the session was on. */
	noModels: boolean;
	onOpenProviders: () => void;
	anchorRef: RefObject<HTMLElement | null>;
	placement: PopoverPlacement;
	/** False after a touch open: a focused field would raise a keyboard over the list. */
	focusFilter: boolean;
	onPick: (pairing: EffortPairing, level: ThinkingLevel | undefined) => void;
	onPickEffort: (pairing: EffortPairing, level: ThinkingLevel) => void;
	onClose: () => void;
}) {
	const phone = usePhone();
	const [query, setQuery] = useState("");
	const [highlight, setHighlight] = useState(0);
	// A phone shows the highlight only once a keyboard is in use; a finger has nothing to follow.
	const [keyed, setKeyed] = useState(focusFilter);
	/*
	 * The stop chosen on a row before it is committed, by key. Empty until a rail is
	 * touched, so every row opens on the stop the session already recorded for it.
	 */
	const [drafts, setDrafts] = useState<Record<string, ThinkingLevel>>({});
	const inputRef = useRef<HTMLInputElement>(null);
	const dialogRef = useRef<HTMLDivElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const stopsRef = useRef<HTMLDivElement>(null);
	useSlidingPlate(stopsRef, "[aria-checked=true]");

	const matches = useMemo(() => {
		const found = filterPairings(rows, query);
		if (!phone) return found;
		// A phone lists models under their provider, so the arrows walk them in that order.
		const providers = [...new Set(found.map((row) => row.model.provider))];
		return providers.flatMap((provider) => found.filter((row) => row.model.provider === provider));
	}, [rows, query, phone]);
	const current = rows.find((row) => row.current);

	useLayoutEffect(() => {
		// The dialog still takes focus, so a tablet's hardware keys keep working.
		(focusFilter ? inputRef.current : phone ? null : dialogRef.current)?.focus();
	}, [focusFilter, phone]);

	// Keep the highlighted row in view when the arrows walk past the fold.
	useEffect(() => {
		void highlight;
		listRef.current?.querySelector('[data-selected="true"]')?.scrollIntoView({ block: "nearest" });
	}, [highlight]);

	function move(delta: number) {
		if (matches.length === 0) return;
		setHighlight((at) => (at + delta + matches.length) % matches.length);
	}

	function levelFor(row: EffortPairing): ThinkingLevel | undefined {
		return (phone ? drafts[row.key] : undefined) ?? row.level;
	}

	/*
	 * A desktop stop applies at once, so the menu reads the committed level back. The
	 * phone sheet stages a stop on the highlighted row until it is set.
	 */
	function setEffort(level: ThinkingLevel) {
		if (current === undefined) return;
		if (phone) setDrafts((held) => ({ ...held, [current.key]: level }));
		onPickEffort(current, level);
	}

	/** `←` and `→`, with the same wrap as `⌘.`. */
	function step(direction: 1 | -1) {
		const row = phone ? matches[highlight] : current;
		if (!row || row.reason !== undefined || row.levels.length === 0) return;
		const next = stepEffort(levelFor(row), row.levels, direction);
		if (next === undefined) return;
		if (phone) setDrafts((held) => ({ ...held, [row.key]: next }));
		else setEffort(next);
	}

	function pick(row: EffortPairing, level: ThinkingLevel | undefined) {
		if (row.reason !== undefined) return;
		onPick(row, level);
	}

	function handleKey(event: React.KeyboardEvent) {
		// A focused button answers its own Enter.
		if (event.key === "Enter" && event.target instanceof HTMLButtonElement) return;
		if (event.key === "ArrowDown") {
			event.preventDefault();
			move(1);
		} else if (event.key === "ArrowUp") {
			event.preventDefault();
			move(-1);
		} else if (event.key === "ArrowRight") {
			event.preventDefault();
			step(1);
		} else if (event.key === "ArrowLeft") {
			event.preventDefault();
			step(-1);
		} else if (event.key === "Enter") {
			event.preventDefault();
			const picked = matches[highlight];
			if (picked) pick(picked, levelFor(picked));
		} else if (event.key === "Escape" && phone) {
			event.preventDefault();
			onClose();
		}
	}

	function search(value: string) {
		setQuery(value);
		// A narrowing list must never leave the highlight past its end.
		setHighlight(0);
	}

	if (noModels) {
		const addProvider = (
			<div className="model-menu__none">
				<span>No models yet</span>
				<Button size="sm" onClick={onOpenProviders}>
					Add provider
				</Button>
			</div>
		);
		return phone ? (
			<Sheet open onClose={onClose} title="Model">
				{addProvider}
			</Sheet>
		) : (
			<Popover
				open
				anchorRef={anchorRef}
				onClose={onClose}
				placement={placement}
				className="model-menu"
			>
				{addProvider}
			</Popover>
		);
	}

	const noMatch = rows.length > 0 ? <p className="picker__empty">Nothing matches</p> : null;

	if (phone) {
		return (
			<Sheet
				open
				onClose={onClose}
				title="Model"
				tall
				className="model-sheet"
				onKeyDown={(event) => {
					if (event.key.startsWith("Arrow")) setKeyed(true);
					handleKey(event);
				}}
			>
				{current && current.levels.length > 0 ? (
					<>
						<div className="sheet-label">Effort</div>
						<div
							ref={stopsRef}
							className="model-sheet__seg"
							style={{ gridTemplateColumns: `repeat(${current.levels.length}, 1fr)` }}
						>
							{current.levels.map((stop) => (
								<button
									key={stop}
									type="button"
									role="radio"
									aria-checked={stop === levelFor(current)}
									onClick={() => {
										setEffort(stop);
									}}
								>
									{stop === "xhigh"
										? "XHigh"
										: stop.replace(/^./, (letter) => letter.toUpperCase())}
								</button>
							))}
						</div>
					</>
				) : null}
				<label className="model-sheet__search">
					<SearchGlyph />
					<input
						ref={inputRef}
						value={query}
						spellCheck={false}
						autoComplete="off"
						placeholder="Search models"
						onChange={(event) => search(event.target.value)}
					/>
				</label>
				<div className="model-sheet__list" ref={listRef}>
					{matches.length === 0 ? noMatch : null}
					{matches.map((row, index) => (
						<Fragment key={row.key}>
							{row.model.provider !== matches[index - 1]?.model.provider ? (
								<h5>{providerName(row.model.provider)}</h5>
							) : null}
							<button
								type="button"
								className="model-sheet__row"
								role="radio"
								aria-checked={row.current}
								data-selected={keyed && index === highlight}
								disabled={row.reason !== undefined}
								onClick={() => onPick(row, row.level)}
							>
								<span>
									<b>{row.name}</b>
									{row.reason !== undefined ? (
										<small>{row.reason}</small>
									) : row.contextWindow ? (
										<small>{formatCount(row.contextWindow)} context</small>
									) : null}
								</span>
								<CheckGlyph />
							</button>
						</Fragment>
					))}
				</div>
			</Sheet>
		);
	}

	return (
		<Popover
			open
			anchorRef={anchorRef}
			onClose={onClose}
			placement={placement}
			className="model-menu"
		>
			<div
				ref={dialogRef}
				tabIndex={-1}
				className="picker"
				role="dialog"
				aria-label="Model and effort"
				onKeyDown={handleKey}
			>
				<div className="picker__field">
					<SearchGlyph />
					<input
						ref={inputRef}
						value={query}
						spellCheck={false}
						autoComplete="off"
						placeholder="Search models"
						aria-label="Filter models"
						onChange={(event) => search(event.target.value)}
					/>
				</div>
				{matches.length === 0 ? (
					noMatch
				) : (
					<div className="picker__rows" ref={listRef} role="listbox">
						{matches.map((row, index) => (
							<button
								key={row.key}
								type="button"
								// Focus stays in the field; the arrows move the highlight.
								tabIndex={-1}
								role="option"
								aria-selected={row.current}
								className="picker__row"
								data-selected={index === highlight}
								disabled={row.reason !== undefined}
								onPointerMove={(event) => {
									if (event.pointerType === "mouse") setHighlight(index);
								}}
								onClick={() => pick(row, levelFor(row))}
							>
								<span className="picker__name">{row.name}</span>
								{row.reason !== undefined ? (
									<span className="picker__note">{row.reason}</span>
								) : null}
								{row.current ? <CheckGlyph className="picker__check" /> : null}
							</button>
						))}
					</div>
				)}
				{current && current.levels.length > 0 ? (
					<div className="model-menu__effort" role="radiogroup" aria-label="Effort">
						<span className="model-menu__effort-label">Effort</span>
						{current.levels.map((stop) => (
							<button
								key={stop}
								type="button"
								role="radio"
								aria-checked={stop === levelFor(current)}
								className="model-menu__stop"
								onClick={() => setEffort(stop)}
							>
								{stop}
							</button>
						))}
					</div>
				) : null}
			</div>
		</Popover>
	);
}
