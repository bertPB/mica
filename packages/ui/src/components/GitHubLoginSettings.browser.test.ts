import { afterAll, beforeAll, expect, test } from "bun:test";
import type { GitHubLogin } from "@mica/protocol";
import { setupChromium } from "../../tests/chromium-harness.ts";

const suite = setupChromium();
beforeAll(() => suite.start(), 60_000);
afterAll(() => suite.stop(), 60_000);

type TestWindow = {
	/** What the server answers next, or null for one that does not know the commands. */
	answer: GitHubLogin | null;
	connect: () => void;
	push: (login: GitHubLogin) => void;
	sent: string[];
	opened: string[];
};

test("Settings signs the server in to GitHub and out again", async () => {
	const page = await suite.blankPage();
	const answer = (login: GitHubLogin | null) =>
		page.evaluate((next) => {
			(window as unknown as TestWindow).answer = next;
		}, login);
	const connect = async (login: GitHubLogin | null) => {
		await answer(login);
		await page.evaluate(() => (window as unknown as TestWindow).connect());
	};
	const push = (login: GitHubLogin) =>
		page.evaluate((next) => (window as unknown as TestWindow).push(next), login);
	const sent = () => page.evaluate(() => (window as unknown as TestWindow).sent);
	const button = (name: string) => page.getByRole("button", { name, exact: true });
	const nobody: GitHubLogin = { signedIn: false, fixed: false };
	const ada: GitHubLogin = { signedIn: true, account: "ada", fixed: false };
	const account = page.locator(".settings-row__value", { hasText: "ada" });
	const consequence = page.getByText("everything your GitHub account can");
	try {
		await page.evaluate(async () => {
			const load = (url: string) => import(url);
			const React = (await load("/node_modules/.vite/deps/react.js")).default;
			const { createRoot } = (await load("/node_modules/.vite/deps/react-dom_client.js")).default;
			const { SettingsDialog } = await load("/src/components/SettingsDialog.tsx");
			const { useStore } = await load("/src/store.ts");
			const state = window as unknown as TestWindow;
			Object.assign(state, {
				connect: () =>
					useStore.setState({
						status: "open",
						githubLogin: null,
						client: {
							send: async ({ command }: { command: string }) => {
								if (command === "listBrowserSignIns") return { signIns: [] };
								if (!command.includes("GitHub") || !state.answer)
									throw new Error(`Unexpected command: ${command}`);
								if (command !== "getGitHubLogin") state.sent.push(command);
								return state.answer;
							},
						},
					}),
				push: (githubLogin: GitHubLogin) => useStore.setState({ githubLogin }),
				sent: [],
				opened: [],
				__micaOpenExternal: async (url: string) => state.opened.push(url),
			});
			useStore.setState({ loadProviderAuth: async () => {} });
			createRoot(document.getElementById("root")).render(
				React.createElement(SettingsDialog, { onSet: () => {}, onClose: () => {} }),
			);
		});
		await connect(nobody);
		await consequence.waitFor();
		await answer({
			...nobody,
			signIn: { code: "AB12-CD34", url: "https://github.com/login/device" },
		});
		await button("Sign in to GitHub").click();
		await page.getByText("AB12-CD34", { exact: true }).waitFor();
		await button("Open github.com").click();
		expect(await page.evaluate(() => (window as unknown as TestWindow).opened)).toEqual([
			"https://github.com/login/device",
		]);

		await push({ ...nobody, error: "The code ran out before it was entered on GitHub." });
		await page.getByText("The code ran out").waitFor();
		await push(ada);
		await account.waitFor();
		expect(await consequence.count()).toBe(0);

		await button("Sign out").click();
		expect(await sent()).toEqual(["startGitHubSignIn"]);
		await answer(nobody);
		const question = page.getByRole("dialog", { name: "Sign out of GitHub?" });
		await question.getByText("Sign out", { exact: true }).click();
		await question.waitFor({ state: "detached" });
		await button("Sign in to GitHub").waitFor();
		expect(await sent()).toEqual(["startGitHubSignIn", "signOutOfGitHub"]);

		await push({ ...ada, rejected: true });
		await button("Sign in again").waitFor();

		await connect({ ...ada, fixed: true });
		await page.getByText("Set when the server starts").waitFor();
		await account.waitFor();
		expect(await button("Sign out").count()).toBe(0);
		expect(await button("Sign in to GitHub").count()).toBe(0);

		await connect(null);
		await account.waitFor({ state: "detached" });
		expect(await page.getByRole("heading", { name: "GitHub", exact: true }).count()).toBe(0);
	} finally {
		await page.close();
	}
});
