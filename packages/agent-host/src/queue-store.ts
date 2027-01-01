import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ImagePart, QueuedMessage } from "@mica/protocol";

/** `content` is what the agent will read, `text` what the sender typed. */
export type SavedMessage = Omit<QueuedMessage, "images"> & {
	typed: boolean;
	content: string;
	timestamp: number;
	images: ImagePart[];
};
type StoredMessage = Omit<SavedMessage, "images"> & {
	images: { mimeType: string; file: string }[];
};

const INDEX = "queue.json";

/**
 * The waiting messages of one conversation on disk, beside its transcript.
 *
 * Images are files of their own, named after their contents and written once, so that a
 * change to the queue rewrites only a small index.
 */
export class QueueStore {
	readonly #dir: string;
	readonly #files = new WeakMap<ImagePart, string>();
	#next: SavedMessage[] | undefined;
	#saving: Promise<void> | undefined;

	constructor(sessionFile: string) {
		this.#dir = join(sessionFile.replace(/\.jsonl$/, ""), "queue");
	}

	/** A queue that cannot be read is moved aside, so that the next save does not replace it. */
	async load(): Promise<SavedMessage[]> {
		try {
			return await this.#read();
		} catch (error) {
			const aside = `${this.#dir}-unreadable-${randomUUID()}`;
			await rename(this.#dir, aside);
			throw new Error(`${error instanceof Error ? error.message : error} (kept in ${aside})`);
		}
	}

	async #read(): Promise<SavedMessage[]> {
		let text: string;
		try {
			text = await readFile(join(this.#dir, INDEX), "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
		const { messages } = JSON.parse(text) as { messages: StoredMessage[] };
		return Promise.all(
			messages.map(async (message) => ({
				...message,
				images: await Promise.all(
					message.images.map(async ({ mimeType, file }): Promise<ImagePart> => {
						const bytes = await readFile(join(this.#dir, file));
						return { type: "image", mimeType, data: bytes.toString("base64") };
					}),
				),
			})),
		);
	}

	/** Settles once this list, or a newer one, is on disk. */
	save(messages: SavedMessage[]): Promise<void> {
		this.#next = messages;
		this.#saving ??= this.#write();
		return this.#saving;
	}

	async saved(): Promise<void> {
		await this.#saving;
	}

	async #write(): Promise<void> {
		try {
			for (let messages = this.#next; messages; messages = this.#next) {
				this.#next = undefined;
				if (messages.length === 0) {
					await rm(this.#dir, { recursive: true, force: true });
					continue;
				}
				await mkdir(this.#dir, { recursive: true, mode: 0o700 });
				const stored: StoredMessage[] = [];
				for (const message of messages) {
					const images: StoredMessage["images"] = [];
					for (const image of message.images)
						images.push({ mimeType: image.mimeType, file: await this.#writeImage(image) });
					stored.push({ ...message, images });
				}
				await this.#replace(INDEX, JSON.stringify({ messages: stored }));
				const used = new Set([INDEX, ...stored.flatMap(({ images }) => images.map((i) => i.file))]);
				for (const name of await readdir(this.#dir))
					if (!used.has(name)) await rm(join(this.#dir, name), { force: true });
			}
		} finally {
			this.#saving = undefined;
		}
	}

	async #writeImage(image: ImagePart): Promise<string> {
		const known = this.#files.get(image);
		if (known) return known;
		const bytes = Buffer.from(image.data, "base64");
		const file = createHash("sha256").update(bytes).digest("hex");
		await this.#replace(file, bytes);
		this.#files.set(image, file);
		return file;
	}

	async #replace(name: string, contents: string | Buffer): Promise<void> {
		const temp = join(this.#dir, `${name}.${randomUUID()}.tmp`);
		await writeFile(temp, contents, { mode: 0o600 });
		await rename(temp, join(this.#dir, name));
	}
}
