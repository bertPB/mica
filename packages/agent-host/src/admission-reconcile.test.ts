import { expect, test } from "bun:test";
import { AdmissionClient, activeAdmissionRequests } from "./admission.ts";
import { type AdmissionInfo, isAdmissionPush } from "./wire.ts";

test("active admission metadata survives disconnect until release", async () => {
	const info: AdmissionInfo = {
		rootSessionId: "root",
		agentId: "child",
		provider: "test",
		credentialFingerprint: "a".repeat(64),
		modelId: "model",
		kind: "retry",
		maxOutputTokens: 42,
		estimatedCost: 0.25,
	};
	const client = new AdmissionClient(() => {});
	const pending = client.requestAdmission(info, undefined, "metadata");
	client.receive({ type: "admission.granted", requestId: "metadata" });
	const permit = await pending;
	try {
		client.disconnect();
		expect(activeAdmissionRequests()).toContainEqual({ ...info, requestId: "metadata" });
	} finally {
		permit.release();
	}
	expect(activeAdmissionRequests().some((request) => request.requestId === "metadata")).toBe(false);
});

test("reconcile validates optional admission metadata like acquire frames", () => {
	const frame = { type: "admission.reconcile", requestIds: ["live"] };
	const request = {
		requestId: "live",
		rootSessionId: "root",
		provider: "test",
		modelId: "model",
		kind: "turn",
	};
	expect(isAdmissionPush(frame)).toBe(true);
	expect(isAdmissionPush({ ...frame, requests: [request] })).toBe(true);
	for (const invalid of [
		null,
		{},
		{ ...request, credentialFingerprint: "invalid" },
		{ ...request, estimatedCost: -1 },
		{ ...request, maxOutputTokens: 0 },
		{ ...request, agentId: 1 },
		{ ...request, kind: "invalid" },
	]) {
		expect(isAdmissionPush({ ...frame, requests: [invalid] })).toBe(false);
	}
	expect(isAdmissionPush({ ...frame, requests: {} })).toBe(false);
});
