import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CDN } from "../../server/src/artifacts/render.ts";
import { ArtifactShares } from "../../server/src/artifacts/shares.ts";
import { ArtifactStore } from "../../server/src/artifacts/store.ts";
import { setupChromium } from "./chromium-harness.ts";

declare global {
	interface Window {
		artifactFixture: { note(turn: number): void; token(): number; settle(): void };
	}
}

const suite = setupChromium();
let directory: string;
let artifacts: ArtifactStore;
let shares: ArtifactShares;
let server: ReturnType<typeof Bun.serve>;
let artifactId: string;
const PREVIEW = ".artifacts-panel__preview";
const bundles = new Map<string, string>();
const source = (label: string) =>
	`import {useState} from 'react'; export default function Card(){const [n,setN]=useState(0);return <main style={{padding:24,fontFamily:'sans-serif'}}><h1>${label}</h1><button onClick={()=>setN(n+1)}>Count {n}</button></main>}`;

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), "mica-artifact-browser-"));
	artifacts = new ArtifactStore(async (id) => join(directory, id));
	shares = new ArtifactShares(join(directory, "shares"), artifacts);
	const first = await artifacts.create("s1", {
		title: "Pricing preview",
		type: "react",
		variations: [
			{ name: "Simple", source: source("Simple v1") },
			{ name: "Bold", source: source("Bold v1") },
		],
	});
	artifactId = first.manifest.id;
	await artifacts.rewrite("s1", artifactId, [
		{ name: "Simple", source: source("Simple v2") },
		{ name: "Bold", source: source("Bold v2") },
	]);
	for (const [url, entry] of [
		[CDN.react, "react"],
		[CDN.reactDom, "react-dom/client"],
	]) {
		const modulePath = fileURLToPath(import.meta.resolve(entry));
		const exported = Object.keys(await import(entry)).filter(
			(name) => name !== "default" && name !== "__esModule",
		);
		const result = await Bun.build({
			entrypoints: ["artifact-runtime"],
			plugins: [
				{
					name: "actual-runtime",
					setup(build) {
						build.onResolve({ filter: /^artifact-runtime$/ }, () => ({
							path: "runtime",
							namespace: "fixture",
						}));
						build.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
							contents: `import runtime from ${JSON.stringify(modulePath)}; export default runtime; ${exported.map((name) => `export const ${name}=runtime.${name};`).join("\n")}`,
							loader: "js",
						}));
					},
				},
			],
			target: "browser",
			format: "esm",
			external: entry === "react" ? [] : ["react"],
			define: { "process.env.NODE_ENV": '"development"' },
		});
		if (!result.success) throw new Error(result.logs.join("\n"));
		bundles.set(url, await result.outputs[0].text());
	}
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			const match = url.pathname.match(/^\/s\/([^/]+)(?:\/(\d+))?$/);
			if (match)
				return shares.serve(
					match[1],
					match[2] === undefined ? undefined : Number(match[2]),
					Number(url.searchParams.get("v") ?? 0),
				);
			if (url.pathname !== "/fixture") return new Response("not found", { status: 404 });
			const command = await request.json();
			switch (command.command) {
				case "listAllArtifacts":
					return Response.json({
						kind: "allArtifacts",
						artifacts: (await artifacts.list("s1")).map((artifact) => ({
							sessionId: "s1",
							sessionName: "Pricing session",
							cwd: directory,
							artifact,
						})),
					});
				case "listArtifacts":
					return Response.json({ artifacts: await artifacts.list(command.sessionId) });
				case "getArtifact":
					return Response.json({
						artifact: await artifacts.read(command.sessionId, command.artifactId, command.version),
					});
				case "shareArtifact":
					return Response.json({
						share: await shares.create(command.sessionId, command.artifactId, command.version),
					});
				case "openArtifactPage":
					return Response.json({
						token: await shares.openPage(command.sessionId, command.artifactId, command.version),
					});
				case "listArtifactShares":
					return Response.json({ shares: await shares.list(command.sessionId) });
				case "revokeArtifactShare":
					await shares.revoke(command.sessionId, command.token);
					return Response.json({});
				default:
					return new Response("unknown command", { status: 400 });
			}
		},
	});
	await suite.start();
}, 60_000);
afterAll(async () => {
	try {
		await suite.stop();
	} finally {
		await server?.stop(true);
		if (directory) await rm(directory, { recursive: true, force: true });
	}
}, 60_000);

