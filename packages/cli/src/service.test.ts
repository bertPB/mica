import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateInUse } from "@mica/server";
import { installedRelease } from "./installation.ts";
import { portForAccount, startProblem } from "./service.ts";
import { accountAt, serveStartPage } from "./start-page.ts";

const folder = mkdtempSync(join(tmpdir(), "mica-service-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

test("only the package of a release has a release", () => {
	const manifest = (content: object) =>
		writeFileSync(join(folder, "manifest.json"), JSON.stringify(content));
	const deb = { releases: "https://example.com/releases", file: "mica.deb" };
	expect(installedRelease(folder)).toBeUndefined();
	manifest({ version: "1.2.3", base: 1 });
	expect(installedRelease(folder)).toBeUndefined();
	manifest({ version: "0.0.0", deb });
	expect(installedRelease(folder)).toBeUndefined();
	manifest({ version: "1.2.3", deb });
	expect(installedRelease(folder)).toEqual({ version: "1.2.3", ...deb });
});

test("accounts do not share an address, and nobody gets the one of mica-ui", () => {
	const ports = [1000, 0, 1001, 1002].map(portForAccount);
	expect(ports).toEqual([30_141, 30_143, 31_144, 31_145]);
	expect(portForAccount(2_599)).toBeLessThan(32_768);
});

describe("what systemd starts, with the environment of the user's shell", () => {
	/** What a program sees that the server starts. */
	const ask = async (script: string) => {
		const shell = join(folder, "shell");
		writeFileSync(shell, `#!/bin/bash\n${script}\n`);
		chmodSync(shell, 0o755);
		const program = join(folder, "program.ts");
		writeFileSync(
			program,
			`const { systemdNotifier } = await import(${JSON.stringify(join(import.meta.dir, "service.ts"))});
			if (!(await systemdNotifier())) throw new Error("no notifier");
			const child = Bun.spawnSync([process.execPath, "-e", "await Bun.write(Bun.stdout, JSON.stringify(process.env))"]);
			await Bun.write(Bun.stdout, child.stdout);`,
		);
		const child = Bun.spawn(
			["/bin/sh", "-c", `SYSTEMD_EXEC_PID=$$ exec "${process.execPath}" "${program}"`],
			{
				env: {
					...process.env,
					PATH: "/usr/bin:/bin",
					SHELL: shell,
					FROM_SYSTEMD: "kept",
					NOTIFY_SOCKET: "/run/systemd",
				},
				stdout: "pipe",
			},
		);
		return JSON.parse(await new Response(child.stdout).text());
	};

	test("is taken over, whatever else the shell prints", async () => {
		const env = await ask(
			'echo welcome; export PATH="$HOME/tools:$PATH" TWO=$\'a\\nb=c\'; cd /; sleep 30 & eval "$2"; echo bye',
		);
		expect(env.PATH).toBe(
			`${process.env.HOME}/tools:/usr/bin:/bin:${process.execPath.replace(/\/[^/]+$/, "")}`,
		);
		expect(env.TWO).toBe("a\nb=c");
		expect(env.FROM_SYSTEMD).toBe("kept");
		expect(env.NOTIFY_SOCKET).toBeUndefined();
		expect(env.PWD).toBe(process.env.PWD);
	}, 20_000);

	test("changes nothing when the shell does not answer", async () => {
		const env = await ask("exec false");
		expect(env.PATH).toStartWith("/usr/bin:/bin:");
	}, 20_000);
});

describe("why it did not start", () => {
	const taken = Object.assign(new Error("in use"), { code: "EADDRINUSE" });

	test("tells another mica from another program", async () => {
		let answer: object = { ok: true, protocolVersion: 44 };
		const server = Bun.serve({ port: 0, fetch: () => Response.json(answer) });
		const port = server.port ?? 0;
		expect(await startProblem(taken, port)).toContain("Another mica already runs at");
		answer = { ok: true };
		expect(await startProblem(taken, port)).toContain(`Port ${port} is used by another program`);
		server.stop(true);
	});

	test("says what a person can change, and nothing about other failures", async () => {
		expect(await startProblem(new StateInUse("/home/ada/.mica/server"), 1)).toContain(
			"/home/ada/.mica/server",
		);
		expect(
			await startProblem(new Error("Unsupported mica auth database schema version: 9"), 1),
		).toContain("newer version");
		expect(await startProblem(new Error("disk on fire"), 1)).toBeUndefined();
	});
});

describe("the page before mica", () => {
	test("waits for the start and then hands over the code", async () => {
		const started = Promise.withResolvers<{ address: () => string }>();
		const { url, shown } = serveStartPage(started.promise);
		expect(await (await fetch(url)).text()).toContain("Starting mica");
		started.resolve({ address: () => "http://127.0.0.1:1/#pair=CODE" });
		await Bun.sleep(0);
		const response = await fetch(url, { redirect: "manual" });
		expect(response.headers.get("location")).toBe("http://127.0.0.1:1/#pair=CODE");
		await shown;
	});

	test("shows what is wrong as text", async () => {
		const { url } = serveStartPage(
			Promise.resolve({ problem: { message: "port <30141>", log: "a & b" } }),
		);
		await Bun.sleep(0);
		const text = await (await fetch(url)).text();
		expect(text).toContain("port &#60;30141&#62;");
		expect(text).toContain("a &#38; b");
	});

	test("answers only under its own address", async () => {
		const { url } = serveStartPage(Promise.resolve({ address: () => "http://127.0.0.1:1/#x" }));
		await Bun.sleep(0);
		const response = await fetch(url, {
			headers: { host: `evil.example:${new URL(url).port}` },
			redirect: "manual",
		});
		expect(response.status).toBe(403);
	});

	test("knows the account at the other end", async () => {
		const seen = Promise.withResolvers<{ address: string; port: number } | null>();
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, self) {
				seen.resolve(self.requestIP(request));
				return new Response();
			},
		});
		await fetch(server.url);
		const client = await seen.promise;
		if (!client) throw new Error("no client");
		const here = { address: "127.0.0.1", port: server.port ?? 0 };
		expect(accountAt(client, here)).toBe(process.getuid?.());
		expect(accountAt({ ...client, address: "127.0.0.2" }, here)).toBeUndefined();
		expect(accountAt(client, { ...here, address: "127.0.0.2" })).toBeUndefined();
		server.stop(true);
	});
});
