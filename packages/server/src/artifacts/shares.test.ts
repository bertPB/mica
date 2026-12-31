import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactShareSchema } from "@mica/protocol";
import { ARTIFACT_CSP } from "./render.ts";
import { ArtifactShares, MAX_PAGES, PAGE_LIFETIME_MS } from "./shares.ts";
import { ArtifactStore } from "./store.ts";

const roots: string[] = [];
afterEach(async () => {
	setSystemTime();
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture() {
	const root = await mkdtemp(join(tmpdir(), "artifact-shares-"));
	roots.push(root);
	const live = new Set(["root", "other"]);
	const artifacts = new ArtifactStore(async (sessionId) => {
		if (!live.has(sessionId)) throw new Error("session not found");
		return join(root, sessionId);
	});
	const directory = join(root, "shares");
	return { root, live, artifacts, directory, shares: new ArtifactShares(directory, artifacts) };
}

test("shares freeze built documents, persist through restart, and revoke by owner", async () => {
	const { artifacts, directory, shares } = await fixture();
	const artifact = await artifacts.create("root", {
		title: "Demo",
		type: "html",
		variations: [{ name: "First", source: "<h1>Original</h1>" }],
	});
	const share = await shares.create("root", artifact.manifest.id, 1);
	expect(ArtifactShareSchema.parse(share)).toEqual(share);
	expect(Buffer.from(share.token, "base64url")).toHaveLength(32);
	await artifacts.rewrite("root", artifact.manifest.id, [
		{ name: "First", source: "<h1>Changed</h1>" },
	]);
	const restarted = new ArtifactShares(directory, artifacts);
	expect(await restarted.list("root")).toEqual([share]);
	expect(await restarted.list("other")).toEqual([]);
	const response = await restarted.serve(share.token);
	const original = artifact.variations[0];
	if (!original) throw new Error("missing original variation");
	expect(await response.text()).toBe(original.document);
	expect(response.headers.get("content-security-policy")).toBe(
		`${ARTIFACT_CSP}; sandbox allow-scripts allow-popups allow-forms allow-modals`,
	);
	expect(response.headers.get("x-content-type-options")).toBe("nosniff");
	expect(response.headers.get("referrer-policy")).toBe("no-referrer");
	expect(response.headers.get("cache-control")).toBe("no-store");
	await expect(restarted.revoke("other", share.token)).rejects.toThrow("share not found");
	expect((await restarted.serve(share.token)).status).toBe(200);
	await restarted.revoke("root", share.token);
	expect((await restarted.serve(share.token)).status).toBe(404);
	expect((await new ArtifactShares(directory, artifacts).serve(share.token)).status).toBe(404);
});

test("a private page is unlisted, only in memory, isolated, and expires", async () => {
	const { artifacts, directory, shares } = await fixture();
	const { manifest, variations } = await artifacts.create("root", {
		title: "Demo",
		type: "html",
		variations: [
			{ name: "One", source: "one" },
			{ name: "Two", source: "two" },
		],
	});
	await artifacts.rewrite("root", manifest.id, [{ name: "One", source: "newer" }]);
	await expect(shares.openPage("other", manifest.id, 1)).rejects.toThrow();
	await expect(shares.openPage("root", manifest.id, 3)).rejects.toThrow();
	const token = await shares.openPage("root", manifest.id, 1);
	expect(Buffer.from(token, "base64url")).toHaveLength(32);
	expect(await shares.list("root")).toEqual([]);
	expect(await readdir(directory)).toEqual([]);

	const viewer = await (await shares.serve(token, undefined, 1)).text();
	expect(viewer).toContain(`src="/s/${token}/1"`);
	expect(viewer).toContain("<span>v1</span>");
	const framed = await shares.serve(token, 1);
	expect(await framed.text()).toBe(variations[1]?.document ?? "");
	expect(framed.headers.get("content-security-policy")).toBe(
		`${ARTIFACT_CSP}; sandbox allow-scripts allow-popups allow-forms allow-modals`,
	);
	expect(framed.headers.get("referrer-policy")).toBe("no-referrer");
	expect(framed.headers.get("cache-control")).toBe("no-store");

	await expect(shares.revoke("root", token)).rejects.toThrow("share not found");
	expect((await new ArtifactShares(directory, artifacts).serve(token)).status).toBe(404);
	const now = Date.now();
	setSystemTime(now + PAGE_LIFETIME_MS - 1000);
	expect((await shares.serve(token)).status).toBe(200);
	setSystemTime(now + PAGE_LIFETIME_MS + 1000);
	expect((await shares.serve(token)).status).toBe(404);
});

test("private pages follow their artifact, end with it, and make room by dropping the oldest", async () => {
	const { artifacts, shares } = await fixture();
	const { manifest } = await artifacts.create("root", {
		title: "Demo",
		type: "html",
		variations: [{ name: "One", source: "one" }],
	});
	const first = await shares.openPage("root", manifest.id, 1);
	await shares.move("root", "other", await artifacts.move("root", "root", "other"));
	expect((await shares.serve(first)).status).toBe(200);
	const second = await shares.openPage("other", manifest.id, 1);
	for (let count = 2; count <= MAX_PAGES; count++) await shares.openPage("other", manifest.id, 1);
	expect((await shares.serve(first)).status).toBe(404);
	expect((await shares.serve(second)).status).toBe(200);
	const share = await shares.create("other", manifest.id, 1);
	await shares.forgetArtifact("other", manifest.id);
	for (const token of [second, share.token]) expect((await shares.serve(token)).status).toBe(404);
});

test("multiple variations use an escaped static index and bounded integer lookup", async () => {
	const { artifacts, shares } = await fixture();
	const artifact = await artifacts.create("root", {
		title: "Demo",
		type: "html",
		variations: [
			{ name: "<script>bad</script>", source: "one" },
			{ name: "Two", source: "two" },
		],
	});
	const share = await shares.create("root", artifact.manifest.id, 1);
	const index = await shares.serve(share.token);
	const html = await index.text();
	expect(html).toContain(`src="/s/${share.token}/0"`);
	expect(html).toContain(`href="/s/${share.token}?v=1"`);
	expect(html).toContain("&lt;script&gt;bad&lt;/script&gt;");
	expect(html).not.toContain("<script>bad</script>");
	expect(html).toContain('sandbox="allow-scripts allow-popups allow-forms allow-modals"');
	const policy = index.headers.get("content-security-policy");
	expect(policy).toContain("default-src 'none'");
	expect(policy).not.toContain("script-src");
	expect(policy).toContain("frame-src 'self'");
	const selected = await (await shares.serve(share.token, undefined, 1)).text();
	expect(selected).toContain(`src="/s/${share.token}/1"`);
	expect(selected).toContain(`href="/s/${share.token}?v=1" aria-current="page"`);
	expect((await shares.serve(share.token, undefined, 2)).status).toBe(404);
	const second = artifact.variations[1];
	if (!second) throw new Error("missing second variation");
	expect(await (await shares.serve(share.token, 1)).text()).toBe(second.document);
	for (const index of [-1, 2, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
		expect((await shares.serve(share.token, index)).status).toBe(404);
	for (const token of ["../index.json", "__proto__", "constructor", "x".repeat(43)])
		expect((await shares.serve(token)).status).toBe(404);
});

test("serialized create and session cleanup leave other sessions accessible", async () => {
	const { artifacts, shares, directory } = await fixture();
	const rootArtifact = await artifacts.create("root", {
		title: "Root",
		type: "html",
		variations: [{ name: "One", source: "root" }],
	});
	const otherArtifact = await artifacts.create("other", {
		title: "Other",
		type: "html",
		variations: [{ name: "One", source: "other" }],
	});
	const creates = Array.from({ length: 4 }, () =>
		shares.create("root", rootArtifact.manifest.id, 1),
	);
	const forgetting = shares.forgetSession("root");
	const [created, other] = await Promise.all([
		Promise.all(creates),
		shares.create("other", otherArtifact.manifest.id, 1),
	]);
	await forgetting;
	expect(await shares.list("root")).toEqual([]);
	for (const share of created) expect((await shares.serve(share.token)).status).toBe(404);
	expect((await shares.serve(other.token)).status).toBe(200);
	expect(Object.keys(JSON.parse(await readFile(join(directory, "index.json"), "utf8")))).toEqual([
		other.token,
	]);
});

test("forgetting one artifact drops its links and stored copies only", async () => {
	const { artifacts, shares, directory } = await fixture();
	const make = async (owner: string) => {
		const { manifest } = await artifacts.create(owner, {
			title: "Demo",
			type: "html",
			variations: [{ name: "One", source: "one" }],
		});
		return manifest.id;
	};
	const [first, second, foreign] = [await make("root"), await make("root"), await make("other")];
	await shares.create("root", first, 1);
	await shares.create("root", first, 1);
	const kept = [await shares.create("root", second, 1), await shares.create("other", foreign, 1)];
	await shares.forgetArtifact("other", first);
	expect(await shares.list("root")).toHaveLength(3);
	await shares.forgetArtifact("root", first);
	expect((await readdir(directory)).sort()).toEqual(
		["index.json", ...kept.map(({ token }) => token)].sort(),
	);
	for (const { token } of kept) expect((await shares.serve(token)).status).toBe(200);
});

test("a deleted session is inaccessible even if its share cleanup failed", async () => {
	const { artifacts, shares, live } = await fixture();
	const artifact = await artifacts.create("root", {
		title: "Root",
		type: "html",
		variations: [{ name: "One", source: "root" }],
	});
	const share = await shares.create("root", artifact.manifest.id, 1);
	live.delete("root");
	expect((await shares.serve(share.token)).status).toBe(404);
});

test("links follow their artifacts to another owner, also when a move is repeated", async () => {
	const { root, artifacts, shares } = await fixture();
	const make = (title: string) =>
		artifacts.create("root", {
			title,
			type: "html",
			variations: [{ name: "One", source: title }],
		});
	const last = await make("Last");
	await Bun.sleep(2);
	const first = await make("First");
	const share = await shares.create("root", first.manifest.id, 1);
	// A file where the directory should go fails the second copy, after the newest was moved.
	const blocked = join(root, "other", "artifacts", last.manifest.id);
	await Bun.write(blocked, "");
	await expect(artifacts.move("root", "root", "other")).rejects.toThrow();
	expect((await artifacts.list("other")).map(({ id }) => id)).toEqual([first.manifest.id]);

	await rm(blocked);
	await shares.move("root", "other", await artifacts.move("root", "root", "other"));
	expect(await artifacts.list("root")).toEqual([]);
	expect(await artifacts.list("other")).toHaveLength(2);
	expect(await shares.list("other")).toEqual([share]);
	expect((await shares.serve(share.token)).status).toBe(200);
});

test("failed atomic index writes do not publish or revoke a share", async () => {
	const { artifacts, shares, directory } = await fixture();
	const artifact = await artifacts.create("root", {
		title: "Root",
		type: "html",
		variations: [{ name: "One", source: "root" }],
	});
	const share = await shares.create("root", artifact.manifest.id, 1);
	await rm(join(directory, "index.json"));
	await mkdir(join(directory, "index.json"));
	await expect(shares.revoke("root", share.token)).rejects.toThrow();
	expect((await shares.serve(share.token)).status).toBe(200);
	await expect(shares.create("root", artifact.manifest.id, 1)).rejects.toThrow();
	expect(await shares.list("root")).toEqual([share]);
	await rm(join(directory, "index.json"), { recursive: true });
	await writeFile(
		join(directory, "index.json"),
		JSON.stringify({ [share.token]: { ...share, sessionId: "root", names: ["One"] } }),
	);
	await shares.revoke("root", share.token);
	expect((await shares.serve(share.token)).status).toBe(404);
});
