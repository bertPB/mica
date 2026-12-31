import { afterAll, beforeAll, expect, test } from "bun:test";
import { setupChromium } from "./chromium-harness.ts";

const suite = setupChromium();
beforeAll(() => suite.start(), 60_000);
afterAll(() => suite.stop(), 60_000);

test("Escape closes the question on top, then the dialog under it", async () => {
	const page = await suite.blankPage();
	try {
		await page.evaluate(async () => {
			const load = (url: string) => import(url);
			const React = (await load("/node_modules/.vite/deps/react.js")).default;
			const { createRoot } = (await load("/node_modules/.vite/deps/react-dom_client.js")).default;
			const { Modal } = await load("/src/components/ui/Modal.tsx");
			const { useConfirm } = await load("/src/components/ui/ConfirmDialog.tsx");
			const Fixture = () => {
				const [open, setOpen] = React.useState(true);
				const [ask, question] = useConfirm();
				return React.createElement(
					Modal,
					{ width: "form", open, onClose: () => setOpen(false), "aria-label": "Below" },
					React.createElement(
						"button",
						{ type: "button", onClick: () => void ask({ title: "Delete it?", action: "Delete" }) },
						"Ask",
					),
					question,
				);
			};
			createRoot(document.getElementById("root")).render(React.createElement(Fixture));
		});
		const ask = page.getByRole("button", { name: "Ask", exact: true });
		const question = page.getByRole("dialog", { name: "Delete it?" });
		await ask.click();
		await question.waitFor();
		await page.keyboard.press("Escape");
		await question.waitFor({ state: "detached" });
		expect(await ask.evaluate((element) => element === document.activeElement)).toBe(true);
		await page.keyboard.press("Escape");
		await ask.waitFor({ state: "detached" });
	} finally {
		await page.close();
	}
}, 60_000);

test("a dialog that its owner drops is out of the way at once, and a copy shows it going", async () => {
	const page = await suite.blankPage();
	try {
		await page.evaluate(async () => {
			const load = (url: string) => import(url);
			const React = (await load("/node_modules/.vite/deps/react.js")).default;
			const { createRoot } = (await load("/node_modules/.vite/deps/react-dom_client.js")).default;
			const { Modal } = await load("/src/components/ui/Modal.tsx");
			const stylesUrl = "/src/index.css";
			await import(stylesUrl);
			const Fixture = () => {
				const [open, setOpen] = React.useState(true);
				return React.createElement(
					"main",
					{ style: { height: "100%" } },
					open
						? React.createElement(Modal, { width: "form", onClose: () => setOpen(false) }, "Words")
						: null,
				);
			};
			createRoot(document.getElementById("root")).render(
				React.createElement(React.StrictMode, null, React.createElement(Fixture)),
			);
		});
		await page.getByText("Words").waitFor();
		expect(await page.locator("[data-ghost]").count()).toBe(0);
		const after = await page.evaluate(
			() =>
				new Promise((resolve) => {
					const look = () => {
						if (document.querySelector(".modal-root:not([data-ghost])"))
							return requestAnimationFrame(look);
						resolve({
							copy: document.querySelector("[data-ghost]")?.textContent,
							under: document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.tagName,
						});
					};
					document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
					look();
				}),
		);
		expect(after).toEqual({ copy: "Words", under: "MAIN" });
		await page.locator(".modal-root").waitFor({ state: "detached" });
	} finally {
		await page.close();
	}
}, 60_000);

test("a dialog that steps back a level on close stays open and closes next time", async () => {
	const page = await suite.blankPage();
	try {
		await page.evaluate(async () => {
			const load = (url: string) => import(url);
			const React = (await load("/node_modules/.vite/deps/react.js")).default;
			const { createRoot } = (await load("/node_modules/.vite/deps/react-dom_client.js")).default;
			const { Modal } = await load("/src/components/ui/Modal.tsx");
			const Fixture = () => {
				const [level, setLevel] = React.useState(2);
				if (level === 0) return null;
				return React.createElement(
					Modal,
					{ width: "record", onClose: () => setLevel((current: number) => current - 1) },
					`Level ${level}`,
				);
			};
			createRoot(document.getElementById("root")).render(React.createElement(Fixture));
		});
		await page.getByText("Level 2").waitFor();
		await page.keyboard.press("Escape");
		await page.getByText("Level 1").waitFor();
		await page.keyboard.press("Escape");
		await page.locator(".modal-root").waitFor({ state: "detached" });
	} finally {
		await page.close();
	}
}, 60_000);
