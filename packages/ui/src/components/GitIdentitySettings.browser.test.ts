import { afterAll, beforeAll, expect, test } from "bun:test";
import { setupChromium } from "../../tests/chromium-harness.ts";

const suite = setupChromium();
beforeAll(() => suite.start(), 60_000);
afterAll(() => suite.stop(), 60_000);

type Identity = { name?: string; email?: string; fixed: boolean };
type Page = Awaited<ReturnType<typeof suite.blankPage>>;
type TestWindow = {
	connect: (identity: Identity | null) => void;
	saved: { name: string; email: string }[];
};

test("the git identity is saved once complete and belongs to the connected server", async () => {
	const page: Page = await suite.blankPage();
	const connect = (identity: Identity | null) =>
		page.evaluate((next) => (window as unknown as TestWindow).connect(next), identity);
	const saved = () => page.evaluate(() => (window as unknown as TestWindow).saved);
	try {
		await page.evaluate(async () => {
			const load = (url: string) => import(url);
			const React = (await load("/node_modules/.vite/deps/react.js")).default;
			const { createRoot } = (await load("/node_modules/.vite/deps/react-dom_client.js")).default;
			const { SettingsDialog } = await load("/src/components/SettingsDialog.tsx");
			const { useStore } = await load("/src/store.ts");
			const saved: TestWindow["saved"] = [];
			const connect: TestWindow["connect"] = (identity) =>
				useStore.setState({
					status: "open",
					client: {
						send: async ({ command, name, email }: Record<string, string>) => {
							if (command === "listBrowserSignIns") return { signIns: [] };
							if (command === "getGitIdentity" && identity) return identity;
							if (command === "setGitIdentity" && name && email) {
								saved.push({ name, email });
								return { name, email, fixed: false };
							}
							throw new Error(`Unexpected command: ${command}`);
						},
					},
				});
			Object.assign(window, { connect, saved });
			useStore.setState({ loadProviderAuth: async () => {} });
			connect({ fixed: false });
			createRoot(document.getElementById("root")).render(
				React.createElement(SettingsDialog, { onSet: () => {}, onClose: () => {} }),
			);
		});
		const name = page.getByLabel("Name", { exact: true });
		const email = page.getByLabel("Email", { exact: true });
		const incomplete = page.getByText("Commits need both a name and an email address.");
		await name.fill("Ada");
		await email.focus();
		expect(await incomplete.count()).toBe(0);
		await email.blur();
		await incomplete.waitFor();
		expect(await saved()).toEqual([]);
		await email.fill("ada@example.com");
		await email.blur();
		await incomplete.waitFor({ state: "detached" });
		expect(await saved()).toEqual([{ name: "Ada", email: "ada@example.com" }]);

		await connect({ name: "Grace", email: "grace@example.com", fixed: true });
		await page.getByText("Set by the server's environment.").waitFor();
		await page.getByText("Grace", { exact: true }).waitFor();
		expect(await name.count()).toBe(0);

		await connect(null);
		await page.getByText("Grace", { exact: true }).waitFor({ state: "detached" });
		expect(await page.getByText("Git commits on the server").count()).toBe(0);
	} finally {
		await page.close();
	}
});
