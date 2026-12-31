import { afterAll, beforeAll, expect, test } from "bun:test";
import { setupChromium } from "../../tests/chromium-harness.ts";

const suite = setupChromium();
let browser: typeof suite.browser;
let origin: string;
beforeAll(async () => {
	await suite.start();
	({ browser, origin } = suite);
}, 60_000);
afterAll(() => suite.stop(), 60_000);

const EXPIRED = "This question ended before your answer arrived.";

/** Mounts the card with a question whose answer is settled by the server before the send replies. */
async function mount(
	page: Awaited<ReturnType<typeof browser.newPage>>,
	outcome: "accepted" | "rejected",
): Promise<void> {
	await page.route(origin, (route) =>
		route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }),
	);
	await page.goto(origin);
	await page.evaluate(async (outcome) => {
		const refreshUrl = "/@react-refresh";
		const refresh = (await import(refreshUrl)).default;
		refresh.injectIntoGlobalHook(window);
		Object.assign(window, {
			$RefreshReg$: () => {},
			$RefreshSig$: () => (type: unknown) => type,
			__vite_plugin_react_preamble_installed__: true,
		});
		const reactUrl = "/node_modules/.vite/deps/react.js";
		const domUrl = "/node_modules/.vite/deps/react-dom_client.js";
		const React = (await import(reactUrl)).default;
		const { createRoot } = (await import(domUrl)).default;
		const componentUrl = "/src/components/AskCard.tsx";
		const clientUrl = "/src/lib/client.ts";
		const { AskCard } = await import(componentUrl);
		const { CommandError } = await import(clientUrl);
		const root = createRoot(document.getElementById("root"));
		const state = window as unknown as {
			sawExpired: boolean;
			sentAsMessage: string | null;
			sends: string[];
		};
		state.sawExpired = false;
		state.sentAsMessage = null;
		state.sends = [];
		new MutationObserver(() => {
			if (document.body.textContent?.includes("This question ended")) state.sawExpired = true;
		}).observe(document.body, { subtree: true, childList: true, characterData: true });
		const ask = {
			askId: "ask_1",
			askedAt: Date.now(),
			questions: [{ id: "storage", question: "Which storage?", options: [{ label: "SQLite" }] }],
		};
		const render = (current: typeof ask | null) =>
			root.render(
				React.createElement(AskCard, {
					ask: current,
					onChat: () => {},
					onSendAsMessage: (text: string) => {
						state.sentAsMessage = text;
					},
					onAnswer: async (askId: string) => {
						state.sends.push(askId);
						render(null);
						await new Promise((done) => setTimeout(done, 200));
						if (outcome === "rejected") {
							throw new CommandError({ code: "invalid_state", message: "no longer waiting" });
						}
					},
				}),
			);
		render(ask);
	}, outcome);
	await page.locator('.ask-card [data-inert="false"]').first().waitFor();
	await page.getByRole("button", { name: /SQLite/ }).click();
	await page.getByRole("button", { name: "Answer", exact: true }).click();
}

test("an answer the server accepts never shows the card as expired", async () => {
	const page = await browser.newPage();
	try {
		await mount(page, "accepted");
		await page.waitForFunction(() => !document.querySelector(".ask-card"));
		expect(
			await page.evaluate(() => (window as unknown as { sawExpired: boolean }).sawExpired),
		).toBe(false);
	} finally {
		await page.close();
	}
}, 60_000);

test("an answer to a question that died keeps the answers to send as a message", async () => {
	const page = await browser.newPage();
	try {
		await mount(page, "rejected");
		await page.getByRole("button", { name: "Answer", exact: true }).click();
		await page.getByText(EXPIRED).waitFor();
		expect(await page.evaluate(() => (window as unknown as { sends: string[] }).sends)).toEqual([
			"ask_1",
		]);
		await page.getByRole("button", { name: "Send as a message" }).click();
		expect(
			await page.evaluate(
				() => (window as unknown as { sentAsMessage: string | null }).sentAsMessage,
			),
		).toBe("Which storage?: SQLite");
	} finally {
		await page.close();
	}
}, 60_000);