async function mount(width = 1440, height = 900) {
	const page = await suite.browser.newPage({ viewport: { width, height } });
	page.setDefaultTimeout(10_000);
	try {
		await page.route(suite.origin, (route) =>
			route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="root"></div>' }),
		);
		await page.route(`${suite.origin}fixture`, async (route) => {
			const response = await fetch(`${server.url}fixture`, {
				method: "POST",
				body: route.request().postData(),
				headers: { "Content-Type": "application/json" },
			});
			await route.fulfill({ contentType: "application/json", body: await response.text() });
		});
		for (const [url, body] of bundles)
			await page.route(url, (route) =>
				route.fulfill({
					contentType: "text/javascript",
					headers: { "Access-Control-Allow-Origin": "*" },
					body,
				}),
			);
		await page.route(CDN.tailwind, (route) =>
			route.fulfill({ contentType: "text/javascript", body: "" }),
		);
		await page.goto(suite.origin);
		await page.evaluate(
			async ({ artifactId, serverUrl }) => {
				const load = (url: string) => import(url);
				const refresh = (await load("/@react-refresh")).default;
				refresh.injectIntoGlobalHook(window);
				Object.assign(window, {
					$RefreshReg$: () => {},
					$RefreshSig$: () => (type: unknown) => type,
					__vite_plugin_react_preamble_installed__: true,
				});
				await load("/src/index.css");
				const React = (await load("/node_modules/.vite/deps/react.js")).default;
				const { createRoot } = (await load("/node_modules/.vite/deps/react-dom_client.js")).default;
				const { ArtifactsPanel } = await load("/src/components/ArtifactsPanel.tsx");
				const { SessionComposer } = await load("/src/components/SessionComposer.tsx");
				const { useArtifactsStore } = await load("/src/lib/artifacts-store.ts");
				const { useStore } = await load("/src/store.ts");
				useStore.setState({
					selectedSessionId: "s1",
					activeConnection: { serverUrl },
					subscribedSessionId: "s1",
					selectSession: async (selectedSessionId: string) =>
						useStore.setState({ selectedSessionId, subscribedSessionId: selectedSessionId }),
					ensureSessionLive: async () => {},
					client: {
						send: async (command: unknown) =>
							(await fetch("/fixture", { method: "POST", body: JSON.stringify(command) })).json(),
					},
				});
				useArtifactsStore.getState().forgetConnection();
				const details = {
					artifactId,
					title: "Pricing preview",
					type: "react",
					version: 2,
					variations: [{ name: "Simple" }, { name: "Bold" }],
					created: true,
				};
				Object.assign(window, {
					artifactFixture: {
						note: (turn: number) =>
							useArtifactsStore.getState().noteArtifactResult("s1", String(turn), details),
						token: () => useArtifactsStore.getState().openToken,
					},
				});
				function Fixture() {
					const sessionId = useStore((state) => state.selectedSessionId);
					const token = useArtifactsStore((state) => state.openToken);
					const [open, setOpen] = React.useState(false);
					const [motion, setMotion] = React.useState("entering");
					Object.assign(window.artifactFixture, { settle: () => setMotion(undefined) });
					React.useEffect(() => {
						if (token) setOpen(true);
					}, [token]);
					React.useEffect(() => {
						useArtifactsStore.getState().setVisible(open ? sessionId : null);
					}, [open, sessionId]);
					return React.createElement(
						"div",
						{ style: { height: "100dvh", display: "flex", flexDirection: "column" } },
						open
							? React.createElement(
									"div",
									{ style: { flex: 1, minHeight: 0, display: "flex" } },
									React.createElement(ArtifactsPanel, {
										sessionId,
										connectionStatus: "open",
										motion,
										onClose: () => setOpen(false),
									}),
								)
							: React.createElement("p", null, "Reader closed"),
						React.createElement(SessionComposer, {
							mode: "session",
							sessionId,
							timeline: { entries: [] },
							models: [],
							modelLoadState: "loaded",
							modelSwitching: false,
							pending: false,
							queued: [],
							onLoadModels: () => {},
							onPickModel: () => {},
							onSend: () => {},
							onAbort: () => {},
							onSteer: () => {},
							onFollowUp: () => {},
						}),
					);
				}
				createRoot(document.getElementById("root")).render(React.createElement(Fixture));
			},
			{ artifactId, serverUrl: server.url.href },
		);
		await page.getByText("Reader closed").waitFor();
		await page.evaluate(() => window.artifactFixture.note(1));
		await page.frameLocator(PREVIEW).getByRole("heading", { name: "Simple v2" }).waitFor();
		return page;
	} catch (error) {
		await page.close();
		throw error;
	}
}

