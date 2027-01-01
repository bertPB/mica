import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InterruptedWork } from "./interrupted-work.ts";

test("recovers from corruption and serializes changes without rewriting unchanged records", async () => {
	const dir = await mkdtemp(join(tmpdir(), "interrupted-work-"));
	try {
		const path = join(dir, "work.json");
		await writeFile(path, "{");
		const store = new InterruptedWork(path);
		await store.load();
		expect(store.entries()).toEqual([]);
		const work = { turn: true, queueParked: false, planning: false, helpers: [] };
		const helperWork = {
			turn: false,
			queueParked: true,
			planning: true,
			helpers: [{ id: "helper" }],
		};
		await Promise.all([
			store.set("one", work),
			store.noteResume("one"),
			store.set("one", helperWork),
			store.set("two", work),
			store.delete("two"),
		]);
		const reloaded = new InterruptedWork(path);
		await reloaded.load();
		expect(reloaded.entries()).toEqual([["one", { ...helperWork, resumes: 1 }]]);
		await writeFile(path, "unchanged");
		await reloaded.set("one", helperWork);
		expect(await readFile(path, "utf8")).toBe("unchanged");
		await reloaded.set("one", { ...helperWork, turn: true });
		await reloaded.set("one", { ...helperWork, turn: true, planning: false });
		await reloaded.load();
		expect(reloaded.get("one")).toEqual({ ...helperWork, turn: true, planning: false, resumes: 1 });
		await writeFile(path, JSON.stringify({ old: { helpers: [], resumes: 1 } }));
		await reloaded.load();
		expect(reloaded.get("old")).toEqual({ ...work, resumes: 1 });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
