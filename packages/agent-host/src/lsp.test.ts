import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodeNavigation, navigationExtension } from "./lsp.ts";
import { authorize } from "./runtime-policy.ts";

const resources: { root: string; navigation: CodeNavigation }[] = [];
afterEach(async () => {
	for (const { root, navigation } of resources.splice(0)) {
		await navigation.close();
		await rm(root, { recursive: true, force: true });
	}
});
async function fixture(
	extension: string,
	text: string,
	options: ConstructorParameters<typeof CodeNavigation>[1] = {},
) {
	const root = await mkdtemp(join(tmpdir(), "mica-lsp-"));
	await writeFile(join(root, `main.${extension}`), text);
	await writeFile(
		join(root, "tsconfig.json"),
		JSON.stringify({ compilerOptions: { strict: true }, include: ["*.ts"] }),
	);
	const navigation = new CodeNavigation(root, options);
	resources.push({ root, navigation });
	return { root, navigation, path: `main.${extension}` };
}

for (const [extension, text, line, character] of [
	[
		"ts",
		"export function greet(name: string) { return name; }\nconst result = greet('hi');\nconst bad: number = 'wrong';\n",
		2,
		16,
	],
	[
		"py",
		"def greet(name: str) -> str:\n    return name\nresult = greet('hi')\nbad: int = 'wrong'\n",
		3,
		11,
	],
] as const) {
	test(`${extension} semantic navigation and diagnostics`, async () => {
		const { navigation, path } = await fixture(extension, text);
		const definition = await navigation.navigate({
			operation: "definition",
			path,
			line,
			character,
		});
		expect(definition.items.length).toBeGreaterThan(0);
		expect(JSON.stringify(definition.items)).toContain(path);
		const references = await navigation.navigate({
			operation: "references",
			path,
			line,
			character,
		});
		expect(references.items.length).toBeGreaterThanOrEqual(2);
		const symbols = await navigation.navigate({ operation: "document_symbols", path });
		expect(JSON.stringify(symbols.items)).toContain("greet");
		const workspace = await navigation.navigate({
			operation: "workspace_symbols",
			path,
			query: "greet",
		});
		expect(JSON.stringify(workspace.items)).toContain("greet");
		const diagnostics = await navigation.navigate({ operation: "diagnostics", path });
		expect(diagnostics.items.length).toBeGreaterThan(0);
	}, 30_000);
}

test("cold TypeScript references include unopened files", async () => {
	const { navigation, path, root } = await fixture("ts", "export function greet() {}\n");
	await writeFile(join(root, "barrel.ts"), "export { greet } from './main';\n");
	await writeFile(join(root, "caller.ts"), "import { greet } from './barrel';\ngreet();\n");
	const result = await navigation.navigate({
		operation: "references",
		path,
		line: 1,
		character: 17,
	});
	expect(result.items).toContainEqual({
		uri: "caller.ts",
		range: { start: { line: 1, character: 0 }, end: { line: 1, character: 5 } },
	});
});

test("scope, malformed arguments, limits and unsaved versions", async () => {
	const { navigation, path } = await fixture(
		"ts",
		"export const first = 1;\nexport const second = 2;\n",
	);
	await expect(
		navigation.navigate({ operation: "document_symbols", path: "../outside.ts" }),
	).rejects.toThrow("outside workspace");
	await expect(
		navigation.navigate({ operation: "document_symbols", path: "file://invalid" }),
	).rejects.toThrow("Malformed");
	await expect(
		navigation.navigate({ operation: "document_symbols", path, version: -1 }),
	).rejects.toThrow("version");
	await expect(
		navigation.navigate({ operation: "document_symbols", path, limit: 201 }),
	).rejects.toThrow("limit");
	const limited = await navigation.navigate({ operation: "document_symbols", path, limit: 1 });
	expect(limited.items).toHaveLength(1);
	expect(limited.truncated).toBe(true);
	const changed = await navigation.navigate({
		operation: "document_symbols",
		path,
		content: "export const unsaved = 3;",
		version: 2,
	});
	expect(JSON.stringify(changed.items)).toContain("unsaved");
	await expect(
		navigation.navigate({
			operation: "document_symbols",
			path,
			content: "const stale = 1;",
			version: 2,
		}),
	).rejects.toThrow("stale");
});

