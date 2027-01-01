import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ServerUpdate } from "@mica/protocol";
import { setupChromium } from "../../tests/chromium-harness.ts";

const suite = setupChromium();
beforeAll(() => suite.start(), 60_000);
afterAll(() => suite.stop(), 60_000);

type TestWindow = {
	answer: ServerUpdate | null;
	connect: () => void;
	push: (update: ServerUpdate) => void;
};

test("a newer version for the server is offered, with the command that installs it", async () => {
	const page = await suite.blankPage();
	const newer: ServerUpdate = {
		version: "1.1.3",
		newer: {
			version: "1.1.4",
			url: "https://example.com/mica-amd64.deb",
			command: "curl example && sudo apt install ./mica-amd64.deb",
		},
	};
	const connect = (answer: ServerUpdate | null) =>
		page.evaluate((next) => {
			const state = window as unknown as TestWindow;
			state.answer = next;
			state.connect();
		}, answer);
	const offer = page.getByText("Server update 1.1.4");
	const section = page.getByText("This server", { exact: true });
	try {
		await page.evaluate(async () => {
			const load = (url: string) => import(url);
			const React = (await load("/node_modules/.vite/deps/react.js")).default;
			const { createRoot } = (await load("/node_modules/.vite/deps/react-dom_client.js")).default;
			const { SettingsDialog } = await load("/src/components/SettingsDialog.tsx");
			const { ServerUpdateOffer } = await load("/src/components/ServerUpdate.tsx");
			const { useStore } = await load("/src/store.ts");
			const state = window as unknown as TestWindow;
			Object.assign(state, {
				connect: () =>
					useStore.setState({
						status: "open",
						serverUpdate: null,
						client: {
							send: async ({ command }: { command: string }) => {
								if (command === "listBrowserSignIns") return { signIns: [] };
								if (command !== "getServerUpdate") throw new Error(`Unexpected: ${command}`);
								return state.answer;
							},
						},
					}),
				push: (serverUpdate: ServerUpdate) => useStore.setState({ serverUpdate }),
			});
			useStore.setState({ loadProviderAuth: async () => {} });
			createRoot(document.getElementById("root")).render(
				React.createElement(
					React.Fragment,
					null,
					React.createElement(ServerUpdateOffer, { onShow: () => {} }),
					React.createElement(SettingsDialog, { onSet: () => {}, onClose: () => {} }),
				),
			);
		});
		await connect({ version: "1.1.3" });
		await page.getByText("Version 1.1.3").waitFor();
		expect(await offer.count()).toBe(0);

		await page.evaluate((next) => (window as unknown as TestWindow).push(next), newer);
		await offer.waitFor();
		await page.getByText("sudo apt install ./mica-amd64.deb").waitFor();
		expect(await page.locator(".settings-section__title").first().textContent()).toBe(
			"This server",
		);

		await connect(null);
		await offer.waitFor({ state: "detached" });
		expect(await section.count()).toBe(0);
	} finally {
		await page.close();
	}
}, 60_000);
