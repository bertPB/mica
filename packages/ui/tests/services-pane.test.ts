import { afterAll, beforeAll, expect, test } from "bun:test";
import { setupChromium } from "./chromium-harness.ts";

const suite = setupChromium();
beforeAll(() => suite.start(), 60_000);
afterAll(() => suite.stop(), 60_000);

declare global {
	interface Window {
		logAnswers: { pattern?: string; answer: (output: string) => void }[];
	}
}

async function mount(live = false) {
	const page = await suite.browser.newPage({ viewport: { width: 900, height: 800 } });
	await page.route(suite.origin, (route) =>
		route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }),
	);
	await page.goto(suite.origin);
	await page.evaluate(async (live) => {
		const refresh = (await import("/@react-refresh" as string)).default;
		refresh.injectIntoGlobalHook(window);
		Object.assign(window, {
			$RefreshReg$: () => {},
			$RefreshSig$: () => (type: unknown) => type,
			__vite_plugin_react_preamble_installed__: true,
		});
		await import("/src/index.css" as string);
		const React = (await import("/node_modules/.vite/deps/react.js" as string)).default;
		const { createRoot } = (await import("/node_modules/.vite/deps/react-dom_client.js" as string))
			.default;
		const { ServicesPanel } = await import("/src/components/ServicesPanel.tsx" as string);
		const { useStore } = await import("/src/store.ts" as string);
		const { useServicesStore } = await import("/src/lib/services-store.ts" as string);
		const service = {
			id: "web",
			kind: "service",
			projectId: "p1",
			sessionId: "s1",
			name: "web",
			command: "bun run dev",
			cwd: "/work",
			ports: [],
			output: "",
			truncated: false,
			startedAt: 1,
			...(live ? { status: "running" } : { status: "exited", exitCode: 0, finishedAt: 2 }),
		};
		const definitions = [
			{ id: "8c2f4c36-6f35-4fc8-b8ad-e4aa6468c8d7", name: "api", command: "uv run api" },
			{ id: "9d3f4c36-6f35-4fc8-b8ad-e4aa6468c8d8", name: "docs", command: "bun run docs" },
		];
		window.logAnswers = [];
		const client = {
			send: (payload: { command: string; pattern?: string }) => {
				if (payload.command === "listServices")
					return Promise.resolve({ services: [service], projectId: "p1" });
				if (payload.command === "listServiceDefinitions") return Promise.resolve({ definitions });
				if (payload.command === "serviceLogs")
					return new Promise((resolve) =>
						window.logAnswers.push({
							...(payload.pattern === undefined ? {} : { pattern: payload.pattern }),
							answer: (output: string) => resolve({ output }),
						}),
					);
				return Promise.resolve({});
			},
		};
		useStore.setState({
			client,
			status: "open",
			selectedSessionId: "s1",
			connectionRevision: 1,
			sessions: [
				{ id: "s1", title: "One", cwd: "/work", path: "/s/1", createdAt: 0, modifiedAt: 0 },
			],
		});
		useServicesStore.getState().bind(client, 1, false);
		useServicesStore.getState().select("web");
		createRoot(document.getElementById("root")).render(
			React.createElement(ServicesPanel, {
				sessionId: "s1",
				onClose: () => {},
				onSelectSession: () => {},
				onOpenTerminal: () => {},
			}),
		);
	}, live);
	return page;
}

test("opening the form on another target starts it afresh", async () => {
	const page = await mount();
	await page.getByRole("button", { name: "Edit api" }).click();
	const name = page.locator(".services-form input").first();
	expect(await name.inputValue()).toBe("api");
	await name.fill("api changed");
	await page.getByRole("button", { name: "Edit docs" }).click();
	expect(await name.inputValue()).toBe("docs");
	await page.getByRole("button", { name: "Save a command" }).click();
	expect(await name.inputValue()).toBe("");
	await page.close();
});

