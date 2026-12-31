import { clsx } from "clsx";
import { useStore } from "../store.ts";
import { PcGlyph } from "./icons.tsx";

/** The PC something runs on, or where a copy goes. */
export function MachinePlace({ name, className }: { name: string; className?: string }) {
	return (
		<span className={clsx("machinery-row__place", className)}>
			<PcGlyph size={12} />
			<span>{name}</span>
		</span>
	);
}

/** The PC the open session works on. Undefined for one that works on the server. */
export function useHomePc() {
	return useStore(
		(state) => state.sessions.find(({ id }) => id === state.selectedSessionId)?.target,
	);
}
