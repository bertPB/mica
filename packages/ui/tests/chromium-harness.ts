import { setDefaultTimeout } from "bun:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createServer, type ViteDevServer } from "vite";
import { type Browser, chromium, type Page } from "../../server/node_modules/playwright-core";

const esbuild = createRequire(import.meta.resolve("vite"))("esbuild") as { stop(): void };

export function setupChromium() {
	// Bun's 5 s is for unit tests. It also kills the browser on a timeout, which fails every later test.
	setDefaultTimeout(60_000);
	let vite: ViteDevServer;
	let browserPid: number;
	const suite = {
		browser: undefined as unknown as Browser,
		origin: "",
		async start() {
			esbuild.stop();
			vite = await createServer({
				root: fileURLToPath(new URL("..", import.meta.url)),
				logLevel: "error",
				optimizeDeps: { include: ["react-dom/client"] },
				server: { host: "127.0.0.1", port: 0, strictPort: false },
			});
			await vite.listen();
			// Compile the app here, or the first test of every file pays for it out of its own limit.
			await vite.warmupRequest("/src/main.tsx");
			await vite.waitForRequestsIdle();
			const local = vite.resolvedUrls?.local[0];
			if (!local) throw new Error("Vite did not report a local URL");
			suite.origin = local;
			suite.browser = await chromium.launch({
				executablePath: "/usr/bin/chromium",
				args: ["--no-sandbox"],
				handleSIGINT: false,
				handleSIGTERM: false,
				handleSIGHUP: false,
			});
			// A component that throws while rendering leaves a blank page, and the test only times out.
			suite.browser.on("context", (context) =>
				context.on("weberror", (webError) => console.error(webError.error())),
			);
			const cdp = await suite.browser.newBrowserCDPSession();
			const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
			const browserProcess = processInfo.find((entry) => entry.type === "browser");
			if (!browserProcess) throw new Error("Chromium did not report its browser process");
			browserPid = browserProcess.id;
			await cdp.detach();
		},
		/** A page with an empty root, ready to import the app's own modules. */
		async blankPage(): Promise<Page> {
			const page = await suite.browser.newPage();
			await page.route(suite.origin, (route) =>
				route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="root"></div>' }),
			);
			await page.goto(suite.origin);
			await page.evaluate(async () => {
				const url = "/@react-refresh";
				const refresh = (await import(url)).default;
				refresh.injectIntoGlobalHook(window);
				Object.assign(window, {
					$RefreshReg$: () => {},
					$RefreshSig$: () => (type: unknown) => type,
					__vite_plugin_react_preamble_installed__: true,
				});
			});
			return page;
		},
		async stop() {
			if (suite.browser) {
				// Bun can miss the second suite's child exit event even after Chromium has exited.
				let timer: ReturnType<typeof setInterval> | undefined;
				const exited = new Promise<void>((resolve, reject) => {
					timer = setInterval(() => {
						try {
							process.kill(browserPid, 0);
						} catch (error) {
							if ((error as NodeJS.ErrnoException).code === "ESRCH") resolve();
							else reject(error);
						}
					}, 20);
				});
				try {
					await Promise.race([suite.browser.close(), exited]);
				} finally {
					clearInterval(timer);
				}
			}
			await vite?.close();
			esbuild.stop();
		},
	};
	return suite;
}
