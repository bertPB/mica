/*
 * The desktop rail: one cell per side pane on the window's right edge. On a phone
 * the same panes are tiles in a Tools sheet, so the transcript keeps its full width.
 * One pane at a time; the pane header owns the explicit back action.
 */

import { clsx } from "clsx";
import { type ReactNode, useRef, useState } from "react";
import { usePhone } from "../lib/phone.ts";
import { useSlidingPlate } from "../lib/plate.ts";
import {
	ArtifactGlyph,
	BrowserGlyph,
	CaretRightGlyph,
	ChangesGlyph,
	FolderGlyph,
	GitHubGlyph,
	MemoryGlyph,
	MoreGlyph,
	PlanGlyph,
	ProjectGlyph,
	ServicesGlyph,
	TerminalGlyph,
} from "./icons.tsx";
import { Popover } from "./ui/Popover.tsx";
import { Sheet, SheetRow } from "./ui/Sheet.tsx";

export type RailPane =
	| "project"
	| "plan"
	| "files"
	| "git"
	| "github"
	| "terminal"
	| "services"
	| "browser"
	| "memory"
	| "artifacts";

/** What a pane holds right now, or why it cannot open. */
export type RailNote = { text: string; failure?: boolean };

type RailPaneState = {
	available: boolean;
	/** On the rail whatever it holds. The others join it once they hold something. */
	pinned?: boolean;
	holds?: boolean;
	note?: RailNote;
	badge?: { count: number; tone?: "waiting" | "failure" };
};

/** The panes this session has. One that is missing is not offered at all. */
export type RailPanes = Partial<Record<RailPane, RailPaneState>>;

const PANES: Record<RailPane, { label: string; glyph: ReactNode }> = {
	project: { label: "Project", glyph: <ProjectGlyph /> },
	git: { label: "Changes", glyph: <ChangesGlyph /> },
	files: { label: "Files", glyph: <FolderGlyph /> },
	terminal: { label: "Terminal", glyph: <TerminalGlyph /> },
	plan: { label: "Plan", glyph: <PlanGlyph /> },
	github: { label: "GitHub", glyph: <GitHubGlyph /> },
	services: { label: "Services", glyph: <ServicesGlyph /> },
	browser: { label: "Browser", glyph: <BrowserGlyph /> },
	artifacts: { label: "Artifacts", glyph: <ArtifactGlyph /> },
	memory: { label: "Memory", glyph: <MemoryGlyph /> },
};

const RAIL_ORDER: readonly RailPane[] = [
	"project",
	"git",
	"files",
	"terminal",
	"plan",
	"github",
	"services",
	"browser",
	"artifacts",
	"memory",
];

/* A thumb reaches the panes it opens most often first, so the phone reorders them. */
const TILE_ORDER: readonly RailPane[] = [
	"files",
	"git",
	"github",
	"terminal",
	"services",
	"artifacts",
	"browser",
	"plan",
];

/** Which panes stand on the rail, and which wait behind More. */
export function splitRail(
	panes: RailPanes,
	active: RailPane | null,
): { shown: RailPane[]; more: RailPane[] } {
	const shown: RailPane[] = [];
	const more: RailPane[] = [];
	for (const kind of RAIL_ORDER) {
		const pane = panes[kind];
		if (!pane) continue;
		(pane.available && (pane.pinned || pane.holds || kind === active) ? shown : more).push(kind);
	}
	return { shown, more };
}

export function PanelRail({
	panes,
	active,
	onToggle,
	hasMore = true,
	mobileOpen = false,
	onMobileClose,
}: {
	panes: RailPanes;
	/** The lit cell, or `null` with no pane open. */
	active: RailPane | null;
	/** Open this pane, or close it when it is the one already open. */
	onToggle: (kind: RailPane) => void;
	/** Chat has so few panes that the ones it leaves out are not worth a menu. */
	hasMore?: boolean;
	/** Show the phone's Tools sheet. Desktop keeps the rail visible at all times. */
	mobileOpen?: boolean;
	onMobileClose?: () => void;
}) {
	const phone = usePhone();
	const [moreOpen, setMoreOpen] = useState(false);
	const moreRef = useRef<HTMLButtonElement>(null);
	const railRef = useRef<HTMLElement>(null);
	useSlidingPlate(railRef, "[aria-pressed=true]");
	if (phone) {
		return (
			<Sheet
				open={mobileOpen}
				onClose={() => onMobileClose?.()}
				title="Tools"
				className="tools-sheet"
			>
				<div className="tools-sheet__tiles">
					{TILE_ORDER.map((kind) => {
						const pane = panes[kind];
						if (!pane) return null;
						const { note } = pane;
						return (
							<button
								key={kind}
								type="button"
								className={clsx(
									"tools-sheet__tile",
									active === kind && "tools-sheet__tile--active",
								)}
								aria-pressed={active === kind}
								disabled={!pane.available}
								onClick={() => onToggle(kind)}
							>
								{PANES[kind].glyph}
								<span>
									<b>{PANES[kind].label}</b>
									{note ? (
										<small className={clsx(note.failure && "tools-sheet__note--failure")}>
											{note.text}
										</small>
									) : null}
								</span>
							</button>
						);
					})}
				</div>
				{panes.memory ? (
					<div className="tools-sheet__archive">
						<SheetRow
							icon={PANES.memory.glyph}
							disabled={!panes.memory.available}
							onClick={() => onToggle("memory")}
							trailing={<CaretRightGlyph className="sheet-row__end" />}
						>
							{PANES.memory.label}
						</SheetRow>
					</div>
				) : null}
			</Sheet>
		);
	}
	const { shown, more } = splitRail(panes, active);
	return (
		<nav ref={railRef} id="session-pane-picker" className="panel-rail" aria-label="Session panes">
			{shown.map((kind) => {
				const badge = panes[kind]?.badge;
				return (
					<button
						key={kind}
						type="button"
						className="panel-rail__cell"
						aria-pressed={active === kind}
						onClick={() => onToggle(kind)}
					>
						{PANES[kind].glyph}
						<span>{PANES[kind].label}</span>
						{badge && badge.count > 0 ? (
							<span className="panel-rail__count" data-tone={badge.tone}>
								{badge.count}
							</span>
						) : null}
					</button>
				);
			})}
			{hasMore && more.length > 0 ? (
				<>
					<button
						ref={moreRef}
						type="button"
						className="panel-rail__cell"
						aria-expanded={moreOpen}
						onClick={() => setMoreOpen((open) => !open)}
					>
						<MoreGlyph />
						<span>More</span>
					</button>
					<Popover
						open={moreOpen}
						anchorRef={moreRef}
						onClose={() => setMoreOpen(false)}
						placement="bottom-end"
						className="panel-rail__more"
					>
						{more.map((kind) => {
							const pane = panes[kind];
							return (
								<button
									key={kind}
									type="button"
									className="popover__item"
									disabled={!pane?.available}
									onClick={() => {
										setMoreOpen(false);
										onToggle(kind);
									}}
								>
									{PANES[kind].glyph}
									<span>{PANES[kind].label}</span>
									{pane?.available || !pane?.note ? null : <small>{pane.note.text}</small>}
								</button>
							);
						})}
					</Popover>
				</>
			) : null}
		</nav>
	);
}
