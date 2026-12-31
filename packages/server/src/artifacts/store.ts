import { randomUUID } from "node:crypto";
import { cp, mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type ArtifactCatalogEntry,
	type ArtifactDocument,
	ArtifactIdSchema,
	type ArtifactManifest,
	ArtifactManifestSchema,
	type ArtifactType,
	ArtifactTypeSchema,
	ArtifactVariationSchema,
	MicaError,
	type Project,
	type SessionSummary,
} from "@mica/protocol";
import { z } from "zod";
import { writeFileAtomically } from "../settings/store.ts";
import { buildArtifactDocument, inlineLocalImages, MAX_INLINED_IMAGE_BYTES } from "./render.ts";
export const ArtifactSourcesSchema = z
	.array(
		ArtifactVariationSchema.extend({
			source: z
				.string()
				.refine((value) => Buffer.byteLength(value) <= 1024 * 1024, "Source exceeds 1 MiB"),
		}),
	)
	.min(1)
	.max(8)
	.refine(
		(items) => new Set(items.map((item) => item.name)).size === items.length,
		"Variation names must be unique",
	);
export type ArtifactSource = z.infer<typeof ArtifactSourcesSchema>[number];
export type ArtifactEdit = { variation?: string; old: string; new: string };
const extensions: Record<ArtifactType, string> = {
	html: "html.source",
	react: "tsx",
	markdown: "md",
	svg: "svg",
	mermaid: "mmd",
};
const isMissing = (error: unknown): boolean =>
	error instanceof MicaError && error.code === "artifact_not_found";
