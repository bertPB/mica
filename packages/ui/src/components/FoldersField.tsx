import { folderKey, folderName, type ProjectFolder } from "@mica/protocol";
import { useRef, useState } from "react";
import { type FolderPlace, folderPath, folderPlaces } from "../lib/projects.ts";
import { projectLabel } from "../lib/sessions.ts";
import { useStore } from "../store.ts";
import { DismissGlyph, FolderGlyph, NewGlyph, PcGlyph } from "./icons.tsx";
import { Popover, PopoverSection } from "./ui/Popover.tsx";

const labelOf = (folder: ProjectFolder): string => projectLabel(folderPath(folder));

/** The project's folders. The first is where threads start when none is named. */
export function FoldersField({
	value,
	onChange,
}: {
	value: readonly ProjectFolder[];
	onChange: (folders: ProjectFolder[]) => void;
}) {
	const [open, setOpen] = useState(false);
	const anchorRef = useRef<HTMLButtonElement>(null);
	return (
		<div className="project-form__field">
			<span className="project-form__label">Folders</span>
			<div className="project-form__list">
				{value.map((folder, index) => (
					<div key={folderKey(folder)} className="project-form__item" title={folderName(folder)}>
						{typeof folder === "string" ? <FolderGlyph /> : <PcGlyph />}
						<span className="project-form__item-name">{labelOf(folder)}</span>
						{typeof folder === "string" ? null : (
							<span className="project-form__item-note">{folder.deviceName}</span>
						)}
						{index === 0 && value.length > 1 ? (
							<span className="project-form__item-note">default</span>
						) : null}
						{value.length > 1 ? (
							<button
								type="button"
								className="icon-btn icon-btn--row"
								aria-label={`Remove ${labelOf(folder)}`}
								onClick={() => onChange(value.filter((item) => item !== folder))}
							>
								<DismissGlyph />
							</button>
						) : null}
					</div>
				))}
				<button
					ref={anchorRef}
					type="button"
					className="project-form__item project-form__add"
					aria-expanded={open}
					onClick={() => setOpen(!open)}
				>
					<NewGlyph />
					Add folder
				</button>
			</div>
			<Popover
				open={open}
				anchorRef={anchorRef}
				onClose={() => setOpen(false)}
				placement="bottom-start"
				className="project-form__folders"
			>
				<FolderChoices
					added={value}
					onAdd={(folder) => onChange([...value, folder])}
					onClose={() => setOpen(false)}
				/>
			</Popover>
		</div>
	);
}

function FolderChoices({
	added,
	onAdd,
	onClose,
}: {
	added: readonly ProjectFolder[];
	onAdd: (folder: ProjectFolder) => void;
	onClose: () => void;
}) {
	const sessions = useStore((state) => state.sessions);
	const hosts = useStore((state) => state.pcHosts);
	const client = useStore((state) => state.client);
	const deviceId = useStore((state) => state.activeConnection?.device.id);
	const [path, setPath] = useState("");
	const typed = path.trim();
	const places = folderPlaces(sessions, hosts, added, typed);
	const canBrowse = ({ host }: FolderPlace): boolean =>
		!!client?.pcBridge && host?.deviceId === deviceId;
	const add = (folder: ProjectFolder): void => {
		onClose();
		onAdd(folder);
	};
	const browse = async ({ host }: FolderPlace): Promise<void> => {
		onClose();
		const cwd = await client?.pickPcFolder();
		if (cwd && host) onAdd({ kind: "pc", deviceId: host.deviceId, deviceName: host.name, cwd });
	};
	return (
		<>
			<form
				className="field"
				onSubmit={(event) => {
					event.preventDefault();
					event.stopPropagation();
					const first = typed && places.flatMap(({ folders }) => folders)[0];
					if (first) add(first);
				}}
			>
				<input
					value={path}
					placeholder={places.length > 1 ? "/path or C:\\path" : "/path/to/folder"}
					aria-label="Folder path"
					onChange={(event) => setPath(event.target.value)}
				/>
			</form>
			{places.map((place) =>
				place.folders.length > 0 || canBrowse(place) ? (
					<PopoverSection
						key={place.host?.deviceId ?? "server"}
						{...(places.length > 1 ? { label: place.host?.name ?? "Server" } : {})}
					>
						{place.folders.map((folder) => (
							<button
								key={folderKey(folder)}
								type="button"
								className="popover__item"
								title={folderPath(folder)}
								onClick={() => add(folder)}
							>
								{typeof folder === "string" && folder !== typed ? (
									<span>{labelOf(folder)}</span>
								) : (
									<span className="project-form__path">{folderPath(folder)}</span>
								)}
							</button>
						))}
						{canBrowse(place) ? (
							<button type="button" className="popover__item" onClick={() => void browse(place)}>
								<span>Browse…</span>
							</button>
						) : null}
					</PopoverSection>
				) : null,
			)}
		</>
	);
}