test("pinned CDN availability is probed before deterministic installed React interception", async () => {
	try {
		const response = await fetch(CDN.react, { signal: AbortSignal.timeout(5000) });
		console.info(
			`Live CDN probe: ${response.status}; browser fixtures intercept pinned React with installed React bundles and omit unused Tailwind.`,
		);
	} catch (error) {
		console.info(
			`Live CDN probe failed: ${String(error)}; browser fixtures use actual installed React bundles, not mock React.`,
		);
	}
}, 10_000);

test("All artifacts physically opens the collection and selecting an item restores its preview", async () => {
	const page = await mount();
	try {
		await page.getByRole("button", { name: "All artifacts", exact: true }).click();
		await page.locator(PREVIEW).waitFor({ state: "detached" });
		const item = page.getByRole("button", { name: "Pricing preview", exact: true });
		await item.waitFor();
		await page
			.frameLocator(".artifacts-catalog__thumb iframe")
			.getByRole("heading", { name: "Simple v2" })
			.waitFor();
		await item.click();
		await page.frameLocator(PREVIEW).getByRole("heading", { name: "Simple v2" }).waitFor();
	} finally {
		await page.close();
	}
}, 30_000);

test("All artifacts physically keeps the collection open after a delayed preview refresh", async () => {
	const page = await mount();
	let release: (() => void) | undefined;
	try {
		const delayed = new Promise<void>((resolve) => {
			release = resolve;
		});
		let intercepted: (() => void) | undefined;
		const requested = new Promise<void>((resolve) => {
			intercepted = resolve;
		});
		await page.route(`${suite.origin}fixture`, async (route) => {
			if (route.request().postDataJSON().command !== "getArtifact") {
				await route.fallback();
				return;
			}
			const response = await fetch(`${server.url}fixture`, {
				method: "POST",
				body: route.request().postData(),
				headers: { "Content-Type": "application/json" },
			});
			const body = await response.text();
			intercepted?.();
			await delayed;
			await route.fulfill({ contentType: "application/json", body });
		});
		const refresh = page.evaluate(async (artifactId) => {
			const load = (url: string) => import(url);
			const { useArtifactsStore } = await load("/src/lib/artifacts-store.ts");
			await useArtifactsStore.getState().select("s1", artifactId);
		}, artifactId);
		await requested;
		await page.getByRole("button", { name: "All artifacts", exact: true }).click();
		await page.locator(PREVIEW).waitFor({ state: "detached" });
		const item = page.getByRole("button", { name: "Pricing preview", exact: true });
		await item.waitFor();
		await page.getByText("Loading artifacts.", { exact: true }).waitFor({ state: "detached" });
		release?.();
		await refresh;
		expect(await page.locator(PREVIEW).count()).toBe(0);
		expect(await item.isVisible()).toBe(true);
		await page
			.frameLocator(".artifacts-catalog__thumb iframe")
			.getByRole("heading", { name: "Simple v2" })
			.waitFor();
	} finally {
		release?.();
		await page.close();
	}
}, 30_000);

