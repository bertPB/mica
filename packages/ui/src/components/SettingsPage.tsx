import * as m from "motion/react-m";
import { createPortal } from "react-dom";
import { motionTransition } from "../lib/motion.ts";
import { CloseGlyph, SearchGlyph } from "./icons.tsx";
import { SettingsScope } from "./SettingsNav.tsx";
import { SettingsSectionHead } from "./SettingsRows.tsx";
import { SETTINGS_GROUPS, settingsLeave, useSettingsFrame } from "./settings-frame.ts";
import { LoadingLine } from "./ui/LoadingLine.tsx";
import { PaneEmpty } from "./ui/PaneEmpty.tsx";
import { PaneHeader } from "./ui/PaneHeader.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

/** One card per section, in the page and in the phone sheet alike. */
function SettingsCards() {
	const frame = useSettingsFrame();
	const searching = frame.query.trim().length > 0;
	return (
		<div className="settings-page__inner">
			{frame.error ? <p className="settings-page__error">{frame.error}</p> : null}
			{searching && frame.entries.length === 0 ? <PaneEmpty title="Nothing matches." /> : null}
			{!searching && frame.entries.length === 0 && !frame.error ? <LoadingLine /> : null}
			{frame.entries.map((entry, index) => (
				<section
					key={`${entry.group}:${entry.title}`}
					data-settings-index={index}
					className="settings-section"
				>
					{entry.ownHead ? null : (
						<SettingsSectionHead title={entry.title} description={entry.description} />
					)}
					{entry.content}
				</section>
			))}
		</div>
	);
}

function SettingsScroll() {
	const frame = useSettingsFrame();
	return (
		<div
			className="settings-page__scroll"
			ref={frame.pageRef}
			onScroll={(event) => frame.spy(event.currentTarget)}
		>
			<SettingsCards />
		</div>
	);
}

/** The settings page, drawn in the card while Settings is open. */
export function SettingsPage({ host, width }: { host: HTMLElement; width: number }) {
	const frame = useSettingsFrame();
	return createPortal(
		<m.div
			className="settings-page"
			style={{ width }}
			initial={{ x: 28, opacity: 0 }}
			animate={{ x: 0, opacity: 1 }}
			exit={{ x: 28, opacity: 0, transition: settingsLeave() }}
			transition={motionTransition("pane")}
		>
			<PaneHeader
				title="Settings"
				actions={
					<>
						<SettingsScope />
						<Tooltip content="Close settings" delay={200}>
							<button
								className="icon-btn"
								type="button"
								aria-label="Close settings"
								onClick={frame.requestClose}
							>
								<CloseGlyph />
							</button>
						</Tooltip>
					</>
				}
			/>
			<SettingsScroll />
		</m.div>,
		host,
	);
}

/**
 * Settings in a window that was narrow when it opened: a pane that fills the window, with
 * the nav's search, groups and scope above the cards.
 */
export function SettingsSheet() {
	const frame = useSettingsFrame();
	const searching = frame.query.trim().length > 0;
	return createPortal(
		<m.div
			className="settings-sheet"
			role="dialog"
			aria-label="Settings"
			initial={{ x: "100%" }}
			animate={{ x: 0, transition: motionTransition("pane") }}
			exit={{ x: "100%", transition: motionTransition("pane") }}
		>
			<PaneHeader title="Settings" onClose={frame.requestClose} closeLabel="Close settings" />
			<div className="settings-sheet__tools">
				<label className="field">
					<SearchGlyph />
					<input
						ref={frame.searchRef}
						value={frame.query}
						placeholder="Search settings"
						onChange={(event) => frame.search(event.target.value)}
					/>
				</label>
				<div className="settings-sheet__groups">
					{SETTINGS_GROUPS.map((group) => (
						<button
							key={group}
							type="button"
							className="settings-sheet__group"
							aria-current={!searching && group === frame.group}
							onClick={(event) => {
								event.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
								frame.openGroup(group);
							}}
						>
							{group}
						</button>
					))}
				</div>
				<SettingsScope />
			</div>
			<SettingsScroll />
		</m.div>,
		document.body,
	);
}
