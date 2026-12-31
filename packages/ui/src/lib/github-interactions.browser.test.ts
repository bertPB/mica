import { afterAll, beforeAll, expect, test } from "bun:test";
import { setupChromium } from "../../tests/chromium-harness.ts";

const suite = setupChromium();
beforeAll(() => suite.start(), 60_000);
afterAll(() => suite.stop(), 60_000);

test("pull requests reload for a new link, not for a new order, and keep what they showed", async () => {
	const page = await suite.browser.newPage();
	try {
		await page.clock.install();
		await page.route(suite.origin, (route) =>
			route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }),
		);
		await page.goto(suite.origin);
		await page.evaluate(async () => {
			const reactUrl = "/node_modules/.vite/deps/react.js";
			const domUrl = "/node_modules/.vite/deps/react-dom_client.js";
			const hookUrl = "/src/lib/github-interactions.ts";
			const storeUrl = "/src/store.ts";
			const React = (await import(reactUrl)).default;
			const { createRoot } = (await import(domUrl)).default;
			const { useGitHubDetails, useLoadGitHubDetails } = await import(hookUrl);
			const { useStore } = await import(storeUrl);
			type Ref = { number: number };
			const requests: number[][] = [];
			const harness = {
				requests,
				unreadable: false,
				shown: () => Object.keys(useGitHubDetails.getState().items).length,
				refresh: () =>
					useGitHubDetails.setState((s: { refresh: number }) => ({ refresh: s.refresh + 1 })),
				set: (state: object) => useStore.setState(state),
				session: (id: string, modifiedAt: number, ...numbers: number[]) => ({
					id,
					modifiedAt,
					githubLinks: numbers.map((number) => ({
						owner: "acme",
						repo: "app",
						kind: "pull",
						number,
					})),
				}),
			};
			Object.assign(window, { harness });
			const { session } = harness;
			useStore.setState({
				status: "open",
				selectedSessionId: "a",
				sessions: [session("a", 2, 1, 2), session("b", 1, 3)],
				client: {
					send: async ({ refs }: { refs: Ref[] }) => {
						requests.push(refs.map(({ number }) => number));
						return {
							details: refs.map((ref) =>
								harness.unreadable ? null : { ...ref, title: "T", state: "open", author: null },
							),
						};
					},
				},
			});
			const Probe = () => {
				useLoadGitHubDetails();
				return React.createElement("p", null, "ready");
			};
			createRoot(document.getElementById("root")).render(React.createElement(Probe));
		});
		// biome-ignore lint/suspicious/noExplicitAny: The harness lives in the page.
		type Harness = any;
		const state = () =>
			page.evaluate(async () => {
				await new Promise((resolve) => queueMicrotask(() => resolve(undefined)));
				const { requests, shown } = (window as unknown as { harness: Harness }).harness;
				return { requests: requests.length, last: requests.at(-1), shown: shown() };
			});
		await page.getByText("ready").waitFor();
		await page.clock.runFor(100);
		expect(await state()).toEqual({ requests: 1, last: [1, 2, 3], shown: 3 });

		await page.evaluate(() => {
			const { set, session } = (window as unknown as { harness: Harness }).harness;
			set({
				selectedSessionId: "b",
				sessions: [session("b", 9, 3), session("a", 2, 2, 1)],
			});
		});
		await page.clock.runFor(100);
		expect((await state()).requests).toBe(1);

		await page.evaluate(() => {
			const { set, session } = (window as unknown as { harness: Harness }).harness;
			set({ sessions: [session("b", 9, 3, 4), session("a", 2, 2, 1)] });
		});
		await page.clock.runFor(100);
		expect(await state()).toEqual({ requests: 2, last: [1, 2, 3, 4], shown: 4 });

		await page.evaluate(() => {
			const { harness } = window as unknown as { harness: Harness };
			harness.unreadable = true;
			harness.set({ connectionRevision: 99 });
		});
		await page.clock.runFor(100);
		expect(await state()).toMatchObject({ requests: 3, shown: 4 });

		await page.evaluate(() => (window as unknown as { harness: Harness }).harness.refresh());
		await page.clock.runFor(100);
		expect(await state()).toMatchObject({ requests: 4, shown: 4 });

		await page.clock.runFor(60_000);
		expect((await state()).requests).toBe(5);

		await page.evaluate(() => {
			const { set, session } = (window as unknown as { harness: Harness }).harness;
			set({ sessions: [session("a", 2, 2, 1)] });
		});
		await page.clock.runFor(100);
		expect(await state()).toMatchObject({ requests: 6, shown: 2 });
	} finally {
		await page.close();
	}
});
