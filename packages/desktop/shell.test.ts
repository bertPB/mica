import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const script = readFileSync(new URL("./src-tauri/shell.js", import.meta.url), "utf8");
type Args = {
	requestId?: string | null;
	expiresAt?: number;
	serverUrl?: string;
	credential?: string;
	url?: string;
	serviceId?: string;
	remotePort?: number;
	localPort?: number;
};
type Mapping = { requestId: string; localPort: number; url: string };
const options = (serverUrl: string, credential: string, port = 3000) => ({
	serverUrl,
	credential,
	serviceId: "service-1",
	remotePort: port,
});
function shell(
	origin: string,
	invoke: (command: string, args?: Args) => Promise<unknown>,
	platform = "windows",
) {
	const events = new Map<string, (event: unknown) => void>();
	const callbacks: (((raw: unknown) => void) | undefined)[] = [];
	let reloads = 0;
	class Element {
		href = "https://example.com";
		target = "_blank";
		host = "example.com";
		closest() {
			return this;
		}
	}
	const window = {
		location: {
			origin,
			host: new URL(origin).host,
			hash: "",
			reload() {
				reloads++;
			},
		},
		__TAURI_INTERNALS__: {
			invoke,
			transformCallback(callback: (raw: unknown) => void) {
				callbacks.push(callback);
				return callbacks.length - 1;
			},
			unregisterCallback(id: number) {
				delete callbacks[id];
			},
		},
		addEventListener() {},
	} as unknown as {
		location: { hash: string };
		__micaDesktop?: { platform: string };
		__micaPc?: {
			run(request: unknown, onOutput: (chunk: string) => void): Promise<unknown>;
			cancel(requestId: string): Promise<unknown>;
		};
		__micaPair?: (pairing: { code: string }) => void;
		__micaDiagnose?: (url: string) => Promise<unknown>;
		__micaOpenExternal?: (url: string) => Promise<unknown>;
		__micaPreview?: {
			start(config: ReturnType<typeof options>): Promise<Mapping>;
			stop(requestId?: string): Promise<void>;
			open(mapping: Mapping): Promise<void>;
		};
	};
	runInNewContext(script.replace("__MICA_PLATFORM__", platform), {
		window,
		crypto,
		URLSearchParams,
		Element,
		document: {
			addEventListener(name: string, handler: (event: unknown) => void) {
				events.set(name, handler);
			},
		},
	});
	return { window, events, Element, callbacks, reloads: () => reloads };
}

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

test("bundled desktop pages receive the native platform before the UI starts", () => {
	for (const platform of ["windows", "macos", "linux"]) {
		for (const origin of [
			"tauri://localhost",
			"http://tauri.localhost",
			"https://tauri.localhost",
		]) {
			const page = shell(origin, async () => null, platform);
			expect(page.window.__micaDesktop).toEqual(platform === "linux" ? undefined : { platform });
		}
	}
});

test("bundled Windows pages run PC operations with ordered output and can cancel them", async () => {
	const calls: [string, unknown][] = [];
	let page: ReturnType<typeof shell> | undefined;
	const result = {
		status: "ok",
		op: "shell",
		exitCode: 0,
		output: "ab",
		truncated: false,
		durationMs: 1,
	};
	page = shell("https://tauri.localhost", async (command, args) => {
		calls.push([command, args]);
		if (command === "pc_run") {
			const id = Number(String((args as unknown as { onOutput: string }).onOutput).split(":")[1]);
			page?.callbacks[id]?.({ message: "b", index: 1 });
			page?.callbacks[id]?.({ message: "a", index: 0 });
		}
		return result;
	});
	const output: string[] = [];
	const request = { sessionId: "s1", grantId: crypto.randomUUID(), requestId: crypto.randomUUID() };
	expect(await page.window.__micaPc?.run(request, (chunk) => output.push(chunk))).toEqual(result);
	await page.window.__micaPc?.cancel(request.requestId);
	expect(output).toEqual(["a", "b"]);
	expect(calls.filter(([command]) => command.startsWith("pc_"))).toEqual([
		["pc_run", { request, onOutput: "__CHANNEL__:0" }],
		["pc_cancel", { requestId: request.requestId }],
	]);
	expect(page.callbacks[0]).toBeUndefined();
});

test("the PC bridge is absent outside bundled Windows pages", () => {
	for (const [origin, platform] of [
		["https://tauri.localhost", "macos"],
		["https://tauri.localhost", "linux"],
		["http://localhost:30142", "windows"],
		["https://example.com", "windows"],
	] as const) {
		const { window } = shell(origin, async () => null, platform);
		expect(window.__micaPc).toBeUndefined();
	}
});

