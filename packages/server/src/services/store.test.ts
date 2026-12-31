import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServiceDefinitionStore } from "./store.ts";

const roots: string[] = [];

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("migrates legacy actions once and preserves their ids, names, and commands", async () => {
	const root = await mkdtemp(join(tmpdir(), "mica-services-"));
	roots.push(root);
	const project = join(root, "project");
	await mkdir(project);
	const key = createHash("sha256").update(project).digest("hex");
	const legacyPath = join(root, "mica", "actions", `${key}.json`);
	await mkdir(join(root, "mica", "actions"), { recursive: true });
	await Bun.write(
		legacyPath,
		JSON.stringify([
			{ id: "8c2f4c36-6f35-4fc8-b8ad-e4aa6468c8d7", name: "Web", command: "bun run dev" },
		]),
	);

	const store = new ServiceDefinitionStore(root);
	expect(await store.list(project)).toEqual([
		{ id: "8c2f4c36-6f35-4fc8-b8ad-e4aa6468c8d7", name: "Web", command: "bun run dev" },
	]);
	await Bun.write(legacyPath, "not-read-again");
	expect(await store.list(project)).toHaveLength(1);
});

test("migrates both raw and canonical cwd aliases for a symlinked project", async () => {
	const root = await mkdtemp(join(tmpdir(), "mica-services-"));
	roots.push(root);
	const project = join(root, "project");
	const alias = join(root, "project-link");
	await mkdir(project);
	await symlink(project, alias);
	const store = new ServiceDefinitionStore(root);
	const rawId = "8c2f4c36-6f35-4fc8-b8ad-e4aa6468c8d7";
	const canonicalId = "9d3f5d47-7050-4fc9-89be-f5bb7579d9e8";
	await mkdir(join(root, "mica", "actions"), { recursive: true });
	await Bun.write(
		store.legacyPathFor(alias),
		JSON.stringify([{ id: rawId, name: "Raw", command: "bun raw" }]),
	);
	await Bun.write(
		store.legacyPathFor(project),
		JSON.stringify([{ id: canonicalId, name: "Canonical", command: "bun canonical" }]),
	);

	expect(await store.list(alias)).toEqual([
		{ id: canonicalId, name: "Canonical", command: "bun canonical" },
		{ id: rawId, name: "Raw", command: "bun raw" },
	]);
	expect(await store.list(project)).toEqual([
		{ id: canonicalId, name: "Canonical", command: "bun canonical" },
		{ id: rawId, name: "Raw", command: "bun raw" },
	]);
	const lateId = "af4e6f58-8161-4fda-9acf-a6cc868aeaf9";
	await Bun.write(
		store.legacyPathFor(alias),
		JSON.stringify([
			{ id: rawId, name: "Raw", command: "bun raw" },
			{ id: lateId, name: "Late", command: "bun late" },
		]),
	);
	expect(await store.list(alias)).toEqual([
		{ id: canonicalId, name: "Canonical", command: "bun canonical" },
		{ id: rawId, name: "Raw", command: "bun raw" },
		{ id: lateId, name: "Late", command: "bun late" },
	]);
});

test("scans known session cwds only once with an unknown legacy hash", async () => {
	const root = await mkdtemp(join(tmpdir(), "mica-services-"));
	roots.push(root);
	const hash = createHash("sha256").update(join(root, "removed")).digest("hex");
	const legacyPath = join(root, "mica", "services", `${hash}.json`);
	await Bun.write(legacyPath, "[]");
	let scans = 0;
	const store = new ServiceDefinitionStore(root, async () => {
		scans++;
		return [];
	});
	await store.list(root);
	await store.list(root);
	expect(scans).toBe(1);
	expect(await Bun.file(legacyPath).text()).toBe("[]");
});

test("updates and deletes persistent definitions", async () => {
	const root = await mkdtemp(join(tmpdir(), "mica-services-"));
	roots.push(root);
	const project = join(root, "project");
	await mkdir(project);
	const store = new ServiceDefinitionStore(root);
	const saved = await store.save(project, { name: "Web", command: "bun run dev", cwd: "./" });
	expect(await store.save(project, { id: saved.id, name: "API", command: "bun run api" })).toEqual({
		id: saved.id,
		name: "API",
		command: "bun run api",
	});
	expect((await store.list(project))[0]?.name).toBe("API");
	await store.delete(project, saved.id);
	expect(await store.list(project)).toEqual([]);
	await expect(
		store.save(project, { name: "Escape", command: "echo", cwd: "../outside" }),
	).rejects.toThrow(/stay inside/);
	const outside = join(root, "outside");
	await mkdir(outside);
	await symlink(outside, join(project, "escape"));
	await expect(
		store.save(project, { name: "Symlink escape", command: "echo", cwd: "escape" }),
	).rejects.toThrow(/stay inside/);
});
