import { createHash } from "node:crypto";
import { join } from "node:path";
import {
	getAgentDir,
	type ModelRuntime,
	readStoredCredential,
} from "@earendil-works/pi-coding-agent";

export function credentialFingerprint(provider: string, sourceIdentity: string): string {
	return createHash("sha256")
		.update(JSON.stringify([provider, sourceIdentity]))
		.digest("hex");
}

export async function admissionCredentialFingerprint(
	provider: string,
	runtime?: Pick<ModelRuntime, "checkAuth">,
): Promise<string> {
	const auth = await runtime?.checkAuth(provider);
	const authPath = join(getAgentDir(), "auth.json");
	const credential = readStoredCredential(provider, authPath);
	const accountId =
		credential?.type === "oauth" && typeof credential.accountId === "string"
			? credential.accountId
			: undefined;
	const source = accountId
		? `oauth:${accountId}`
		: credential || !auth?.source || auth.source === "configured API key"
			? `profile:${authPath}:${auth?.type ?? "api_key"}`
			: auth.source;
	return credentialFingerprint(provider, source);
}
