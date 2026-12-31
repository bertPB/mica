import {
	ArtifactDetailsSchema,
	ArtifactIdSchema,
	ArtifactTypeSchema,
	ArtifactVariationSchema,
} from "@mica/protocol";
import { z } from "zod";
import type { HostToolRegistration } from "../agent/runner.ts";
import type { BrowserTabRegistry } from "../browser/registry.ts";
import type { ArtifactStore } from "./store.ts";

const VariationsSchema = z
	.array(ArtifactVariationSchema.extend({ content: z.string() }))
	.min(1)
	.max(8);
const InputSchema = z.discriminatedUnion("action", [
	z.object({
		action: z.literal("create"),
		title: z.string().trim().min(1).max(200),
		type: ArtifactTypeSchema,
		variations: VariationsSchema,
	}),
	z.object({
		action: z.literal("rewrite"),
		id: ArtifactIdSchema,
		variations: VariationsSchema,
	}),
	z.object({
		action: z.literal("update"),
		id: ArtifactIdSchema,
		edits: z
			.array(
				z.object({ variation: z.string().optional(), old: z.string().min(1), new: z.string() }),
			)
			.min(1),
	}),
	z.object({
		action: z.literal("read"),
		id: ArtifactIdSchema,
		version: z.int().positive().optional(),
	}),
	z.object({ action: z.literal("list") }),
]);
export function artifactToolFor(
	store: ArtifactStore,
	options: {
		sessionId: string;
		owner: () => string;
		browser?: Pick<BrowserTabRegistry, "withPreviewPage">;
	},
): HostToolRegistration {
	return {
		name: "artifact",
		label: "Artifact",
		description:
			"React artifacts may import only react, react-dom/client, and lucide-react, and must default-export a component. Create, update, rewrite or read a versioned single-document artifact, or list the ones this conversation or its project has. Use named variations for alternatives. Update old text must match exactly once. Supported types: html, react, markdown, svg, mermaid. Reference local images as file:///absolute/path.png; they are embedded when the version is built. Writes return up to two preview screenshots and any observed page errors.",
		promptSnippet: "Use artifact for visual or reviewable work. Follow the mica-artifacts skill.",
		parameters: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["create", "update", "rewrite", "read", "list"] },
				id: { type: "string" },
				title: { type: "string", maxLength: 200 },
				type: { type: "string", enum: ["html", "react", "markdown", "svg", "mermaid"] },
				version: { type: "integer", minimum: 1 },
				variations: {
					type: "array",
					items: {
						type: "object",
						properties: { name: { type: "string", maxLength: 40 }, content: { type: "string" } },
						required: ["name", "content"],
					},
					minItems: 1,
					maxItems: 8,
				},
				edits: {
					type: "array",
					items: {
						type: "object",
						properties: {
							variation: { type: "string" },
							old: { type: "string" },
							new: { type: "string" },
						},
						required: ["old", "new"],
					},
				},
			},
			required: ["action"],
		},
		execute: async (params, signal) => {
			try {
				const input = InputSchema.parse(params);
				signal.throwIfAborted();
				const owner = options.owner();
				if (input.action === "list")
					return JSON.stringify(
						(await store.list(owner)).map(({ id, title, type, versions }) => ({
							id,
							title,
							type,
							version: versions.length,
						})),
					);
				const document =
					input.action === "create"
						? await store.create(owner, {
								sessionId: options.sessionId,
								title: input.title,
								type: input.type,
								variations: input.variations.map(({ name, content }) => ({
									name,
									source: content,
								})),
							})
						: input.action === "rewrite"
							? await store.rewrite(
									owner,
									input.id,
									input.variations.map(({ name, content }) => ({ name, source: content })),
								)
							: input.action === "update"
								? await store.update(owner, input.id, input.edits)
								: await store.read(owner, input.id, input.version);
				const variations = await Promise.all(
					document.variations.map(async (variation, index) => ({
						...variation,
						url: await store.documentUrl(owner, document.manifest.id, document.version, index),
					})),
				);
				const renderedNote = `\nRendered pages (browser_run only):\n${variations.map(({ name, url }) => `${name}: ${url}`).join("\n")}`;
				if (input.action === "read")
					return {
						output:
							JSON.stringify({
								artifactId: document.manifest.id,
								title: document.manifest.title,
								type: document.manifest.type,
								version: document.version,
								variations: document.variations.map(({ name, source }) => ({ name, source })),
							}) + renderedNote,
					};
				const details = ArtifactDetailsSchema.parse({
					artifactId: document.manifest.id,
					title: document.manifest.title,
					type: document.manifest.type,
					version: document.version,
					variations: document.variations.map(({ name }) => ({ name })),
					created: input.action === "create",
				});
				const previous =
					input.action === "create"
						? undefined
						: await store.read(owner, document.manifest.id, document.version - 1);
				const changed = variations.filter(
					({ name, source }) =>
						previous?.variations.find((variation) => variation.name === name)?.source !== source,
				);
				const candidates = changed
					.slice(0, 2)
					.map((variation) => ({ ...variation, errors: [] as string[] }));
				const captured =
					options.browser && candidates.length
						? await options.browser
								.withPreviewPage(
									(newPage) =>
										Promise.all(
											candidates.map(async ({ url, errors }) => {
												const record = (message: string) => {
													if (errors.length < 10) errors.push(message.slice(0, 500));
												};
												try {
													const page = await newPage();
													page.on("pageerror", (error) => record(error.message));
													page.on("console", (message) => {
														if (message.type() === "error") record(message.text());
													});
													await page.goto(url, { waitUntil: "load", timeout: 3000 });
													await Bun.sleep(250);
													const bytes = await page.screenshot({
														type: "jpeg",
														quality: 55,
														timeout: 1500,
													});
													return {
														type: "image" as const,
														mimeType: "image/jpeg",
														data: bytes.toString("base64"),
													};
												} catch {
													return undefined;
												}
											}),
										),
									signal,
								)
								.catch(() => undefined)
						: undefined;
				const previews = candidates.map(({ name, errors }, index) => ({
					name,
					errors,
					image: captured?.[index],
				}));
				const images = previews.flatMap(({ image }) => (image ? [image] : []));
				const notes = previews.flatMap(({ name, errors }) =>
					errors.map((error) => `Preview error (${name}): ${error}`),
				);
				if (!images.length) notes.push("No preview was captured.");
				else {
					notes.push(
						`Screenshots: ${previews
							.filter(({ image }) => image)
							.map(({ name }) => name)
							.join(", ")}`,
					);
					const omitted = [...previews.filter(({ image }) => !image), ...changed.slice(2)];
					if (omitted.length)
						notes.push(`Not shown: ${omitted.map(({ name }) => name).join(", ")}`);
				}
				return {
					output: [
						`${details.created ? "Created" : "Updated"} ${details.title} (${details.artifactId}) v${details.version}`,
						...notes,
						"The user sees the artifact as a card in chat. Do not paste its file URL.",
						renderedNote,
					].join("\n"),
					...(images.length ? { images } : {}),
					details,
				};
			} catch (error) {
				return {
					output: `Artifact error: ${error instanceof Error ? error.message : String(error)}`,
					isError: true,
				};
			}
		},
	};
}