test("empty current session discovers global artifact and feedback follows its owner", async () => {
	const page = await mount();
	try {
		await page.evaluate(async () => {
			const load = (url: string) => import(url);
			const { useStore } = await load("/src/store.ts");
			await useStore.getState().selectSession("s2");
		});
		await page.getByText("Across all sessions", { exact: true }).waitFor();
		const item = page.getByRole("button", { name: "Pricing preview", exact: true });
		await item.waitFor();
		await page.screenshot({
			path: "/tmp/mica-all-artifacts-desktop.png",
			animations: "disabled",
		});
		await page.setViewportSize({ width: 390, height: 844 });
		await page.screenshot({
			path: "/tmp/mica-all-artifacts-mobile.png",
			animations: "disabled",
		});
		const fetched: string[] = [];
		page.on("request", (request) => {
			if (request.url().endsWith("/fixture")) {
				const command = request.postDataJSON();
				if (command.command === "getArtifact") fetched.push(command.sessionId);
			}
		});
		await item.click();
		await page.frameLocator(PREVIEW).getByRole("heading", { name: "Simple v2" }).waitFor();
		expect(fetched).toContain("s1");
		await page.getByRole("button", { name: "Use this variation", exact: true }).click();
		await page.waitForFunction(() =>
			document
				.querySelector<HTMLTextAreaElement>(".session-composer textarea")
				?.value.includes("(Use this variation)"),
		);
		expect(
			await page.evaluate(async () => {
				const load = (url: string) => import(url);
				return (await load("/src/store.ts")).useStore.getState().selectedSessionId;
			}),
		).toBe("s1");
		await page.screenshot({
			path: "/tmp/mica-all-artifacts-preview.png",
			animations: "disabled",
		});
	} finally {
		await page.close();
	}
}, 30_000);

test("single variation has no variation selection action", async () => {
	const page = await mount();
	try {
		await page.evaluate(async () => {
			const load = (url: string) => import(url);
			const { useArtifactsStore } = await load("/src/lib/artifacts-store.ts");
			const state = useArtifactsStore.getState();
			const current = state.bySession.s1;
			useArtifactsStore.setState({
				bySession: {
					...state.bySession,
					s1: {
						...current,
						document: { ...current.document, variations: current.document.variations.slice(0, 1) },
					},
				},
			});
		});
		await page.getByRole("button", { name: "Bold", exact: true }).waitFor({ state: "detached" });
		expect(
			await page.getByRole("button", { name: "Use this variation", exact: true }).count(),
		).toBe(0);
	} finally {
		await page.close();
	}
}, 30_000);

test("React runtime, tabs, versions, composer feedback and turn auto-open", async () => {
	const page = await mount();
	try {
		await page.frameLocator(PREVIEW).getByRole("button", { name: "Count 0" }).click();
		await page.frameLocator(PREVIEW).getByRole("button", { name: "Count 1" }).waitFor();
		await page.getByRole("button", { name: "Bold", exact: true }).click();
		await page.frameLocator(PREVIEW).getByRole("heading", { name: "Bold v2" }).waitFor();
		await page.locator("select").selectOption("1");
		await page.frameLocator(PREVIEW).getByRole("heading", { name: "Bold v1" }).waitFor();
		await page.getByRole("button", { name: "Use this variation", exact: true }).click();
		const composer = page.locator(".session-composer textarea");
		await page.waitForFunction(() =>
			document
				.querySelector<HTMLTextAreaElement>(".session-composer textarea")
				?.value.includes("(Use this variation)"),
		);
		expect(await composer.inputValue()).toBe(`artifact:${artifactId}@v1#Bold (Use this variation)`);
		await page.getByRole("button", { name: "Comment", exact: true }).click();
		await page.getByPlaceholder("Feedback on this variation").fill("Make it warmer");
		await page.getByRole("button", { name: "Add to message" }).click();
		await page.waitForFunction(() =>
			document
				.querySelector<HTMLTextAreaElement>(".session-composer textarea")
				?.value.includes("Make it warmer"),
		);
		expect(await composer.inputValue()).toContain(`artifact:${artifactId}@v1#Bold Make it warmer`);
		const token = await page.evaluate(() => window.artifactFixture.token());
		await page.setViewportSize({ width: 390, height: 844 });
		await page.getByRole("button", { name: "Back to chat" }).click();
		await page.getByText("Reader closed").waitFor();
		await page.evaluate(() => window.artifactFixture.note(1));
		expect(await page.evaluate(() => window.artifactFixture.token())).toBe(token);
		expect(await page.locator("iframe").count()).toBe(0);
		await page.evaluate(() => window.artifactFixture.note(2));
		await page.frameLocator(PREVIEW).getByRole("heading", { name: "Bold v2" }).waitFor();
	} finally {
		await page.close();
	}
}, 60_000);

