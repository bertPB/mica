import type { DeviceIdentity, PairingCodeResult } from "@mica/protocol";
import { useCallback, useEffect, useState } from "react";
import { useStore } from "../store.ts";
import { CloseGlyph } from "./icons.tsx";
import { Button } from "./ui/button.tsx";
import { ConfirmDialog } from "./ui/ConfirmDialog.tsx";
import { LoadingLine } from "./ui/LoadingLine.tsx";
import { Modal } from "./ui/Modal.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

type Props = {
	onClose: () => void;
};

function formatPairingCode(code: string): string {
	const normalized = code.replaceAll("-", "").replaceAll(" ", "").toUpperCase();
	return normalized.length > 4 ? `${normalized.slice(0, 4)}-${normalized.slice(4)}` : normalized;
}

function formatDeviceDate(timestamp: number): string | null {
	const date = new Date(timestamp);
	if (Number.isNaN(date.getTime())) return null;
	return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function formatRemaining(expiresAt: number, now: number): string {
	const seconds = Math.ceil(Math.max(0, expiresAt - now) / 1_000);
	return `${Math.floor(seconds / 60)}:${(seconds % 60).toString().padStart(2, "0")}`;
}

function lastSeen(device: DeviceIdentity): string {
	const seen = device.lastSeenAt === undefined ? null : formatDeviceDate(device.lastSeenAt);
	return seen ? `Last seen ${seen}` : "Never connected";
}

export function DevicesPanel({ onClose }: Props) {
	const devices = useStore((state) => state.devices);
	const currentDeviceId = useStore((state) => state.currentDeviceId);
	const devicesLoading = useStore((state) => state.devicesLoading);
	const devicesError = useStore((state) => state.devicesError);
	const createPairingCode = useStore((state) => state.createPairingCode);
	const revokeDevice = useStore((state) => state.revokeDevice);
	const [pairing, setPairing] = useState<(PairingCodeResult & { deviceId?: string }) | null>(null);
	const [pairingBusy, setPairingBusy] = useState(false);
	const [revokingId, setRevokingId] = useState<string | null>(null);
	const [revokeTarget, setRevokeTarget] = useState<DeviceIdentity | null>(null);
	const [localError, setLocalError] = useState<string | null>(null);
	const [now, setNow] = useState(() => Date.now());

	useEffect(() => {
		if (!pairing) return;
		const timer = window.setInterval(() => setNow(Date.now()), 1_000);
		return () => window.clearInterval(timer);
	}, [pairing]);

	const mintPairingCode = useCallback(
		async (deviceId?: string) => {
			if (pairingBusy) return;
			setPairingBusy(true);
			setLocalError(null);
			try {
				const result = await createPairingCode(deviceId);
				setPairing({ ...result, deviceId });
				setNow(Date.now());
			} catch (error) {
				setLocalError(error instanceof Error ? error.message : String(error));
			} finally {
				setPairingBusy(false);
			}
		},
		[createPairingCode, pairingBusy],
	);

	const revoke = async (deviceId: string): Promise<void> => {
		const result = await revokeDevice(deviceId);
		if (!result.revoked) throw new Error("That device could not be revoked.");
	};

	const requestRevoke = async (device: DeviceIdentity): Promise<void> => {
		setLocalError(null);
		if (device.id === currentDeviceId) {
			setRevokeTarget(device);
			return;
		}
		if (revokingId) return;
		setRevokingId(device.id);
		try {
			await revoke(device.id);
		} catch (error) {
			setLocalError(error instanceof Error ? error.message : String(error));
		} finally {
			setRevokingId(null);
		}
	};

	const pairingExpired = pairing !== null && pairing.expiresAt <= now;
	const error = localError ?? devicesError;
	const newDevicePairing = pairing !== null && !pairing.deviceId;
	const codeWell = pairing ? (
		<div
			className="devices-panel__code-well"
			data-expired={pairingExpired || undefined}
			aria-live="polite"
		>
			<code className="devices-panel__code">{formatPairingCode(pairing.code)}</code>
			<span className="devices-panel__expiry">
				{pairingExpired ? "Expired" : formatRemaining(pairing.expiresAt, now)}
			</span>
		</div>
	) : null;

	return (
		<>
			<Modal
				width="form"
				onClose={onClose}
				className="dialog"
				role="dialog"
				aria-modal="true"
				aria-label="Manage devices"
				aria-busy={devicesLoading || pairingBusy || revokingId !== null}
			>
				<header className="dialog__head">
					<h2 className="dialog__title">Devices</h2>
					<Tooltip content="Close" delay={200}>
						<button type="button" className="icon-btn" aria-label="Close devices" onClick={onClose}>
							<CloseGlyph />
						</button>
					</Tooltip>
				</header>

				<div className="devices-panel__body">
					{error ? (
						<p className="devices-panel__error" role="alert">
							{error}
						</p>
					) : null}

					<section className="devices-panel__pairing" aria-labelledby="devices-pairing-heading">
						<div className="devices-panel__row">
							<h3 id="devices-pairing-heading" className="devices-panel__text devices-panel__name">
								Pair another device
							</h3>
							<Button
								type="button"
								variant={newDevicePairing && !pairingExpired ? "outline" : "commit"}
								size="sm"
								onClick={() => void mintPairingCode()}
								disabled={pairingBusy}
							>
								{pairingBusy ? "Creating…" : newDevicePairing ? "New code" : "Create pairing code"}
							</Button>
						</div>
						{newDevicePairing ? codeWell : null}
					</section>

					<section aria-labelledby="devices-list-heading">
						<h3 id="devices-list-heading" className="devices-panel__group">
							Paired devices
						</h3>
						{devicesLoading && devices.length === 0 ? (
							<LoadingLine />
						) : devices.length === 0 ? (
							<p className="devices-panel__state">No devices are paired.</p>
						) : (
							<ul className="devices-panel__list">
								{devices.map((device) => (
									<li key={device.id}>
										<div className="devices-panel__row">
											<div className="devices-panel__text">
												<span className="devices-panel__name">
													{device.name}
													{device.id === currentDeviceId ? (
														<span className="devices-panel__current">This device</span>
													) : null}
													{device.pcOnly ? (
														<span className="devices-panel__current">Own machine only</span>
													) : null}
												</span>
												<span className="devices-panel__sub">{lastSeen(device)}</span>
											</div>
											{device.id === currentDeviceId ? null : (
												<Button
													type="button"
													variant="outline"
													size="sm"
													onClick={() => void mintPairingCode(device.id)}
													disabled={pairingBusy}
												>
													Pair again
												</Button>
											)}
											<Button
												type="button"
												variant="destroy"
												size="sm"
												onClick={() => void requestRevoke(device)}
												disabled={revokingId !== null}
											>
												{revokingId === device.id ? "Revoking…" : "Revoke"}
											</Button>
										</div>
										{pairing?.deviceId === device.id ? codeWell : null}
									</li>
								))}
							</ul>
						)}
					</section>
				</div>
			</Modal>

			{revokeTarget ? (
				<ConfirmDialog
					title="Revoke this device?"
					label={revokeTarget.name}
					detail="This is the browser you are using now. It disconnects at once and has to be paired again."
					action="Revoke device"
					busyAction="Revoking…"
					onConfirm={() => revoke(revokeTarget.id)}
					onClose={() => setRevokeTarget(null)}
				/>
			) : null}
		</>
	);
}