test("remote and forwarded pages get no shell; configured dev page retains existing IPC only", async () => {
	for (const origin of [
		"http://localhost:3000",
		"https://example.com",
		"http://tauri.localhost:3000",
	]) {
		const page = shell(origin, async () => {
			throw new Error("Remote IPC");
		});
		expect(page.window.__micaPreview).toBeUndefined();
		expect(page.window.__micaDiagnose).toBeUndefined();
		expect(page.window.__micaOpenExternal).toBeUndefined();
		expect(page.window.__micaPair).toBeUndefined();
		expect(page.window.__micaDesktop).toBeUndefined();
	}
	const calls: [string, Args | undefined][] = [];
	const page = shell("http://localhost:30142", async (command, args) => {
		calls.push([command, args]);
		return null;
	});
	expect(page.window.__micaPreview).toBeUndefined();
	expect(page.window.__micaDesktop).toEqual({ platform: "windows" });
	await page.window.__micaDiagnose?.("https://server.example");
	page.window.__micaPair?.({ code: "pair-code" });
	expect(page.window.location.hash).toBe("pair=pair-code");
	expect(page.reloads()).toBe(1);
	let prevented = false;
	page.events.get("click")?.({
		button: 0,
		target: new page.Element(),
		preventDefault() {
			prevented = true;
		},
	});
	expect(prevented).toBe(true);
	expect(calls).toEqual([
		["take_pending_pairing", undefined],
		["diagnose_server", { url: "https://server.example" }],
		["open_external", { url: "https://example.com" }],
	]);
});

test("the page can hand an address to the system browser and hears when that fails", async () => {
	const url = `https://server.example/s/${"a".repeat(43)}?v=1`;
	for (const platform of ["windows", "macos", "linux"]) {
		const calls: [string, Args | undefined][] = [];
		let refuse = false;
		const page = shell(
			"http://tauri.localhost",
			async (command, args) => {
				calls.push([command, args]);
				if (refuse) throw new Error("no browser");
			},
			platform,
		);
		await page.window.__micaOpenExternal?.(url);
		expect(calls.at(-1)).toEqual(["open_external", { url }]);
		refuse = true;
		await expect(page.window.__micaOpenExternal?.(url)).rejects.toThrow("no browser");
	}
});

test("the app's own address never goes to the browser, a web link still does", () => {
	const click = (origin: string, href: string, target = "_blank") => {
		const opened: (string | undefined)[] = [];
		const page = shell(origin, async (command, args) => {
			if (command === "open_external") opened.push(args?.url);
			return null;
		});
		let prevented = false;
		page.events.get("click")?.({
			button: 0,
			target: Object.assign(new page.Element(), { href, target, host: new URL(href).host }),
			preventDefault() {
				prevented = true;
			},
		});
		return { opened, prevented };
	};
	for (const origin of [
		"http://tauri.localhost",
		"https://tauri.localhost",
		"http://localhost:30142",
	]) {
		expect(click(origin, `${origin}/home/me/repo`)).toEqual({ opened: [], prevented: true });
		expect(click(origin, `${origin}/#/s/1`, "")).toEqual({ opened: [], prevented: false });
		for (const href of ["https://example.com/a", "mailto:me@example.com", "http://localhost:3000/"])
			expect(click(origin, href)).toEqual({ opened: [href], prevented: true });
	}
	expect(click("tauri://localhost", "http://localhost/")).toEqual({
		opened: ["http://localhost/"],
		prevented: true,
	});
});

test("Stop dispatches during pending Start, rejects stale success and prevents browser opening", async () => {
	const pending = deferred();
	const entered = deferred();
	const calls: [string, Args | undefined][] = [];
	const bridge = shell("http://tauri.localhost", async (command, args) => {
		calls.push([command, args]);
		if (command === "start_preview") {
			entered.resolve();
			await pending.promise;
		}
		return null;
	}).window.__micaPreview;
	if (!bridge) throw new Error("Missing bundled bridge");
	const cancelled = bridge.start(options("https://server.example", "paired-secret")).catch(String);
	await entered.promise;
	const stop = bridge.stop();
	expect(calls.at(-1)?.[0]).toBe("stop_preview");
	expect(calls.at(-1)?.[1]?.requestId).toBe(
		calls.find(([command]) => command === "start_preview")?.[1]?.requestId,
	);
	pending.resolve();
	expect(await cancelled).toContain("cancelled");
	await stop;
	await expect(
		bridge.open({
			requestId:
				calls.find(([command]) => command === "start_preview")?.[1]?.requestId ?? "missing",
			localPort: 3000,
			url: "http://localhost:3000",
		}),
	).rejects.toThrow("not ready");
	expect(calls.some(([command]) => command === "open_external")).toBe(false);
});