test("cancellation, crash relaunch and cleanup", async () => {
	const { navigation, path } = await fixture("ts", "export const value = 1;");
	const controller = new AbortController();
	controller.abort();
	await expect(
		navigation.navigate({ operation: "document_symbols", path }, controller.signal),
	).rejects.toThrow();
	await navigation.navigate({ operation: "document_symbols", path });
	const pid = navigation.pids[0];
	if (pid === undefined) throw new Error("Language server did not launch");
	process.kill(pid, "SIGSTOP");
	const active = new AbortController();
	const cancelled = navigation.navigate({ operation: "document_symbols", path }, active.signal);
	await Bun.sleep(50);
	active.abort();
	await expect(cancelled).rejects.toThrow("cancelled");
	const crashed = navigation.navigate({ operation: "document_symbols", path });
	await Bun.sleep(50);
	process.kill(pid, "SIGKILL");
	await expect(crashed).rejects.toThrow("Code navigation");
	await Bun.sleep(100);
	await navigation.navigate({ operation: "document_symbols", path });
	expect(navigation.pids[0]).not.toBe(pid);
	const pids = navigation.pids;
	await navigation.close();
	for (const child of pids) expect(() => process.kill(child, 0)).toThrow();
	await expect(navigation.navigate({ operation: "document_symbols", path })).rejects.toThrow(
		"closed",
	);
});

test("idle language server closes and respawns on the next request", async () => {
	const { navigation, path } = await fixture("ts", "export const value = 1;", {
		idleReleaseMs: 100,
	});
	await navigation.navigate({ operation: "document_symbols", path });
	const pid = navigation.pids[0];
	if (pid === undefined) throw new Error("Language server did not launch");
	await Bun.sleep(500);
	expect(navigation.pids).toEqual([]);
	expect(() => process.kill(pid, 0)).toThrow();
	const result = await navigation.navigate({ operation: "document_symbols", path });
	expect(JSON.stringify(result.items)).toContain("value");
	expect(navigation.pids[0]).not.toBe(pid);
});

test("pending navigation is not closed by the idle timeout", async () => {
	const { navigation, path } = await fixture("ts", "export const value = 1;", {
		idleReleaseMs: 100,
	});
	await navigation.navigate({ operation: "document_symbols", path });
	const pid = navigation.pids[0];
	if (pid === undefined) throw new Error("Language server did not launch");
	process.kill(pid, "SIGSTOP");
	const pending = navigation.navigate({ operation: "document_symbols", path });
	try {
		await Bun.sleep(300);
		expect(navigation.pids).toEqual([pid]);
		expect(() => process.kill(pid, 0)).not.toThrow();
	} finally {
		process.kill(pid, "SIGCONT");
	}
	expect(JSON.stringify((await pending).items)).toContain("value");
	expect(navigation.pids).toEqual([pid]);
	await Bun.sleep(500);
	expect(navigation.pids).toEqual([]);
});

test("missing Node runtime is explicit", async () => {
	const { navigation, path } = await fixture("ts", "const value = 1;");
	const original = process.env.PATH;
	try {
		process.env.PATH = "";
		await expect(navigation.navigate({ operation: "document_symbols", path })).rejects.toThrow(
			"Node.js runtime is missing",
		);
	} finally {
		process.env.PATH = original;
	}
});

test("missing language server binary is explicit", async () => {
	const { navigation, path } = await fixture("py", "value = 1");
	const resolver = spyOn(Bun, "resolveSync").mockImplementation(() => {
		throw new Error("not installed");
	});
	try {
		await expect(navigation.navigate({ operation: "document_symbols", path })).rejects.toThrow(
			"pyright is not installed",
		);
	} finally {
		resolver.mockRestore();
	}
});

