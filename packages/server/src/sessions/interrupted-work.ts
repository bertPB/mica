import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";

import { writeFileAtomically } from "../settings/store.ts";

const record = z.object({
	turn: z.boolean().default(true),
	/** The user stopped the agent while messages waited, so those stay where they are. */
	queueParked: z.boolean().default(false),
	planning: z.boolean().default(false),
	helpers: z.array(z.object({ id: z.string(), description: z.string().optional() })),
	resumes: z.number().int().nonnegative(),
});
export type InterruptedRecord = z.infer<typeof record>;

export class InterruptedWork {
	#records = new Map<string, InterruptedRecord>();
	#queue = Promise.resolve();
	#dirty = false;

	constructor(private readonly path: string) {}

	async load(): Promise<void> {
		let text: string;
		try {
			text = await readFile(this.path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		try {
			this.#records = new Map(Object.entries(z.record(z.string(), record).parse(JSON.parse(text))));
		} catch {
			this.#records.clear();
		}
	}

	entries() {
		return [...this.#records];
	}

	get(id: string) {
		return this.#records.get(id);
	}

	set(id: string, work: Omit<InterruptedRecord, "resumes">): Promise<void> {
		const previous = this.get(id);
		if (
			previous &&
			previous.turn === work.turn &&
			previous.planning === work.planning &&
			previous.queueParked === work.queueParked &&
			JSON.stringify(previous.helpers) === JSON.stringify(work.helpers)
		)
			return this.#flush();
		this.#records.set(id, { ...work, resumes: previous?.resumes ?? 0 });
		this.#dirty = true;
		return this.#flush();
	}

	delete(id: string): Promise<void> {
		if (this.#records.delete(id)) this.#dirty = true;
		return this.#flush();
	}

	noteResume(id: string): Promise<void> {
		const previous = this.get(id);
		if (!previous) return Promise.resolve();
		this.#records.set(id, { ...previous, resumes: previous.resumes + 1 });
		this.#dirty = true;
		return this.#flush();
	}

	flush(): Promise<void> {
		return this.#flush();
	}

	#flush(): Promise<void> {
		if (!this.#dirty) return this.#queue;
		this.#dirty = false;
		const snapshot = JSON.stringify(Object.fromEntries(this.#records));
		const operation = this.#queue.then(async () => {
			await mkdir(dirname(this.path), { recursive: true });
			await writeFileAtomically(this.path, snapshot);
		});
		this.#queue = operation.catch(() => {
			this.#dirty = true;
		});
		return operation;
	}
}
