import { BrandMark } from "./BrandMark.tsx";
import { ConnectionMenu } from "./ConnectionMenu.tsx";
import { Button } from "./ui/button.tsx";

export type DesktopPlatform = "windows" | "macos";

declare global {
	interface Window {
		__micaDesktop?: {
			platform: DesktopPlatform;
		};
	}
}

export function desktopPlatform(): DesktopPlatform | null {
	if (typeof window === "undefined") return null;
	const platform = window.__micaDesktop?.platform;
	return platform === "windows" || platform === "macos" ? platform : null;
}

export function isDesktopShell(): boolean {
	return desktopPlatform() !== null;
}

type Props = {
	status?: string;
	connectionName?: string;
	onManageConnections?: () => void;
	onManageDevices?: () => void;
	/** The sessions and projects agents may work on this PC for now, while it holds any grant. */
	pcWork?: { names: readonly string[]; onStop: () => void };
};

export function DesktopHeader({
	status = "closed",
	connectionName = "No connection",
	onManageConnections,
	onManageDevices,
	pcWork,
}: Props) {
	const platform = desktopPlatform();
	if (platform === null) return null;

	return (
		<header className="desktop-header" data-platform={platform} data-tauri-drag-region>
			<div className="desktop-header__brand" data-tauri-drag-region>
				<BrandMark />
				<span className="desktop-header__brand-name">mica</span>
			</div>
			<ConnectionMenu
				name={connectionName}
				status={status}
				onManageConnections={onManageConnections}
				onManageDevices={onManageDevices}
			/>
			{pcWork ? (
				<div className="desktop-header__pc-work" data-tauri-drag-region>
					<span className="status-dot status-dot--ambient" aria-hidden="true" />
					<span className="desktop-header__pc-work-label">Agent working on this PC</span>
					{pcWork.names.length > 0 ? (
						<span className="desktop-header__pc-work-sessions">{pcWork.names.join(", ")}</span>
					) : null}
					<Button variant="outline" size="xs" onClick={pcWork.onStop}>
						Stop
					</Button>
				</div>
			) : null}
			<div className="desktop-header__drag-space" data-tauri-drag-region />
		</header>
	);
}
