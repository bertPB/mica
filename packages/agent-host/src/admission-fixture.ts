import { AdmissionClient, setAdmissionClient } from "./admission.ts";
import type { HostClientOptions } from "./client.ts";

export const grantAdmission: NonNullable<HostClientOptions["onAdmission"]> = (frame, reply) => {
	if (frame.type === "admission.acquire")
		reply({ type: "admission.granted", requestId: frame.requestId });
	if (frame.type === "admission.budget")
		reply({ type: "admission.budget", requestId: frame.requestId, total: null, spent: 0 });
};

export function standaloneAdmission(): void {
	const client = new AdmissionClient((frame) =>
		grantAdmission(frame, (reply) => client.receive(reply)),
	);
	setAdmissionClient(client);
}
