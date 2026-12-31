import type { ReactNode, RefObject } from "react";
import { useEffect, useLayoutEffect, useRef } from "react";
import { folderPathsEqual } from "../../lib/composer.ts";
import { usePhone } from "../../lib/phone.ts";
import {
	AddInlineGlyph,
	BranchGlyph,
	CaretDownGlyph,
	DiscardGlyph,
	FolderGlyph,
	SearchGlyph,
} from "../icons.tsx";
import { PlaceMark } from "../PlaceMark.tsx";
import { Popover, type PopoverPlacement } from "../ui/Popover.tsx";
import { Sheet } from "../ui/Sheet.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import type { ComposerBranchOption, PanelRow } from "./types.ts";

/** What opens from one of the composer's controls: a menu on it, or a phone's sheet. */
export function PickerMenu({
	open,
	title,
	anchorRef,
	placement,
	onClose,
	children,
}: {
	open: boolean;
	title: string;
	anchorRef: RefObject<HTMLElement | null>;
	placement: PopoverPlacement;
	onClose: () => void;
	children: ReactNode;
}) {
	const phone = usePhone();
	return phone ? (
		<Sheet open={open} onClose={onClose} title={title} tall className="picker-sheet">
			{children}
		</Sheet>
	) : (
		<Popover
			open={open}
			anchorRef={anchorRef}
			placement={placement}
			onClose={onClose}
			className="picker-menu"
		>
			{children}
		</Popover>
	);
}

/** A finger opens it without the on-screen keyboard, which would cover half of the list. */
function useMenuFocus(byTouch: RefObject<boolean>): RefObject<HTMLInputElement | null> {
	const phone = usePhone();
	const ref = useRef<HTMLInputElement>(null);
	useLayoutEffect(() => {
		if (!phone && !byTouch.current) ref.current?.focus({ preventScroll: true });
	}, [phone, byTouch]);
	return ref;
}

export type PickerListProps = {
	rows: readonly PanelRow[];
	/** The row Enter takes, or -1. `keyed` when the arrows moved it there. */
	highlight: { index: number; keyed: boolean };
	onHighlight: (index: number) => void;
	onCommit: (row: PanelRow) => void;
};

function PickerRows({
	highlight: { index, keyed },
	children,
}: {
	highlight: PickerListProps["highlight"];
	children: ReactNode;
}) {
	const ref = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (keyed) ref.current?.children[index]?.scrollIntoView({ block: "nearest" });
	}, [index, keyed]);
	return (
		<div ref={ref} className="picker__rows" role="listbox">
			{children}
		</div>
	);
}

/** Enter and Space on a control inside the picker are the control's own. */
function keepKeys(event: React.KeyboardEvent): void {
	if (event.key === "Enter" || event.key === " ") event.stopPropagation();
}

export function FilePicker({
	rows,
	highlight,
	onHighlight,
	onCommit,
	loading,
	error,
}: PickerListProps & { loading: boolean; error: string }) {
	return (
		<div className="picker picker--files" data-picker="file">
			<PickerRows highlight={highlight}>
				{rows.map((row, index) =>
					row.kind === "file" ? (
						<button
							key={row.key}
							type="button"
							role="option"
							aria-selected={index === highlight.index}
							className="picker__row"
							data-selected={index === highlight.index}
							// The caret stays in the text the file is named in.
							onMouseDown={(event) => event.preventDefault()}
							onMouseEnter={() => onHighlight(index)}
							onClick={() => onCommit(row)}
						>
							<span className="picker__path">{row.path}</span>
						</button>
					) : null,
				)}
				{rows.length === 0 ? (
					<p className="picker__empty">
						{error || (loading ? "Searching files…" : "No files match")}
					</p>
				) : null}
			</PickerRows>
		</div>
	);
}

export type FolderPickerProps = PickerListProps & {
	byTouch: RefObject<boolean>;
	/** The path in the field, and the one the rows list. */
	path: string;
	listedPath: string;
	filtering: boolean;
	loading: boolean;
	error: string | null;
	onPathChange: (path: string) => void;
	onPathSubmit: (path: string) => void;
	/** Take a folder: a named one, or the one listed. */
	onChoose: (path?: string) => void;
};

export function FolderPicker({
	rows,
	highlight,
	onHighlight,
	onCommit,
	path,
	listedPath,
	filtering,
	loading,
	error,
	onPathChange,
	onPathSubmit,
	onChoose,
	byTouch,
}: FolderPickerProps) {
	const fieldRef = useMenuFocus(byTouch);
	return (
		<div className="picker" data-picker="folder">
			<div className="picker__field">
				<FolderGlyph />
				<input
					ref={fieldRef}
					data-path
					value={path}
					onChange={(event) => onPathChange(event.target.value)}
					onKeyDown={(event) => {
						if (event.key !== "Enter") return;
						event.stopPropagation();
						event.preventDefault();
						const row = rows[highlight.index];
						if (row?.kind === "folder" || row?.kind === "recent") onChoose(row.option.path);
						else onPathSubmit(path);
					}}
					aria-label="Folder path"
					spellCheck={false}
					autoComplete="off"
				/>
				<button
					type="button"
					className="picker__button"
					disabled={
						loading || error !== null || listedPath === "" || !folderPathsEqual(path, listedPath)
					}
					onClick={() => onChoose()}
					onKeyDown={keepKeys}
				>
					Choose
				</button>
			</div>
			<PickerRows highlight={highlight}>
				{rows.map((row, index) => {
					if (row.kind === "heading") {
						return (
							<p key={row.key} className="picker__heading">
								{row.label}
							</p>
						);
					}
					if (row.kind !== "folder" && row.kind !== "recent") return null;
					return (
						<button
							key={row.key}
							type="button"
							role="option"
							aria-selected={index === highlight.index}
							className="picker__row"
							data-selected={index === highlight.index}
							onMouseEnter={() => onHighlight(index)}
							onClick={() => onCommit(row)}
							onKeyDown={keepKeys}
						>
							{row.kind === "recent" ? <PlaceMark placeKey={row.option.path} /> : <FolderGlyph />}
							<span className="picker__name">{row.option.label ?? row.option.path}</span>
							{row.kind === "recent" ? (
								<span className="picker__path">{row.option.path}</span>
							) : null}
						</button>
					);
				})}
				{rows.length === 0 && !loading ? (
					<p className="picker__empty">
						{error ?? (filtering ? "No folders match" : "No folders found")}
					</p>
				) : null}
			</PickerRows>
		</div>
	);
}

