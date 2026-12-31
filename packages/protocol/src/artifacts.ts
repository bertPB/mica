import { z } from "zod";

export const ArtifactIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/);
export const ArtifactTypeSchema = z.enum(["html", "react", "markdown", "svg", "mermaid"]);
export const ArtifactVariationSchema = z.object({ name: z.string().trim().min(1).max(40) });
const VariationsSchema = z
	.array(ArtifactVariationSchema)
	.min(1)
	.max(8)
	.refine(
		(items) => new Set(items.map((item) => item.name)).size === items.length,
		"Variation names must be unique",
	);
export const ArtifactVersionSchema = z.object({
	version: z.int().positive(),
	createdAt: z.number().finite().nonnegative(),
	variations: VariationsSchema,
});
export const ArtifactManifestSchema = z
	.object({
		id: ArtifactIdSchema,
		title: z.string().trim().min(1).max(200),
		type: ArtifactTypeSchema,
		/** The conversation that made it. A chat that leaves its project takes these along. */
		sessionId: z.string().optional(),
		versions: z.array(ArtifactVersionSchema).min(1),
	})
	.refine(
		(value) => value.versions.every((version, index) => version.version === index + 1),
		"Versions must be consecutive",
	);
export const ArtifactDetailsSchema = z.object({
	artifactId: ArtifactIdSchema,
	title: z.string().min(1).max(200),
	type: ArtifactTypeSchema,
	version: z.int().positive(),
	variations: VariationsSchema,
	created: z.boolean(),
});
export const ArtifactShareSchema = z.object({
	token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
	artifactId: ArtifactIdSchema,
	version: z.int().positive(),
	createdAt: z.number().finite().nonnegative(),
});
export const ArtifactDocumentSchema = z.object({
	manifest: ArtifactManifestSchema,
	version: z.int().positive(),
	variations: z
		.array(z.object({ name: z.string().min(1).max(40), source: z.string(), document: z.string() }))
		.min(1)
		.max(8),
});
export const ArtifactListResultSchema = z.object({
	kind: z.literal("artifacts"),
	artifacts: z.array(ArtifactManifestSchema),
});
export const ArtifactCatalogEntrySchema = z.object({
	sessionId: z.string(),
	sessionName: z.string().optional(),
	cwd: z.string(),
	artifact: ArtifactManifestSchema,
});
export const AllArtifactsResultSchema = z.object({
	kind: z.literal("allArtifacts"),
	artifacts: z.array(ArtifactCatalogEntrySchema),
});
export const ArtifactResultSchema = z.object({
	kind: z.literal("artifact"),
	artifact: ArtifactDocumentSchema,
});
export const ArtifactSharesResultSchema = z.object({
	kind: z.literal("artifactShares"),
	shares: z.array(ArtifactShareSchema),
});
export const ArtifactShareResultSchema = z.object({
	kind: z.literal("artifactShare"),
	share: ArtifactShareSchema,
});
export const ArtifactPageResultSchema = z.object({
	kind: z.literal("artifactPage"),
	token: ArtifactShareSchema.shape.token,
});
export const ArtifactRevokeResultSchema = z.object({ kind: z.literal("ok") });
export type ArtifactType = z.infer<typeof ArtifactTypeSchema>;
export type ArtifactManifest = z.infer<typeof ArtifactManifestSchema>;
export type ArtifactVersion = z.infer<typeof ArtifactVersionSchema>;
export type ArtifactDetails = z.infer<typeof ArtifactDetailsSchema>;
export type ArtifactShare = z.infer<typeof ArtifactShareSchema>;
export type ArtifactDocument = z.infer<typeof ArtifactDocumentSchema>;
export type ArtifactListResult = z.infer<typeof ArtifactListResultSchema>;
export type ArtifactSharesResult = z.infer<typeof ArtifactSharesResultSchema>;
export type ArtifactShareResult = z.infer<typeof ArtifactShareResultSchema>;
export type ArtifactPageResult = z.infer<typeof ArtifactPageResultSchema>;
export type ArtifactRevokeResult = z.infer<typeof ArtifactRevokeResultSchema>;
export type ArtifactResult = z.infer<typeof ArtifactResultSchema>;
export type ArtifactCatalogEntry = z.infer<typeof ArtifactCatalogEntrySchema>;
export type AllArtifactsResult = z.infer<typeof AllArtifactsResultSchema>;