test("copy and download confirm on the button itself, again on a second click, and only for a while", async () => {
	const page = await mount();
	try {
		const check = page.locator(".artifacts-panel__check");
		const notice = page.locator(".artifacts-panel__toolbar-notice");
		const button = page.getByRole("button", { name: "Download HTML", exact: true });
		const [download] = await Promise.all([page.waitForEvent("download"), button.click()]);
		expect(download.suggestedFilename()).toBe("Pricing preview v2 Simple.html");
		await button.locator(".artifacts-panel__check").waitFor();
		expect(await notice.textContent()).toBe("Download started.");
		const first = await check.elementHandle();
		await Promise.all([page.waitForEvent("download"), button.click()]);
		await page.waitForFunction((node) => !node?.isConnected, first);
		expect(await check.count()).toBe(1);
		await check.waitFor({ state: "detached" });
		expect(await notice.textContent()).toBe("");

		await page.evaluate(() => {
			navigator.clipboard.writeText = async () => {};
		});
		const copy = page.getByRole("button", { name: "Copy source", exact: true });
		await copy.click();
		await copy.locator(".artifacts-panel__check").waitFor();
		await check.waitFor({ state: "detached" });

		const file = join(directory, download.suggestedFilename());
		await download.saveAs(file);
		await page.goto(pathToFileURL(file).href);
		await page.getByRole("heading", { name: "Simple v2" }).waitFor();
		expect(await page.evaluate(() => document.characterSet)).toBe("UTF-8");
	} finally {
		await page.close();
	}
}, 30_000);

test("Open in browser shows the version and variation on screen in a tab cut off from the app", async () => {
	const page = await mount();
	try {
		await page.locator("select").selectOption("1");
		await page.getByRole("button", { name: "Bold", exact: true }).click();
		await page.frameLocator(PREVIEW).getByRole("heading", { name: "Bold v1" }).waitFor();
		const button = page.getByRole("button", { name: "Open in browser", exact: true });
		const [tab] = await Promise.all([page.waitForEvent("popup"), button.click()]);
		await tab.waitForURL(/\/s\/[\w-]{43}\?v=1$/);
		expect(await tab.getByRole("link", { name: "Bold" }).getAttribute("aria-current")).toBe("page");
		expect(await tab.locator("h1").textContent()).toBe("Pricing previewv1");
		expect(await tab.evaluate(() => [window.opener, document.referrer])).toEqual([null, ""]);
		await tab.reload();
		const frame = tab.frames()[1];
		await frame.waitForURL(/\/s\/[\w-]{43}\/1$/);
		expect(
			await frame.evaluate(() => {
				try {
					return localStorage.length;
				} catch {
					return window.origin;
				}
			}),
		).toBe("null");
		await tab.close();

		await page.route(`${suite.origin}fixture`, (route) => route.abort());
		const [failed] = await Promise.all([page.waitForEvent("popup"), button.click()]);
		await page.getByText("Could not open. Try again.", { exact: true }).waitFor();
		expect(failed.isClosed()).toBe(true);
		await page.getByRole("button", { name: "Simple", exact: true }).click();
		await page.getByText("Could not open. Try again.", { exact: true }).waitFor({
			state: "detached",
		});

		let fail: (() => void) | undefined;
		const held = new Promise<void>((resolve) => {
			fail = resolve;
		});
		await page.unroute(`${suite.origin}fixture`);
		await page.route(`${suite.origin}fixture`, async (route) => {
			await held;
			await route.abort();
		});
		const [late] = await Promise.all([page.waitForEvent("popup"), button.click()]);
		await page.getByRole("button", { name: "Bold", exact: true }).click();
		await Promise.all([late.waitForEvent("close"), Promise.resolve(fail?.())]);
		expect(await page.locator(".artifacts-panel__toolbar-notice").textContent()).toBe("");
	} finally {
		await page.close();
	}
}, 30_000);