test("profile switch waits for cancelled predecessor, only the new profile can open", async () => {
	const firstReply = deferred();
	const firstEntered = deferred();
	const stopped = deferred();
	const calls: [string, Args | undefined][] = [];
	const bridge = shell("http://tauri.localhost", async (command, args) => {
		calls.push([command, args]);
		if (command === "start_preview" && args?.credential === "old-secret") {
			firstEntered.resolve();
			await firstReply.promise;
		}
		if (command === "stop_preview") await stopped.promise;
		return null;
	}).window.__micaPreview;
	if (!bridge) throw new Error("Missing bundled bridge");
	const cancelled = bridge.start(options("https://old.example", "old-secret")).catch(String);
	await firstEntered.promise;
	const stop = bridge.stop();
	const next = bridge.start(options("https://new.example", "new-secret"));
	firstReply.resolve();
	expect(await cancelled).toContain("cancelled");
	expect(calls.filter(([command]) => command === "start_preview")).toHaveLength(1);
	stopped.resolve();
	const [, mapping] = await Promise.all([stop, next]);
	await bridge.open(mapping);
	const starts = calls.filter(([command]) => command === "start_preview");
	expect(starts[1]?.[1]).toMatchObject({
		serverUrl: "https://new.example",
		credential: "new-secret",
	});
	expect(starts[0]?.[1]?.requestId).not.toBe(starts[1]?.[1]?.requestId);
	expect(calls.at(-1)).toEqual(["open_external", { url: "http://localhost:3000" }]);
});

test("Stop before queued Start dispatch cancels it without starting a tunnel", async () => {
	const calls: string[] = [];
	const bridge = shell("http://tauri.localhost", async (command) => {
		calls.push(command);
		return null;
	}).window.__micaPreview;
	if (!bridge) throw new Error("Missing bundled bridge");
	const cancelled = bridge.start(options("https://old.example", "secret")).catch(String);
	await bridge.stop();
	expect(await cancelled).toContain("cancelled");
	expect(calls).not.toContain("start_preview");
	expect(calls).not.toContain("stop_preview");
});

test("independent mappings stop separately and open only on a user request", async () => {
	const calls: [string, Args | undefined][] = [];
	const bridge = shell("http://tauri.localhost", async (command, args) => {
		calls.push([command, args]);
		return null;
	}).window.__micaPreview;
	if (!bridge) throw new Error("Missing bridge");
	const first = await bridge.start(options("https://server.example", "secret", 3000));
	const second = await bridge.start(options("https://server.example", "secret", 6006));
	expect(calls.some(([command]) => command === "open_external")).toBe(false);
	await bridge.stop(first.requestId);
	await expect(bridge.open(first)).rejects.toThrow("not ready");
	await bridge.open({ ...second, url: "https://untrusted.example" });
	expect(calls.at(-1)).toEqual(["open_external", { url: "http://localhost:6006" }]);
	await bridge.stop();
});

test("a new Start waits for a single-mapping Stop to release its port", async () => {
	const stopped = deferred();
	const calls: [string, Args | undefined][] = [];
	const bridge = shell("http://tauri.localhost", async (command, args) => {
		calls.push([command, args]);
		if (command === "stop_preview") await stopped.promise;
		return null;
	}).window.__micaPreview;
	if (!bridge) throw new Error("Missing bridge");
	const first = await bridge.start(options("https://server.example", "secret"));
	const stopping = bridge.stop(first.requestId);
	const duplicateStop = bridge.stop(first.requestId);
	expect(calls.filter(([command]) => command === "stop_preview")).toHaveLength(1);
	const next = bridge.start(options("https://server.example", "secret"));
	await Promise.resolve();
	expect(calls.filter(([command]) => command === "start_preview")).toHaveLength(1);
	stopped.resolve();
	await Promise.all([stopping, duplicateStop]);
	const second = await next;
	expect(calls.filter(([command]) => command === "start_preview")).toHaveLength(2);
	await bridge.open(second);
	await bridge.stop();
});

test("failed Stop can be retried without permanently blocking future Starts", async () => {
	let failStop = true;
	let stopCalls = 0;
	const bridge = shell("http://tauri.localhost", async (command) => {
		if (command === "stop_preview") {
			stopCalls++;
			if (failStop) throw new Error("temporary IPC failure");
		}
		return null;
	}).window.__micaPreview;
	if (!bridge) throw new Error("Missing bridge");
	const first = await bridge.start(options("https://server.example", "secret"));
	await expect(bridge.stop(first.requestId)).rejects.toThrow("temporary IPC failure");
	failStop = false;
	await bridge.stop(first.requestId);
	expect(stopCalls).toBe(2);
	const second = await bridge.start(options("https://server.example", "secret"));
	await bridge.open(second);
	await bridge.stop();
});
