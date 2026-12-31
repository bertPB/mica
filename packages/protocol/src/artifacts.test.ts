import { expect, test } from "bun:test";
import {
	AllArtifactsResultSchema,
	ArtifactDetailsSchema,
	ArtifactDocumentSchema,
	ArtifactListResultSchema,
	ArtifactManifestSchema,
	ArtifactRevokeResultSchema,
	ArtifactShareResultSchema,
	ArtifactSharesResultSchema,
} from "./artifacts.ts";
import { ClientCommandSchema } from "./commands.ts";
import { SessionEventSchema } from "./events.ts";

const manifest = {
	id: "example-abc",
	title: "Example",
	type: "html",
	versions: [{ version: 1, createdAt: 0, variations: [{ name: "One" }] }],
};
test("artifact schemas and envelopes", () => {
	expect(ArtifactManifestSchema.safeParse(manifest).success).toBe(true);
	expect(
		ArtifactDocumentSchema.safeParse({
			manifest,
			version: 1,
			variations: [{ name: "One", source: "x", document: "x" }],
		}).success,
	).toBe(true);
	expect(
		ArtifactDetailsSchema.safeParse({
			artifactId: manifest.id,
			title: manifest.title,
			type: manifest.type,
			version: 1,
			variations: [{ name: "One" }],
			created: true,
		}).success,
	).toBe(true);
	expect(
		ArtifactListResultSchema.parse({ kind: "artifacts", artifacts: [manifest] }).artifacts,
	).toHaveLength(1);
	const share = { token: "a".repeat(43), artifactId: manifest.id, version: 1, createdAt: 0 };
	expect(ArtifactShareResultSchema.safeParse({ kind: "artifactShare", share }).success).toBe(true);
	expect(
		ArtifactSharesResultSchema.safeParse({ kind: "artifactShares", shares: [share] }).success,
	).toBe(true);
	expect(ArtifactRevokeResultSchema.parse({ kind: "ok" })).toEqual({ kind: "ok" });
});
test("artifact commands and invalid inputs", () => {
	for (const command of [
		"listArtifacts",
		"getArtifact",
		"shareArtifact",
		"openArtifactPage",
		"listArtifactShares",
		"revokeArtifactShare",
	])
		expect(
			ClientCommandSchema.safeParse({
				command,
				sessionId: "s",
				artifactId: manifest.id,
				version: 1,
				token: "a".repeat(43),
			}).success,
		).toBe(true);
	expect(
		ClientCommandSchema.safeParse({ command: "getArtifact", sessionId: "s", artifactId: "../x" })
			.success,
	).toBe(false);
	expect(
		ClientCommandSchema.safeParse({
			command: "getArtifact",
			sessionId: "s",
			artifactId: manifest.id,
			version: 0,
		}).success,
	).toBe(false);
	expect(ArtifactManifestSchema.safeParse({ ...manifest, title: "x".repeat(201) }).success).toBe(
		false,
	);
	expect(
		ArtifactManifestSchema.safeParse({
			...manifest,
			versions: [{ version: 2, createdAt: 0, variations: [{ name: "One" }] }],
		}).success,
	).toBe(false);
});

test("helper artifact updates carry validated metadata", () => {
	const event = {
		type: "artifact.updated",
		details: {
			artifactId: manifest.id,
			title: manifest.title,
			type: manifest.type,
			version: 1,
			variations: [{ name: "One" }],
			created: true,
		},
	};
	expect(SessionEventSchema.safeParse(event).success).toBe(true);
	expect(
		SessionEventSchema.safeParse({ ...event, details: { ...event.details, artifactId: "../x" } })
			.success,
	).toBe(false);
});
test("all artifacts command is sessionless and catalog retains owner metadata", () => {
	expect(ClientCommandSchema.parse({ command: "listAllArtifacts" })).toEqual({
		command: "listAllArtifacts",
	});
	const entry = {
		sessionId: "s",
		sessionName: "Owner",
		cwd: "/project",
		artifact: ArtifactManifestSchema.parse(manifest),
	};
	expect(
		AllArtifactsResultSchema.parse({ kind: "allArtifacts", artifacts: [entry] }).artifacts,
	).toEqual([entry]);
	expect(
		AllArtifactsResultSchema.safeParse({ kind: "allArtifacts", artifacts: [manifest] }).success,
	).toBe(false);
});