test("motion settlement preserves runtime state and variation changes clear feedback", async () => {
	const page = await mount();
	try {
		await page.frameLocator(PREVIEW).getByRole("button", { name: "Count 0" }).click();
		await page.frameLocator(PREVIEW).getByRole("button", { name: "Count 1" }).waitFor();
		let requests = 0;
		page.on("request", (request) => {
			if (request.url().endsWith("/fixture") && request.postData()?.includes("getArtifact"))
				requests++;
		});
		await page.evaluate(() => window.artifactFixture.settle());
		await page.waitForTimeout(300);
		expect(requests).toBe(0);
		expect(await page.frameLocator(PREVIEW).getByRole("button", { name: "Count 1" }).count()).toBe(
			1,
		);
		await page.getByRole("button", { name: "Comment", exact: true }).click();
		await page.getByPlaceholder("Feedback on this variation").fill("Only for Simple");
		await page.getByRole("button", { name: "Bold", exact: true }).click();
		await page.frameLocator(PREVIEW).getByRole("heading", { name: "Bold v2" }).waitFor();
		expect(await page.getByPlaceholder("Feedback on this variation").inputValue()).toBe("");
		expect(await page.getByRole("button", { name: "Add to message" }).isDisabled()).toBe(true);
	} finally {
		await page.close();
	}
}, 30_000);

test("sandbox CSP blocks mica and arbitrary hosts before a request leaves", async () => {
	const page = await mount();
	try {
		const forbidden = [new URL("/api/private", suite.origin).href, "https://example.org/private"];
		const requests: string[] = [];
		page.on("request", (request) => {
			if (forbidden.includes(request.url())) requests.push(request.url());
		});
		const frame = page.frames().find((frame) => frame !== page.mainFrame());
		if (!frame) throw new Error("Artifact iframe missing");
		const result = await frame.evaluate(async (urls) => {
			const violations: string[] = [];
			document.addEventListener("securitypolicyviolation", (event) =>
				violations.push(event.effectiveDirective),
			);
			const failed = await Promise.all(
				urls.map(async (url) => {
					try {
						await fetch(url);
						return false;
					} catch {
						return true;
					}
				}),
			);
			await new Promise((resolve) => setTimeout(resolve, 100));
			return { failed, violations };
		}, forbidden);
		expect(result.failed).toEqual([true, true]);
		expect(result.violations.filter((item) => item === "connect-src")).toHaveLength(2);
		expect(requests).toEqual([]);
	} finally {
		await page.close();
	}
}, 30_000);

test("anonymous frozen share response renders and revoked URL returns 404", async () => {
	const share = await shares.create("s1", artifactId, 1);
	const context = await suite.browser.newContext();
	try {
		for (const [url, body] of bundles)
			await context.route(url, (route) =>
				route.fulfill({
					contentType: "text/javascript",
					headers: { "Access-Control-Allow-Origin": "*" },
					body,
				}),
			);
		await context.route(CDN.tailwind, (route) =>
			route.fulfill({ contentType: "text/javascript", body: "" }),
		);
		const page = await context.newPage();
		page.setDefaultTimeout(10_000);
		const url = `${server.url}s/${share.token}`;
		expect((await page.goto(url))?.status()).toBe(200);
		await page.frameLocator("iframe").getByRole("heading", { name: "Simple v1" }).waitFor();
		await page.getByRole("link", { name: "Bold" }).click();
		expect(await page.getByRole("link", { name: "Bold" }).getAttribute("aria-current")).toBe(
			"page",
		);
		const frame = page.frameLocator("iframe");
		await frame.getByRole("heading", { name: "Bold v1" }).waitFor();
		await frame.getByRole("button", { name: "Count 0" }).click();
		await frame.getByRole("button", { name: "Count 1" }).waitFor();
		await page.setViewportSize({ width: 1280, height: 720 });
		await page.screenshot({ path: "/tmp/mica-share-viewer.png" });
		await page.setViewportSize({ width: 390, height: 844 });
		await page.screenshot({ path: "/tmp/mica-share-viewer-mobile.png" });
		await shares.revoke("s1", share.token);
		expect((await page.goto(url))?.status()).toBe(404);
	} finally {
		await context.close();
	}
}, 30_000);

