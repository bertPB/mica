import { expect, test } from "bun:test";
import type { HostToolRegistration } from "../agent/runner.ts";
import { format, powershellTool, resolvePath, withProjectFiles } from "./tools.ts";

const target = { kind: "pc", deviceId: "d", deviceName: "PC", cwd: "C:\\work\\app" } as const;

test("paths resolve on the PC, never to a share or the agent host", () => {
	const { cwd } = target;
	expect(resolvePath(cwd, "src/main.ts")).toBe("C:\\work\\app\\src\\main.ts");
	expect(resolvePath(cwd, "..\\other")).toBe("C:\\work\\other");
	expect(resolvePath(cwd, "D:/data/x.log")).toBe("D:\\data\\x.log");
	expect(resolvePath(cwd, "\\\\server\\share\\x")).toBeUndefined();
	expect(resolvePath(cwd, "")).toBeUndefined();
	expect(resolvePath(cwd, 3)).toBeUndefined();
});

test("a session on a PC reads and writes its project's files on the server", async () => {
	const calls: unknown[] = [];
	const tools = (where: string): HostToolRegistration[] =>
		["read", "write", "edit"].map((name) => ({
			name,
			description: name,
			parameters: {},
			execute: (params) => {
				calls.push([where, name, params]);
				return "";
			},
		}));
	const routed = withProjectFiles(tools("pc"), tools("server"), ["/p/results"]);
	const call = (name: string, params: Record<string, unknown>) =>
		routed.find((tool) => tool.name === name)?.execute(params, new AbortController().signal);
	await call("read", { path: "/p/results/a.md", offset: 5, limit: 10 });
	await call("write", { path: "/p/results/a.md", content: "x" });
	await call("read", { path: "/p/results/../project.json" });
	await call("write", { path: "C:\\app\\a.md", content: "x" });
	await call("edit", { path: "/p/results/a.md" });
	expect(calls).toEqual([
		["server", "read", { path: "/p/results/a.md:5+10" }],
		["server", "write", { path: "/p/results/a.md", content: "x" }],
		["pc", "read", { path: "/p/results/../project.json" }],
		["pc", "write", { path: "C:\\app\\a.md", content: "x" }],
		["pc", "edit", { path: "/p/results/a.md" }],
	]);
});

test("tail returns only the end, and a command runs without a description", async () => {
	const operations: unknown[] = [];
	const tool = powershellTool("Run it.", {}, () => ({
		cwd: target.cwd,
		run: async (operation) => {
			operations.push(operation);
			const output = "one\r\ntwo\r\nthree\r\n";
			return { status: "ok", op: "shell", exitCode: 0, output, truncated: false, durationMs: 100 };
		},
	}));
	const run = (params: object) => tool.execute(params, new AbortController().signal);
	expect(await run({ command: "x", description: "Trying it", tail: 2 })).toEqual({
		output: "[earlier output dropped]\ntwo\r\nthree\n\n(exit code 0, 0.1s)",
		isError: false,
	});
	const whole = { output: "one\r\ntwo\r\nthree\r\n\n\n(exit code 0, 0.1s)", isError: false };
	expect(await run({ command: "x", tail: 3 })).toEqual(whole);
	expect(await run({ command: "x" })).toEqual(whole);
	expect(operations[0]).toEqual({ op: "shell", command: "x", cwd: target.cwd, timeoutMs: 600_000 });
});

test("a failing command is an error that still shows its output and exit code", () => {
	expect(
		format({
			status: "ok",
			op: "shell",
			exitCode: 1,
			output: "npm ERR!",
			truncated: true,
			durationMs: 2_400,
		}),
	).toEqual({ output: "[earlier output dropped]\nnpm ERR!\n\n(exit code 1, 2.4s)", isError: true });
});
