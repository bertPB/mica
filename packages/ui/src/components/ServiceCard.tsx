/*
 * The transcript row for a service or job the agent started.
 *
 * One line: what happened (`Started web`, `Reused api`) and where the work stands now. The
 * Services pane is where it is controlled; clicking the row opens it on this service.
 */

import { type ServiceInfo, ServiceInfoSchema } from "@mica/protocol";
import type { ReactNode } from "react";
import { statusLabel, statusTone } from "../lib/services.ts";
import { useServicesStore } from "../lib/services-store.ts";
import { CaretRightGlyph, ServicesGlyph, TerminalGlyph } from "./icons.tsx";
import { MachinePlace } from "./MachinePlace.tsx";

/** `start_service` and `start_job` return the process they made as their structured details. */
export function asServiceInfo(details: unknown): ServiceInfo | null {
	const parsed = ServiceInfoSchema.safeParse(details);
	return parsed.success ? parsed.data : null;
}

export function ServiceCard({
	service: snapshot,
	reused,
	callId,
	lead,
}: {
	service: ServiceInfo;
	reused: boolean;
	callId?: string;
	lead?: ReactNode;
}) {
	const live = useServicesStore((state) => state.services[snapshot.id]);
	const loaded = useServicesStore((state) => state.loaded);
	/*
	 * The server's copy wins. With the list loaded and this id absent, the server has
	 * forgotten the process, so the snapshot's `running` is history.
	 */
	const service: ServiceInfo =
		live ??
		(loaded && (snapshot.status === "running" || snapshot.status === "starting")
			? { ...snapshot, status: "stopped", ports: [] }
			: snapshot);
	const tone = statusTone(service);
	const Glyph = service.kind === "job" ? TerminalGlyph : ServicesGlyph;

	return (
		<div
			{...(callId !== undefined ? { "data-tool-call-id": callId } : {})}
			className="machinery-row service-card"
			data-tone={tone}
		>
			<button
				type="button"
				className="machinery-row__summary service-card__row"
				disabled={!live}
				onClick={() => useServicesStore.getState().reveal(service.id)}
			>
				{lead ?? <Glyph size={14} className="service-card__glyph" />}
				<span className="machinery-row__name service-card__verb">
					{reused ? "Reused" : "Started"}
				</span>
				<span className="machinery-row__intent">{service.name}</span>
				{service.pc ? (
					<MachinePlace name={service.pc.deviceName} className="machinery-row__provenance" />
				) : null}
				<span className="machinery-row__duration service-card__state">{statusLabel(service)}</span>
				<CaretRightGlyph className="machinery-row__chevron" size={9} />
			</button>
		</div>
	);
}
