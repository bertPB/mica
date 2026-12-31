/*
 * Where a new code session runs its shell and file tools: the server, or a paired PC
 * that allows agent sessions, plus a chosen PC that has since gone offline.
 */

import type { PcHost } from "@mica/protocol";
import { useRef, useState } from "react";
import { usePhone } from "../lib/phone.ts";
import { CheckGlyph, PcGlyph, ServerGlyph } from "./icons.tsx";
import { Popover } from "./ui/Popover.tsx";
import { Sheet, SheetRow } from "./ui/Sheet.tsx";

export function RunOnPicker({
	hosts,
	selected,
	onSelect,
}: {
	hosts: readonly PcHost[];
	/** The chosen PC's device id, or null for the server. */
	selected: string | null;
	onSelect: (deviceId: string | null) => void;
}) {
	const phone = usePhone();
	const [open, setOpen] = useState(false);
	const anchorRef = useRef<HTMLButtonElement>(null);
	const host = hosts.find((candidate) => candidate.deviceId === selected);
	const choose = (deviceId: string | null): void => {
		setOpen(false);
		onSelect(deviceId);
	};
	const options = [
		{ id: null, name: "Server", glyph: <ServerGlyph /> },
		...hosts.map((candidate) => ({
			id: candidate.deviceId,
			name: candidate.name,
			account: candidate.account,
			glyph: <PcGlyph />,
		})),
	];

	return (
		<>
			<button
				ref={anchorRef}
				type="button"
				className="tray-chip"
				data-open={open}
				aria-expanded={open}
				aria-label="Run on"
				title={host ? `Runs as ${host.account}` : undefined}
				onClick={() => setOpen((current) => !current)}
			>
				{host ? <PcGlyph /> : <ServerGlyph />}
				<span>{host ? host.name : "Server"}</span>
			</button>
			{phone ? (
				<Sheet open={open} onClose={() => setOpen(false)} title="Run on">
					{options.map((option) => (
						<SheetRow
							key={option.id ?? "server"}
							icon={option.glyph}
							onClick={() => choose(option.id)}
							trailing={
								option.id === selected ? <CheckGlyph className="sheet-row__end" /> : undefined
							}
						>
							{option.name}
						</SheetRow>
					))}
				</Sheet>
			) : (
				<Popover
					open={open}
					anchorRef={anchorRef}
					onClose={() => setOpen(false)}
					placement="bottom-start"
				>
					<div role="menu" aria-label="Run on" className="popover__section">
						{options.map((option) => (
							<button
								key={option.id ?? "server"}
								type="button"
								role="menuitemradio"
								aria-checked={option.id === selected}
								className="popover__item"
								title={"account" in option ? `Runs as ${option.account}` : undefined}
								onClick={() => choose(option.id)}
							>
								{option.glyph}
								<span>{option.name}</span>
								{option.id === selected ? <CheckGlyph className="popover__check" /> : null}
							</button>
						))}
					</div>
				</Popover>
			)}
		</>
	);
}