const updatedAt = (artifact: ArtifactManifest): number => artifact.versions.at(-1)?.createdAt ?? 0;
/** A project's artifacts are kept under the project's id, passed where a session's id goes otherwise. */
export class ArtifactStore {
	#queues = new Map<string, Promise<unknown>>();
	constructor(
		private sessionLocalDir: (sessionId: string, sessionPath?: string) => Promise<string>,
	) {}
	async #directory(sessionId: string, id: string) {
		ArtifactIdSchema.parse(id);
		return join(await this.sessionLocalDir(sessionId), "artifacts", id);
	}
	/** Where a built variation is on disk, so an agent can open what it made in a browser. */
	async documentUrl(sessionId: string, id: string, version: number, index: number) {
		return pathToFileURL(join(await this.#directory(sessionId, id), `v${version}`, `${index}.html`))
			.href;
	}
	async #serialized<T>(sessionId: string, id: string, operation: () => Promise<T>): Promise<T> {
		const key = JSON.stringify([sessionId, id]);
		const next = (this.#queues.get(key) ?? Promise.resolve())
			.catch(() => undefined)
			.then(operation);
		this.#queues.set(key, next);
		try {
			return await next;
		} finally {
			if (this.#queues.get(key) === next) this.#queues.delete(key);
		}
	}
	async #manifest(directory: string, id: string): Promise<ArtifactManifest> {
		try {
			const manifest = ArtifactManifestSchema.parse(
				JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")),
			);
			if (manifest.id !== id) throw new Error("id mismatch");
			return manifest;
		} catch (error) {
			const message = `Artifact ${id} is unavailable: missing or invalid manifest`;
			throw ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")
				? new MicaError("artifact_not_found", message)
				: new Error(message);
		}
	}
	async create(
		sessionId: string,
		input: {
			title: string;
			type: ArtifactType;
			variations: ArtifactSource[];
			sessionId?: string;
		},
	): Promise<ArtifactDocument> {
		const title = z.string().trim().min(1).max(200).parse(input.title);
		const type = ArtifactTypeSchema.parse(input.type);
		const id = `${
			title
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, "-")
				.replace(/^-|-$/g, "")
				.slice(0, 40) || "artifact"
		}-${randomUUID().slice(0, 8)}`;
		return this.#serialized(sessionId, id, () =>
			this.#save(
				sessionId,
				{
					id,
					title,
					type,
					...(input.sessionId ? { sessionId: input.sessionId } : {}),
					versions: [],
				},
				input.variations,
			),
		);
	}
	async #save(
		sessionId: string,
		manifest: ArtifactManifest,
		input: ArtifactSource[],
	): Promise<ArtifactDocument> {
		const sources = ArtifactSourcesSchema.parse(input);
		const images = { remaining: MAX_INLINED_IMAGE_BYTES };
		const variations: { name: string; source: string; document: string }[] = [];
		for (const item of sources)
			variations.push({
				...item,
				document: await buildArtifactDocument(
					manifest.type,
					await inlineLocalImages(item.source, images),
					manifest.title,
				),
			});
		const version = manifest.versions.length + 1;
		const directory = await this.#directory(sessionId, manifest.id);
		await mkdir(directory, { recursive: true });
		const staging = join(directory, `.v${version}-${randomUUID()}`);
		const final = join(directory, `v${version}`);
		await mkdir(staging);
		let published = false;
		try {
			await Promise.all(
				variations.flatMap((item, index) => [
					Bun.write(join(staging, `${index}.${extensions[manifest.type]}`), item.source),
					Bun.write(join(staging, `${index}.html`), item.document),
				]),
			);
			await rename(staging, final);
			published = true;
			const next = ArtifactManifestSchema.parse({
				...manifest,
				versions: [
					...manifest.versions,
					{ version, createdAt: Date.now(), variations: sources.map(({ name }) => ({ name })) },
				],
			});
			await writeFileAtomically(join(directory, "manifest.json"), JSON.stringify(next));
			return { manifest: next, version, variations };
		} catch (error) {
			await rm(published ? final : staging, { recursive: true, force: true });
			throw error;
		}
	}
	async read(sessionId: string, id: string, version?: number): Promise<ArtifactDocument> {
		const directory = await this.#directory(sessionId, id);
		const manifest = await this.#manifest(directory, id);
		const selected = version ?? manifest.versions.length;
		z.int().positive().parse(selected);
		const entry = manifest.versions.find((item) => item.version === selected);
		if (!entry) throw new Error(`Artifact version ${selected} is unavailable`);
		const variations = await Promise.all(
			entry.variations.map(async ({ name }, index) => ({
				name,
				source: await readFile(
					join(directory, `v${selected}`, `${index}.${extensions[manifest.type]}`),
					"utf8",
				),
				document: await readFile(join(directory, `v${selected}`, `${index}.html`), "utf8"),
			})),
		);
		return { manifest, version: selected, variations };
	}
	async rewrite(
		sessionId: string,
		id: string,
		variations: ArtifactSource[],
	): Promise<ArtifactDocument> {
		return this.#serialized(sessionId, id, async () => {
			const current = await this.read(sessionId, id);
			return this.#save(sessionId, current.manifest, variations);
		});
	}
	async update(sessionId: string, id: string, edits: ArtifactEdit[]): Promise<ArtifactDocument> {
		return this.#serialized(sessionId, id, async () => {
			const current = await this.read(sessionId, id);
			const variations = current.variations.map(({ name, source }) => ({ name, source }));
			z.array(
				z.object({ variation: z.string().optional(), old: z.string().min(1), new: z.string() }),
			)
				.min(1)
				.parse(edits);
			for (const edit of edits) {
				if (edit.variation === undefined && variations.length !== 1)
					throw new Error("Specify variation when the artifact has multiple variations");
				const item =
					edit.variation === undefined
						? variations[0]
						: variations.find((item) => item.name === edit.variation);
				if (!item) throw new Error(`Unknown variation ${edit.variation}`);
				let count = 0;
				for (
					let index = item.source.indexOf(edit.old);
					index !== -1;
					index = item.source.indexOf(edit.old, index + 1)
				)
					count++;
				if (count !== 1)
					throw new Error(
						`Variation ${item.name}: old matched ${count} times; expected exactly once`,
					);
				item.source = item.source.replace(edit.old, () => edit.new);
			}
			return this.#save(sessionId, current.manifest, variations);
		});
	}
	/**
	 * Gone once the manifest is, so an interrupted delete is never listed. Failing to remove
	 * the rest does not undo that, and goes to `onLeftover`.
	 */
	async delete(sessionId: string, id: string, onLeftover: (error: unknown) => void): Promise<void> {
		return this.#serialized(sessionId, id, async () => {
			const directory = await this.#directory(sessionId, id);
			await rm(join(directory, "manifest.json"), { force: true });
			await rm(directory, { recursive: true, force: true }).catch(onLeftover);
		});
	}
	async list(sessionId: string, sessionPath?: string): Promise<ArtifactManifest[]> {
		const root = join(await this.sessionLocalDir(sessionId, sessionPath), "artifacts");
		let names: string[];
		try {
			names = await readdir(root);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
		const manifests: ArtifactManifest[] = [];
		for (const id of names.filter((id) => ArtifactIdSchema.safeParse(id).success)) {
			try {
				manifests.push(await this.#manifest(join(root, id), id));
			} catch (error) {
				// It may be created or deleted right now: the manifest is written last and removed first.
				if (!isMissing(error)) throw error;
			}
		}
		return manifests.sort((a, b) => updatedAt(b) - updatedAt(a) || a.id.localeCompare(b.id));
	}
	/**
	 * Give what one conversation made to another owner, also under an id it had before. The answer
	 * names all of it that is there now, so repeating a move that failed also covers what the first
	 * attempt moved.
	 */
	async move(
		sessionId: string,
		from: string,
		to: string,
		formerIds: readonly string[] = [],
	): Promise<string[]> {
		const makers = [sessionId, ...formerIds];
		const madeIn = async (owner: string) =>
			(await this.list(owner))
				.filter(({ sessionId: maker }) => owner === sessionId || (maker && makers.includes(maker)))
				.map(({ id }) => id);
		for (const id of await madeIn(from))
			await this.#serialized(from, id, async () => {
				const source = await this.#directory(from, id);
				const target = await this.#directory(to, id);
				const manifest = await this.#manifest(source, id);
				// Sessions and projects can be on different disks, where a rename fails.
				// The manifest comes last, because an artifact without one is not listed.
				await cp(source, target, {
					recursive: true,
					filter: (path) => path !== join(source, "manifest.json"),
				});
				await writeFileAtomically(
					join(target, "manifest.json"),
					JSON.stringify({ ...manifest, sessionId }),
				);
				await rm(source, { recursive: true, force: true });
			});
		return madeIn(to);
	}
	/** A project is listed once, under its coordinator in Code and under itself in Chat. */
	async listAll(
		sessions: readonly SessionSummary[],
		projects: readonly Project[],
	): Promise<ArtifactCatalogEntry[]> {
		const entries: ArtifactCatalogEntry[] = projects.flatMap((project) =>
			project.artifacts.map((artifact) => ({
				sessionName: project.name,
				sessionId: project.experience === "chat" ? project.id : project.coordinatorSessionId,
				cwd: "",
				artifact,
			})),
		);
		for (const session of sessions) {
			for (const artifact of await this.list(session.id, session.path))
				entries.push({
					...(session.title !== undefined ? { sessionName: session.title } : {}),
					sessionId: session.id,
					cwd: session.cwd,
					artifact,
				});
		}
		return entries.sort(
			(a, b) =>
				updatedAt(b.artifact) - updatedAt(a.artifact) ||
				a.sessionId.localeCompare(b.sessionId) ||
				a.artifact.id.localeCompare(b.artifact.id),
		);
	}
}
