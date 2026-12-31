import type { CheckoutWorktree } from "@mica/protocol";
import { type ReactNode, useRef, useState } from "react";
import { MoreGlyph } from "../icons.tsx";
import { Popover } from "../ui/Popover.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { WorktreeManagerDialog } from "../WorktreeManagerDialog.tsx";

type MenuItem = {
	label: string;
	run: () => void;
	destructive?: boolean;
	disabled?: boolean;
};

/** The ⋯ at the end of a header or a row. */
function ActionsMenu({
	label,
	items,
	children,
}: {
	label: string;
	items: readonly MenuItem[];
	children?: ReactNode;
}) {
	const [open, setOpen] = useState(false);
	const anchorRef = useRef<HTMLButtonElement>(null);
	return (
		<>
			<Tooltip content={label} delay={200}>
				<button
					ref={anchorRef}
					type="button"
					className="icon-btn icon-btn--row chat-sidebar__row-menu"
					aria-label={label}
					aria-expanded={open}
					onClick={(event) => {
						event.stopPropagation();
						setOpen((current) => !current);
					}}
				>
					<MoreGlyph />
				</button>
			</Tooltip>
			<Popover
				open={open}
				anchorRef={anchorRef}
				onClose={() => setOpen(false)}
				placement="bottom-end"
			>
				{items.map((item) => (
					<button
						key={item.label}
						type="button"
						className={
							item.destructive ? "popover__item popover__item--destructive" : "popover__item"
						}
						disabled={item.disabled}
						onClick={() => {
							setOpen(false);
							item.run();
						}}
					>
						{item.label}
					</button>
				))}
			</Popover>
			{children}
		</>
	);
}

export function ProjectMenu({
	onRename,
	onDelete,
}: {
	onRename: () => void;
	onDelete: () => void;
}) {
	return (
		<ActionsMenu
			label="Project actions"
			items={[
				{ label: "Rename", run: onRename },
				{ label: "Delete project", run: onDelete, destructive: true },
			]}
		/>
	);
}

export function FolderMenu({ onRename, onDelete }: { onRename: () => void; onDelete: () => void }) {
	return (
		<ActionsMenu
			label="Folder actions"
			items={[
				{ label: "Rename", run: onRename },
				{ label: "Delete folder", run: onDelete, destructive: true },
			]}
		/>
	);
}

const copyPath = (path: string) => void navigator.clipboard?.writeText(path);

export function RepositoryMenu({
	path,
	onNewSessionHere,
	onChanged,
}: {
	path: string;
	onNewSessionHere: (cwd: string) => void;
	onChanged: () => Promise<unknown>;
}) {
	const [managing, setManaging] = useState(false);
	return (
		<ActionsMenu
			label="Repository actions"
			items={[
				{ label: "New session here", run: () => onNewSessionHere(path) },
				{ label: "Copy path", run: () => copyPath(path) },
				{ label: "Manage worktrees", run: () => setManaging(true) },
			]}
		>
			{managing ? (
				<WorktreeManagerDialog
					cwd={path}
					onChanged={onChanged}
					onClose={() => setManaging(false)}
				/>
			) : null}
		</ActionsMenu>
	);
}

export function WorktreeMenu({
	worktree,
	onNewSessionHere,
	onDelete,
}: {
	worktree: CheckoutWorktree;
	onNewSessionHere: (cwd: string) => void;
	onDelete: (worktree: CheckoutWorktree) => void;
}) {
	return (
		<ActionsMenu
			label={`Actions for ${worktree.branch || worktree.name || "worktree"}`}
			items={[
				{ label: "New session here", run: () => onNewSessionHere(worktree.path) },
				{ label: "Copy path", run: () => copyPath(worktree.path) },
				{
					label: "Delete worktree",
					run: () => onDelete(worktree),
					destructive: true,
					disabled: worktree.isPrimary,
				},
			]}
		/>
	);
}
