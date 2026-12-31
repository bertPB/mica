import type { ChatProject, SessionSummary } from "@mica/protocol";
import { useRef, useState } from "react";
import { usePhone } from "../lib/phone.ts";
import { projectPlace } from "../lib/places.ts";
import { byLastUse } from "../lib/projects.ts";
import { PlaceMark } from "./PlaceMark.tsx";
import { Popover } from "./ui/Popover.tsx";
import { Sheet, SheetRow } from "./ui/Sheet.tsx";

const mark = (project: ChatProject) => <PlaceMark placeKey={projectPlace(project).key} />;

/** The projects a new chat can start in, the last used first. */
export function ProjectTray({
	projects,
	sessions,
	selected,
	onSelect,
}: {
	projects: readonly ChatProject[];
	sessions: readonly SessionSummary[];
	selected: string | undefined;
	onSelect: (projectId: string | undefined) => void;
}) {
	const phone = usePhone();
	const [open, setOpen] = useState(false);
	const moreRef = useRef<HTMLButtonElement>(null);
	const ordered = byLastUse(projects, sessions);
	const shown = ordered.slice(0, phone ? 2 : 4);
	const chosen = ordered.find((project) => project.id === selected);
	if (chosen && !shown.includes(chosen)) shown[shown.length - 1] = chosen;
	const rest = ordered.filter((project) => !shown.includes(project));
	const close = (): void => setOpen(false);
	const choose = (project: ChatProject | undefined): void => {
		close();
		if (project !== chosen) onSelect(project?.id);
	};
	return (
		<>
			<button
				type="button"
				className="tray-chip"
				aria-pressed={chosen === undefined}
				onClick={() => choose(undefined)}
			>
				<span>No project</span>
			</button>
			{shown.map((project) => (
				<button
					key={project.id}
					type="button"
					className="tray-chip"
					aria-pressed={project === chosen}
					onClick={() => choose(project)}
				>
					{mark(project)}
					<span>{project.name}</span>
				</button>
			))}
			{rest.length > 0 ? (
				<button
					ref={moreRef}
					type="button"
					className="tray-chip"
					aria-pressed={false}
					aria-expanded={open}
					onClick={() => setOpen((current) => !current)}
				>
					<span>More</span>
				</button>
			) : null}
			{phone ? (
				<Sheet open={open} onClose={close} title="Projects">
					{rest.map((project) => (
						<SheetRow key={project.id} icon={mark(project)} onClick={() => choose(project)}>
							{project.name}
						</SheetRow>
					))}
				</Sheet>
			) : (
				<Popover open={open} anchorRef={moreRef} onClose={close} placement="bottom-start">
					<div role="menu" aria-label="Projects" className="popover__section">
						{rest.map((project) => (
							<button
								key={project.id}
								type="button"
								role="menuitem"
								className="popover__item"
								onClick={() => choose(project)}
							>
								{mark(project)}
								<span>{project.name}</span>
							</button>
						))}
					</div>
				</Popover>
			)}
		</>
	);
}
