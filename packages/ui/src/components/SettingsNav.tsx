import { AnimatePresence } from "motion/react";
import * as m from "motion/react-m";
import { useRef } from "react";
import { createPortal } from "react-dom";
import { motionTransition } from "../lib/motion.ts";
import { useSlidingPlate } from "../lib/plate.ts";
import { BackGlyph, FolderGlyph, SearchGlyph } from "./icons.tsx";
import { SETTINGS_GROUPS, settingsLeave, useSettingsFrame } from "./settings-frame.ts";
import { SegmentedControl } from "./ui/SegmentedControl.tsx";

/** Global or this repository, where the section shown can be set for either. */
export function SettingsScope() {
	const frame = useSettingsFrame();
	if (frame.chat || !frame.scopeApplies) return null;
	return (
		<SegmentedControl
			className="settings-scope"
			options={[
				{ value: "global", label: "Global" },
				{
					value: "project",
					label: (
						<>
							<FolderGlyph size={14} />
							<span>{frame.project ?? "Repository"}</span>
						</>
					),
				},
			]}
			value={frame.scope}
			onChange={frame.changeScope}
		/>
	);
}

/** The settings nav, drawn over the sidebar column while Settings is open. */
export function SettingsNav({ host }: { host: HTMLElement }) {
	const frame = useSettingsFrame();
	const searching = frame.query.trim().length > 0;
	const groups = useRef<HTMLDivElement>(null);
	useSlidingPlate(groups, ".settings-nav__row[aria-current=true]");
	return createPortal(
		<m.nav
			className="settings-nav"
			initial={{ x: 56, opacity: 0 }}
			animate={{ x: 0, opacity: 1 }}
			exit={{ x: 56, opacity: 0, transition: settingsLeave() }}
			transition={motionTransition("pane")}
		>
			<button className="settings-nav__row" type="button" onClick={frame.requestClose}>
				<BackGlyph size={16} />
				Back
			</button>
			<label className="settings-nav__row settings-nav__search">
				<SearchGlyph />
				<input
					ref={frame.searchRef}
					value={frame.query}
					placeholder="Search settings"
					onChange={(event) => frame.search(event.target.value)}
				/>
			</label>
			<div ref={groups} className="settings-nav__groups">
				{SETTINGS_GROUPS.map((group) => {
					const sections = frame.entries.filter((entry) => entry.group === group);
					const open = searching ? sections.length > 0 : group === frame.group;
					return (
						<div key={group}>
							<button
								type="button"
								className="settings-nav__row"
								aria-current={!searching && group === frame.group}
								onClick={() => frame.openGroup(group)}
							>
								{group}
							</button>
							<AnimatePresence initial={false}>
								{open ? (
									<m.div
										className="settings-nav__sections"
										initial={{ height: 0, opacity: 0 }}
										animate={{ height: "auto", opacity: 1 }}
										exit={{ height: 0, opacity: 0 }}
										transition={motionTransition("move")}
									>
										{sections.map((entry) => (
											<button
												key={entry.title}
												type="button"
												className="settings-nav__section"
												aria-current={entry.title === frame.active}
												onClick={() => frame.openSection(entry.title)}
											>
												{entry.title}
											</button>
										))}
									</m.div>
								) : null}
							</AnimatePresence>
						</div>
					);
				})}
			</div>
		</m.nav>,
		host,
	);
}
