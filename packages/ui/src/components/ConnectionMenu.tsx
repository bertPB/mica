import { useRef, useState } from "react";
import { CaretDownGlyph } from "./icons.tsx";
import { Popover } from "./ui/Popover.tsx";

/** The runtime this window talks to, and what can be done about that. */
export function ConnectionMenu({
	name,
	status,
	onManageConnections,
	onManageDevices,
}: {
	name: string;
	status: string;
	onManageConnections?: () => void;
	onManageDevices?: () => void;
}) {
	const [open, setOpen] = useState(false);
	const anchorRef = useRef<HTMLButtonElement>(null);
	const items = [
		{ label: "Switch connection", run: onManageConnections },
		{ label: "Devices", run: onManageDevices },
	].flatMap(({ label, run }) => (run ? [{ label, run }] : []));
	const content = (
		<>
			{status === "open" ? null : (
				<span
					className={`status-dot ${status === "connecting" ? "status-dot--ambient" : "status-dot--failed"}`}
				/>
			)}
			<span className="connection-menu__name">{name}</span>
		</>
	);
	if (items.length === 0) return <span className="connection-menu">{content}</span>;
	return (
		<>
			<button
				ref={anchorRef}
				type="button"
				className="connection-menu"
				aria-expanded={open}
				onClick={() => setOpen((current) => !current)}
			>
				{content}
				<CaretDownGlyph />
			</button>
			<Popover
				open={open}
				anchorRef={anchorRef}
				onClose={() => setOpen(false)}
				placement="bottom-end"
			>
				{items.map(({ label, run }) => (
					<button
						key={label}
						type="button"
						className="popover__item"
						onClick={() => {
							setOpen(false);
							run();
						}}
					>
						{label}
					</button>
				))}
			</Popover>
		</>
	);
}