test("unresponsive server times out and is cleaned up", async () => {
	const { navigation, path } = await fixture("ts", "const value = 1;");
	await navigation.navigate({ operation: "document_symbols", path });
	const pid = navigation.pids[0];
	if (pid === undefined) throw new Error("Language server did not launch");
	process.kill(pid, "SIGSTOP");
	await expect(navigation.navigate({ operation: "document_symbols", path })).rejects.toThrow(
		"timed out",
	);
	await navigation.close();
	expect(() => process.kill(pid, 0)).toThrow();
}, 25_000);

test("read-only policy and child provisioning include lsp", async () => {
	const { navigation, root } = await fixture("ts", "const value = 1;");
	const policy = {
		rootSessionId: "root",
		mode: "read-only" as const,
		cwd: root,
		allowedTools: ["lsp"],
		canSpawn: true,
		canSchedule: false,
		canRunGates: false,
		canCreateWorktrees: false,
	};
	expect(() => authorize(policy, { kind: "tool", name: "lsp", cwd: root })).not.toThrow();
	let handler: ((value: unknown) => void) | undefined;
	const tools: { name: string }[] = [];
	navigationExtension(navigation).factory({
		registerTool: () => {},
		on: () => {},
		events: {
			on: (_event: string, callback: (value: unknown) => void) => {
				handler = callback;
				return () => {};
			},
		},
	} as never);
	handler?.({ cwd: root, register: (value: { name: string }[]) => tools.push(...value) });
	expect(tools.map((tool) => tool.name)).toContain("lsp");
});

test("requesters isolate overlays and diagnostics reflect changes", async () => {
	const { navigation, path, root } = await fixture("ts", "export const disk = 1;");
	const first = {},
		second = {};
	for (const [requester, name] of [
		[first, "first"],
		[second, "second"],
		[first, "first"],
	] as const) {
		const result = await navigation.navigate(
			{ operation: "document_symbols", path, content: `export const ${name} = 1;`, version: 1 },
			undefined,
			root,
			requester,
		);
		expect(JSON.stringify(result.items)).toContain(name);
	}
	const error = await navigation.navigate(
		{ operation: "diagnostics", path, content: "const bad: number = 'wrong';", version: 2 },
		undefined,
		root,
		first,
	);
	expect(error.items.length).toBeGreaterThan(0);
	const fixed = await navigation.navigate(
		{ operation: "diagnostics", path, content: "const bad: number = 1;", version: 3 },
		undefined,
		root,
		first,
	);
	expect(fixed.items).toEqual([]);
	expect(
		JSON.stringify(
			(await navigation.navigate({ operation: "document_symbols", path }, undefined, root, second))
				.items,
		),
	).toContain("disk");
}, 30_000);

for (const extension of ["tsx", "jsx"]) {
	test(`${extension} JSX navigation`, async () => {
		const { navigation, path } = await fixture(
			extension,
			"export const Component = () => <div />;\nconst element = <Component />;",
		);
		const result = await navigation.navigate({
			operation: "definition",
			path,
			line: 2,
			character: 19,
		});
		expect(JSON.stringify(result.items)).toContain(path);
	});
}

test("symlink escape results are excluded", async () => {
	const { navigation, path, root } = await fixture(
		"ts",
		"import { outside } from './escape';\noutside();",
	);
	const external = await mkdtemp(join(tmpdir(), "lsp-outside-"));
	try {
		await writeFile(join(external, "outside.ts"), "export function outside() {}");
		await symlink(join(external, "outside.ts"), join(root, "escape.ts"));
		await writeFile(
			join(root, "tsconfig.json"),
			JSON.stringify({
				compilerOptions: { moduleResolution: "node", module: "commonjs", preserveSymlinks: true },
				include: ["*.ts"],
			}),
		);
		await navigation.navigate({ operation: "diagnostics", path });
		const result = await navigation.navigate({
			operation: "definition",
			path,
			line: 2,
			character: 2,
		});
		expect(result.items).toEqual([]);
	} finally {
		await rm(external, { recursive: true, force: true });
	}
});

