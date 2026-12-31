import type { PcHost } from "@mica/protocol";
import { Fragment, type ReactNode, useRef } from "react";
import { usePhone } from "../lib/phone.ts";
import {
	ApprovalsGlyph,
	BranchGlyph,
	CompactGlyph,
	DeleteGlyph,
	EditGlyph,
	GaugeGlyph,
	MoreGlyph,
	MoreVerticalGlyph,
	PcGlyph,
	ProjectGlyph,
	ServicesGlyph,
	StatsGlyph,
} from "./icons.tsx";
import { Popover } from "./ui/Popover.tsx";
import { Sheet, SheetRow, SheetSeparator } from "./ui/Sheet.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

type Item = {
	label: string;
	icon: ReactNode;
	run: () => void;
	disabled?: boolean;
	destructive?: boolean;
	/** Makes the item a switch, which leaves the menu open. */
	checked?: boolean;
};

export function HeaderMoreMenu({
	open,
	onOpenChange: setOpen,
	title,
	streaming,
	compacting,
	gated,
	onCompact,
	onCompactWithInstructions,
	onBranch,
	continueOn,
	onContinueOn,
	onLeaveProject,
	onServices,
	onUsage,
	onStats,
	onToggleGate,
	onRename,
	deletes = "session",
	onDelete,
}: {
	/* Held by the shell, because on a phone the header's title opens this too. */
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: string;
	streaming: boolean;
	compacting: boolean;
	gated: boolean;
	onCompact: () => void;
	onCompactWithInstructions: () => void;
	onBranch: () => void;
	/** PCs this conversation can be copied to, each as its own menu item. */
	continueOn: readonly PcHost[];
	onContinueOn: (host: PcHost) => void;
	onLeaveProject?: () => void;
	onServices?: () => void;
	onUsage?: () => void;
	onStats?: () => void;
	onToggleGate: (enabled: boolean) => void;
	onRename: () => void;
	/** What the last item removes: a coordinator goes with its whole project. */
	deletes?: "session" | "project";
	onDelete: () => void;
}) {
	const anchorRef = useRef<HTMLButtonElement>(null);
	const phone = usePhone();
	const groups: Item[][] = [
		[
			{ label: "Rename", icon: <EditGlyph />, run: onRename },
			{ label: "Branch session", icon: <BranchGlyph />, run: onBranch, disabled: streaming },
			...continueOn.map((host) => ({
				label: `Continue on ${host.name}`,
				icon: <PcGlyph />,
				run: () => onContinueOn(host),
				disabled: streaming,
			})),
			...(onLeaveProject
				? [
						{
							label: "Remove from project",
							icon: <ProjectGlyph />,
							run: onLeaveProject,
							disabled: streaming,
						},
					]
				: []),
			...(onServices ? [{ label: "Services", icon: <ServicesGlyph />, run: onServices }] : []),
			...(onUsage ? [{ label: "Usage", icon: <StatsGlyph />, run: onUsage }] : []),
			/* A wide header has a button of its own for these. */
			...(phone && onStats ? [{ label: "Session stats", icon: <GaugeGlyph />, run: onStats }] : []),
			{
				label: "Approve each tool call",
				icon: <ApprovalsGlyph />,
				run: () => onToggleGate(!gated),
				checked: gated,
			},
		],
		[
			{
				label: "Compact now",
				icon: <CompactGlyph />,
				run: onCompact,
				disabled: streaming || compacting,
			},
			{
				label: "Compact with instructions…",
				icon: <CompactGlyph />,
				run: onCompactWithInstructions,
				disabled: streaming || compacting,
			},
		],
		[{ label: `Delete ${deletes}`, icon: <DeleteGlyph />, run: onDelete, destructive: true }],
	];
	const choose = (item: Item) => () => {
		if (item.checked === undefined) setOpen(false);
		item.run();
	};
	return (
		<div className="chat-shell__header-menu">
			<Tooltip content="More" delay={200}>
				<button
					ref={anchorRef}
					type="button"
					className="chat-shell__more-button"
					aria-label="More session controls"
					aria-expanded={open}
					onClick={() => setOpen(!open)}
				>
					{phone ? <MoreVerticalGlyph /> : <MoreGlyph />}
				</button>
			</Tooltip>
			{phone ? (
				<Sheet open={open} onClose={() => setOpen(false)} title={title}>
					{groups.map((items, index) => (
						<Fragment key={items[0]?.label}>
							{index > 0 ? <SheetSeparator /> : null}
							{items.map((item) => (
								<SheetRow
									key={item.label}
									icon={item.icon}
									disabled={item.disabled}
									destructive={item.destructive}
									checked={item.checked}
									onClick={choose(item)}
								>
									{item.label}
								</SheetRow>
							))}
						</Fragment>
					))}
				</Sheet>
			) : (
				<Popover open={open} anchorRef={anchorRef} onClose={() => setOpen(false)}>
					<div role="menu">
						{groups.map((items, index) => (
							<Fragment key={items[0]?.label}>
								{index > 0 ? <Popover.Divider /> : null}
								{items.map((item) => (
									<button
										key={item.label}
										type="button"
										role={item.checked === undefined ? "menuitem" : "menuitemcheckbox"}
										aria-checked={item.checked}
										className={
											item.destructive
												? "popover__item popover__item--destructive"
												: "popover__item"
										}
										disabled={item.disabled}
										onClick={choose(item)}
									>
										{item.icon}
										{item.label}
										{item.checked ? <small>On</small> : null}
									</button>
								))}
							</Fragment>
						))}
					</div>
				</Popover>
			)}
		</div>
	);
}
