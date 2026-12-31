import { describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiFetchHandler, runUiCommand, type UiCommandDependencies } from "./serve.ts";

async function buildRoot(): Promise<string> {
	const root = join(tmpdir(), `mica-ui-${crypto.randomUUID()}`);
	await mkdir(join(root, "assets"), { recursive: true });
	await writeFile(join(root, "index.html"), "<html>app</html>");
	await writeFile(join(root, "assets", "app.js"), "console.log(1)");
	return root;
}

describe("createUiFetchHandler", () => {
	test("serves GET, bodyless HEAD, and refuses other methods", async () => {
		const root = await buildRoot();
		try {
			const fetch = createUiFetchHandler(root);
			const get = await fetch(new Request("http://localhost/assets/app.js"));
			expect(get.status).toBe(200);
			expect(await get.text()).toBe("console.log(1)");

			const head = await fetch(new Request("http://localhost/", { method: "HEAD" }));
			expect(head.status).toBe(200);
			expect(head.body).toBeNull();
			expect(head.headers.get("Cache-Control")).toBe("no-cache");

			const post = await fetch(new Request("http://localhost/", { method: "POST" }));
			expect(post.status).toBe(405);
			expect(post.headers.get("Allow")).toBe("GET, HEAD");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

describe("runUiCommand", () => {
	test("returns help and version without checking the build or starting", async () => {
		let starts = 0;
		const output: string[] = [];
		const dependencies: UiCommandDependencies = {
			uiRoot: "/does-not-exist",
			start: () => {
				starts += 1;
				return { port: 30142, stop: async () => undefined };
			},
			open: () => undefined,
			stdout: (line) => output.push(line),
			stderr: (line) => output.push(line),
		};

		expect(await runUiCommand(["--help"], dependencies)).toBe(0);
		expect(await runUiCommand(["--version"], dependencies)).toBe(0);
		expect(starts).toBe(0);
		expect(output.join("\n")).toContain("mica-ui");
	});

	test("refuses a missing build before starting", async () => {
		let starts = 0;
		const errors: string[] = [];
		const dependencies: UiCommandDependencies = {
			uiRoot: "/does-not-exist",
			start: () => {
				starts += 1;
				return { port: 30142, stop: async () => undefined };
			},
			open: () => undefined,
			stdout: () => undefined,
			stderr: (line) => errors.push(line),
		};

		expect(await runUiCommand([], dependencies)).toBe(1);
		expect(starts).toBe(0);
		expect(errors[0]).toContain("has not been built");
	});

	test("starts with the parsed options and opens the bound URL", async () => {
		const root = await buildRoot();
		try {
			let started: { hostname: string; port: number } | undefined;
			let opened: string | undefined;
			let stopped = false;
			const dependencies: UiCommandDependencies = {
				uiRoot: root,
				start: (options) => {
					started = { hostname: options.hostname, port: options.port };
					return {
						port: 30421,
						stop: async () => {
							stopped = true;
						},
					};
				},
				open: (url) => {
					opened = url;
				},
				stdout: () => undefined,
				stderr: () => undefined,
			};

			expect(await runUiCommand(["--hostname", "::1", "--port", "0", "--open"], dependencies)).toBe(
				0,
			);
			expect(started).toEqual({ hostname: "::1", port: 0 });
			expect(opened).toBe("http://[::1]:30421");
			process.emit("SIGINT");
			await Promise.resolve();
			expect(stopped).toBe(true);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});
