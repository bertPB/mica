/*
 * The services mark in the session header.
 *
 * The mark is the ports themselves, never an icon or a bare count, and a crashed service by
 * name in red. It is present only while the project has something worth knowing about: a
 * live port, or a crash. Clicking it opens the Services pane.
 */

import { clsx } from "clsx";
import { useEffect, useMemo } from "react";
import { headerMark, visibleServices } from "../lib/services.ts";
import { forwardedPortsFor, useServicesStore } from "../lib/services-store.ts";
import { useStore } from "../store.ts";

export function ServicesMark({
	sessionId,
	open,
	onToggle,
}: {
	sessionId: string | null;
	open: boolean;
	onToggle: () => void;
}) {
	const services = useServicesStore((state) => state.services);
	const projectId = useServicesStore((state) =>
		sessionId ? state.projects[sessionId] : undefined,
	);
	const forwarding = useServicesStore((state) => state.forwarding);
	const status = useStore((state) => state.status);

	/* The connect-time list cannot say which project a session is in; its own list can. */
	useEffect(() => {
		if (sessionId && status === "open") void useServicesStore.getState().load(sessionId);
	}, [sessionId, status]);

	const mark = useMemo(
		() =>
			headerMark(visibleServices(services, sessionId, projectId), forwardedPortsFor(forwarding)),
		[services, sessionId, projectId, forwarding],
	);

	if (!mark) return null;

	return (
		<button
			type="button"
			className="services-mark"
			aria-pressed={open}
			aria-label="Services"
			onClick={onToggle}
		>
			{mark.ports.length > 0 ? (
				<span className="services-mark__group">
					<span
						className={clsx(
							"status-dot services-mark__dot",
							mark.ports[0]?.forwarded && "services-mark__dot--forwarded",
						)}
						aria-hidden="true"
					/>
					{mark.ports.map(({ port }) => `:${port}`).join(" ")}
					{mark.extra > 0 ? ` +${mark.extra}` : null}
				</span>
			) : null}
			{mark.crashed.length > 0 ? (
				<span className="services-mark__group services-mark__crashed">
					<span className="status-dot status-dot--failed services-mark__dot" aria-hidden="true" />
					{mark.crashed.join(" ")}
				</span>
			) : null}
		</button>
	);
}