export type CheckoutPickerProps = PickerListProps & {
	byTouch: RefObject<boolean>;
	query: string;
	onQueryChange: (query: string) => void;
	loading: boolean;
	error: string | null;
	/** The branch a new worktree gets, and the one it starts from. */
	worktree: {
		name: string;
		placeholder?: string;
		base: string;
		/** Other branches it can start from. */
		bases: readonly string[];
		/** What the button in its row says. */
		action: string;
		onNameChange: (name: string) => void;
		onBaseChange: (branch: string) => void;
	};
	onMoveMain: () => void;
	onManage?: () => void;
	onDelete?: (option: ComposerBranchOption) => void;
};

export function CheckoutPicker({
	rows,
	highlight,
	onHighlight,
	onCommit,
	query,
	onQueryChange,
	loading,
	error,
	worktree,
	onMoveMain,
	onManage,
	onDelete,
	byTouch,
}: CheckoutPickerProps) {
	const fieldRef = useMenuFocus(byTouch);
	const bases = [...new Set([worktree.base, ...worktree.bases])];
	return (
		<div className="picker" data-picker="branch">
			<div className="picker__field">
				<SearchGlyph />
				<input
					ref={fieldRef}
					value={query}
					onChange={(event) => onQueryChange(event.target.value)}
					placeholder="Filter checkouts"
					aria-label="Filter checkouts"
					spellCheck={false}
					autoComplete="off"
				/>
				{onManage ? (
					<button type="button" className="picker__button" onClick={onManage} onKeyDown={keepKeys}>
						Manage worktrees
					</button>
				) : null}
			</div>
			<PickerRows highlight={highlight}>
				{rows.map((row, index) => {
					const shared = {
						role: "option",
						tabIndex: -1,
						"aria-selected": index === highlight.index,
						className: "picker__row",
						"data-selected": index === highlight.index,
						"data-unavailable": !row.selectable,
						onMouseEnter: () => onHighlight(index),
						onClick: () => onCommit(row),
					} as const;
					if (row.kind === "worktree") {
						return (
							<div key={row.key} {...shared}>
								<AddInlineGlyph />
								<span className="picker__name">New worktree</span>
								<input
									className="picker__branch-name"
									value={worktree.name}
									placeholder={worktree.placeholder}
									onChange={(event) => worktree.onNameChange(event.target.value)}
									// A click meant for the caret would otherwise take the row.
									onClick={(event) => event.stopPropagation()}
									onKeyDown={(event) => {
										if (event.key !== "Enter") return;
										event.preventDefault();
										event.stopPropagation();
										onCommit(row);
									}}
									aria-label="New branch name"
									spellCheck={false}
									autoComplete="off"
								/>
								{bases.length > 1 ? (
									<span className="picker__base">
										<select
											value={worktree.base}
											onChange={(event) => worktree.onBaseChange(event.target.value)}
											onClick={(event) => event.stopPropagation()}
											onKeyDown={(event) => event.stopPropagation()}
											aria-label="Base branch"
										>
											{bases.map((name) => (
												<option key={name} value={name}>
													{name}
												</option>
											))}
										</select>
										<CaretDownGlyph />
									</span>
								) : worktree.base ? (
									<span className="picker__base">{worktree.base}</span>
								) : null}
								<button
									type="button"
									className="picker__button"
									disabled={!row.selectable}
									onClick={(event) => {
										event.stopPropagation();
										onCommit(row);
									}}
									onKeyDown={keepKeys}
								>
									{worktree.action}
								</button>
							</div>
						);
					}
					if (row.kind !== "branch") return null;
					const { option } = row;
					return (
						<div key={row.key} {...shared}>
							<BranchGlyph />
							<span className="picker__name">{option.name}</span>
							{option.worktree !== undefined ? (
								<span className="picker__path" title={option.worktree}>
									{option.worktree}
								</span>
							) : null}
							{option.reason ? (
								<span className="picker__note" title={option.reason}>
									{option.reason}
								</span>
							) : null}
							{option.canMoveMain ? (
								<button
									type="button"
									className="picker__button"
									disabled={loading}
									onClick={(event) => {
										event.stopPropagation();
										onMoveMain();
									}}
									onKeyDown={keepKeys}
								>
									Move to worktree
								</button>
							) : null}
							{option.canDelete && onDelete ? (
								<Tooltip content="Delete worktree" delay={200}>
									<button
										type="button"
										className="picker__delete"
										aria-label={`Delete worktree ${option.name}`}
										onClick={(event) => {
											event.stopPropagation();
											onDelete(option);
										}}
										onKeyDown={keepKeys}
									>
										<DiscardGlyph />
									</button>
								</Tooltip>
							) : null}
						</div>
					);
				})}
				{error || rows.length === 0 ? (
					<p className="picker__empty">
						{error ??
							(loading
								? "Loading checkouts…"
								: query
									? "No checkouts match"
									: "No checkouts found")}
					</p>
				) : null}
			</PickerRows>
		</div>
	);
}