for (const [name, width, height] of [
	["desktop", 1440, 900],
	["mobile", 390, 844],
] as const) {
	test(`${name} rendered artifact and controls stay within viewport without overlap`, async () => {
		const page = await mount(width, height);
		try {
			await page
				.locator(".artifacts-panel")
				.evaluate((panel) => Promise.all(panel.getAnimations().map(({ finished }) => finished)));
			await page.screenshot({ path: `/tmp/mica-artifact-${name}.png` });
			const geometry = await page.locator(".artifacts-panel").evaluate((panel) => {
				const selectors = [
					".chat-pane__strip",
					".artifacts-panel__variations",
					".artifacts-panel__preview",
					".artifacts-panel__toolbar",
				];
				const boxes = selectors.map((selector) => {
					const element = panel.querySelector(selector);
					if (!element) throw new Error(`Missing ${selector}`);
					return element.getBoundingClientRect();
				});
				return {
					bounded: boxes.every(
						(box) =>
							box.width > 0 &&
							box.height > 0 &&
							box.left >= 0 &&
							box.right <= innerWidth + 1 &&
							box.top >= 0 &&
							box.bottom <= innerHeight + 1,
					),
					separated: boxes.every(
						(box, index) => index === 0 || boxes[index - 1].bottom <= box.top + 1,
					),
					controls: [...panel.querySelectorAll("button,select,summary")]
						.filter((element) => element.getBoundingClientRect().width > 0)
						.every((element) => {
							const box = element.getBoundingClientRect();
							return box.left >= 0 && box.right <= innerWidth + 1;
						}),
				};
			});
			expect(geometry).toEqual({ bounded: true, separated: true, controls: true });
		} finally {
			await page.close();
		}
	}, 30_000);
}

test("closing collection during owner attachment does not reopen the pane", async () => {
	const page = await mount(390, 844);
	try {
		await page.getByRole("button", { name: "All artifacts", exact: true }).click();
		const item = page.getByRole("button", { name: "Pricing preview", exact: true });
		await item.waitFor();
		await page.evaluate(async () => {
			const load = (url: string) => import(url);
			const { useStore } = await load("/src/store.ts");
			useStore.setState({
				selectSession: async () =>
					new Promise<void>((resolve) => {
						window.artifactFixture.settle = resolve;
					}),
			});
		});
		const token = await page.evaluate(() => window.artifactFixture.token());
		await item.click();
		await page.getByText("Loading artifacts.", { exact: true }).waitFor();
		await page.getByRole("button", { name: "Back to chat" }).click();
		await page.getByText("Reader closed").waitFor();
		await page.evaluate(() => window.artifactFixture.settle());
		expect(await page.evaluate(() => window.artifactFixture.token())).toBe(token);
		expect(await page.locator(".artifacts-panel").count()).toBe(0);
	} finally {
		await page.close();
	}
}, 30_000);

test("the latest view follows a version written elsewhere in the project", async () => {
	const page = await mount();
	try {
		const { manifest } = await artifacts.rewrite("s1", artifactId, [
			{ name: "Simple", source: source("Simple v3") },
		]);
		await page.evaluate(async (artifact) => {
			const load = (url: string) => import(url);
			const { useStore } = await load("/src/store.ts");
			useStore.setState({
				projects: [{ id: "p", coordinatorSessionId: "s1", threads: [], artifacts: [artifact] }],
			});
		}, manifest);
		await page.frameLocator(PREVIEW).getByRole("heading", { name: "Simple v3" }).waitFor();
	} finally {
		await page.close();
	}
}, 30_000);
