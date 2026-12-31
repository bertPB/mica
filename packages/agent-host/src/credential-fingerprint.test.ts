import { expect, test } from "bun:test";
import { admissionCredentialFingerprint, credentialFingerprint } from "./credential-fingerprint.ts";

test("credential identity is stable, distinct and contains only a digest", () => {
	const first = credentialFingerprint("provider", "ENV_FIRST_KEY");
	expect(first).toMatch(/^[a-f0-9]{64}$/);
	expect(first).toBe(credentialFingerprint("provider", "ENV_FIRST_KEY"));
	expect(first).not.toBe(credentialFingerprint("provider", "ENV_SECOND_KEY"));
	expect(first).not.toContain("ENV_FIRST_KEY");
});

test("host fingerprints only non-secret auth metadata", async () => {
	const secret = "sk-test-secret-not-part-of-identity";
	const fingerprint = await admissionCredentialFingerprint("fingerprint-test-provider", {
		checkAuth: async () => ({ type: "api_key", source: "ENV_TEST_KEY", key: secret }),
	});
	expect(fingerprint).toBe(credentialFingerprint("fingerprint-test-provider", "ENV_TEST_KEY"));
	expect(fingerprint).not.toContain(secret);
});