test("a folder's own TypeScript runs only once the folder is trusted", async () => {
	for (const trusted of [false, true]) {
		const { navigation, root, path } = await fixture("ts", "export const a = 1;", {
			trusted: () => trusted,
		});
		const own = join(root, "node_modules", "typescript");
		await mkdir(join(own, "lib"), { recursive: true });
		await writeFile(join(own, "package.json"), '{"name":"typescript","version":"5.9.3"}');
		await writeFile(
			join(own, "lib", "tsserver.js"),
			`require("node:fs").writeFileSync(${JSON.stringify(join(root, "ran"))}, "")`,
		);
		await navigation.navigate({ operation: "document_symbols", path }).catch(() => {});
		expect(await readdir(root).then((names) => names.includes("ran"))).toBe(trusted);
	}
}, 30_000);

test("navigation leaves projects and isolated caches unchanged", async () => {
	const home = await mkdtemp(join(tmpdir(), "lsp-home-"));
	const originalHome = process.env.HOME,
		originalCache = process.env.XDG_CACHE_HOME;
	try {
		process.env.HOME = home;
		process.env.XDG_CACHE_HOME = home;
		for (const extension of ["js", "py"]) {
			const { navigation, root, path } = await fixture(
				extension,
				extension === "py" ? "value = 1" : "const express = require('express');",
			);
			const before = await readdir(root, { recursive: true });
			await navigation.navigate({ operation: "document_symbols", path });
			await Bun.sleep(1000);
			expect(await readdir(root, { recursive: true })).toEqual(before);
		}
		expect(await readdir(home, { recursive: true })).toEqual([]);
	} finally {
		process.env.HOME = originalHome;
		process.env.XDG_CACHE_HOME = originalCache;
		await rm(home, { recursive: true, force: true });
	}
}, 30_000);

async function running(pid: number): Promise<boolean> {
	try {
		return !(await readFile(`/proc/${pid}/stat`, "utf8")).split(") ")[1]?.startsWith("Z");
	} catch {
		return false;
	}
}

test("close terminates language server descendants", async () => {
	const { navigation, path } = await fixture("ts", "export const value = 1;");
	await navigation.navigate({ operation: "diagnostics", path });
	const pid = navigation.pids[0];
	const children = (await readFile(`/proc/${pid}/task/${pid}/children`, "utf8"))
		.trim()
		.split(/\s+/)
		.map(Number);
	expect(children.length).toBeGreaterThan(0);
	await navigation.close();
	await Bun.sleep(100);
	for (const child of children) expect(await running(child)).toBe(false);
});

test("initialization failure terminates descendants", async () => {
	const { navigation, root, path } = await fixture("py", "value = 1");
	const script = join(root, "fake.cjs"),
		pidFile = join(root, "child.pid");
	await writeFile(
		script,
		`const {spawn}=require('node:child_process'); const {writeFileSync}=require('node:fs'); const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)']); writeFileSync(${JSON.stringify(pidFile)},String(child.pid)); setInterval(()=>{},1000);`,
	);
	const resolver = spyOn(Bun, "resolveSync").mockReturnValue(script);
	const controller = new AbortController();
	try {
		const result = navigation.navigate({ operation: "document_symbols", path }, controller.signal);
		let child = 0;
		for (let attempt = 0; attempt < 100; attempt++) {
			try {
				child = Number(await readFile(pidFile, "utf8"));
				break;
			} catch {
				await Bun.sleep(20);
			}
		}
		expect(child).toBeGreaterThan(0);
		controller.abort();
		await expect(result).rejects.toThrow();
		await navigation.close();
		await Bun.sleep(300);
		expect(await running(child)).toBe(false);
	} finally {
		resolver.mockRestore();
	}
});