test("an Active work job opens its output, and one the pane no longer lists is not a button", async () => {
	const page = await mount();
	await page.evaluate(async () => {
		const React = (await import("/node_modules/.vite/deps/react.js" as string)).default;
		const { createRoot } = (await import("/node_modules/.vite/deps/react-dom_client.js" as string))
			.default;
		const { ActiveWork } = await import("/src/components/ActiveWork.tsx" as string);
		const { useServicesStore } = await import("/src/lib/services-store.ts" as string);
		const { select, receive, services } = useServicesStore.getState();
		select(null);
		// Swept on the server since, which sends no event.
		receive({ ...services.web, id: "gone" });
		const job = { job: true, command: "bun test", status: "passed", createdAt: 1, finishedAt: 2 };
		const host = document.body.appendChild(document.createElement("div"));
		host.style.cssText = "position: fixed; inset: auto 0 0 0; height: 60px";
		createRoot(host).render(
			React.createElement(ActiveWork, {
				sessionId: "s1",
				runs: [],
				watches: [
					{ ...job, id: "web", label: "listed job" },
					{ ...job, id: "gone", label: "swept job" },
					{ id: "ci", label: "CI", status: "pending", createdAt: 1 },
				],
			}),
		);
	});
	await page.getByRole("button", { name: /^Active work/ }).click();
	await page.locator("div.work-row", { hasText: "swept job" }).waitFor();
	expect(await page.locator(".services-log").count()).toBe(0);
	await page.getByRole("button", { name: /^listed job/ }).click();
	await page.waitForSelector(".services-log");
	await page.waitForSelector('.active-work__panel[data-open="false"]', { state: "attached" });
	expect(
		await page.evaluate(async () => {
			const { useServicesStore } = await import("/src/lib/services-store.ts" as string);
			return useServicesStore.getState().revealToken;
		}),
	).toBe(1);
	await page.close();
});

test("the log shows only the answer to the current query", async () => {
	const page = await mount();
	const body = page.locator(".services-log__body");
	const showing = (text: string) =>
		page.waitForFunction(
			(text) => document.querySelector(".services-log__body")?.textContent === text,
			text,
		);
	await page.waitForFunction(() => window.logAnswers.length === 1);
	await page.evaluate(() => window.logAnswers[0]?.answer("ready\nhmr update"));
	await showing("readyhmr update");

	await page.getByRole("textbox", { name: "Search log" }).fill("ready");
	expect(await body.innerText()).toBe("");
	await page.waitForFunction(() => window.logAnswers.length === 2);
	await page.evaluate(() => window.logAnswers[1]?.answer("1: ready"));
	await showing("ready");
	await page.close();
});

test("a failed read is not shown as an empty log", async () => {
	const page = await mount();
	await page.waitForFunction(() => window.logAnswers.length === 1);
	await page.evaluate(async () => {
		const { useServicesStore } = await import("/src/lib/services-store.ts" as string);
		useServicesStore.setState({ logs: () => Promise.reject(new Error("log file is gone")) });
	});
	await page.getByRole("textbox", { name: "Search log" }).fill("x");
	await page.waitForSelector(".services-log__error");
	expect(await page.locator(".services-log__error").innerText()).toBe("log file is gone");
	await page.close();
});

test("a slow answer to an older refresh never replaces a newer one", async () => {
	const page = await mount(true);
	const body = page.locator(".services-log__body");
	const showing = (text: string) =>
		page.waitForFunction(
			(text) => document.querySelector(".services-log__body")?.textContent === text,
			text,
		);
	await page.waitForFunction(() => window.logAnswers.length === 2, undefined, { timeout: 5_000 });
	await page.evaluate(() => window.logAnswers[1]?.answer("newer"));
	await showing("newer");
	await page.evaluate(() => window.logAnswers[0]?.answer("older"));
	await page.waitForTimeout(100);
	expect(await body.innerText()).toBe("newer");
	await page.close();
});
