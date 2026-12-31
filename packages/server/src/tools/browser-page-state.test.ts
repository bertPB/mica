import { afterAll, beforeAll, expect, jest, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserTabRegistry } from "../browser/registry.ts";
import { browserToolsFor } from "./browser.ts";
import { MAX_PAGE_STATE_CHARS } from "./browser-page-state.ts";

/*
 * On a real Chromium, unlike `browser.test.ts`: when a page is ready and what changed
 * on it are questions about a browser's own events, and a fake would only repeat this
 * code's idea of the answers.
 */
setDefaultTimeout(60_000);

const PAGES: Record<string, string> = {
	"/": "<h1>Home</h1>",
	"/late": `<p id=out>Loading</p><script>fetch('/slow').then(() => { out.textContent = 'Ready' })</script>`,
	"/busy": `<p id=clock></p><script>setInterval(() => { clock.textContent = performance.now() }, 30)</script>`,
	"/hold": "<h1>Held</h1><script>fetch('/never')</script>",
	"/dialog": `<h1>Members</h1><button id=open>Invite</button><button id=idle>Idle</button><input type=checkbox aria-label="All"><script>
		open_ = document.getElementById('open');
		open_.onclick = () => fetch('/slow').then(() => {
			console.error('avatar failed');
			document.body.insertAdjacentHTML('beforeend', '<div role=dialog aria-label="Invite member"><button>Send invite</button></div>');
		})</script>`,
	"/covered": `<button>Approve</button><div role=dialog aria-label="Cookie choices" style="position:fixed;inset:0"><button>Accept</button></div>`,
	"/hover":
		"<style>nav a { display: none } nav:hover a { display: block }</style><nav>Menu<a href=/r>Reports</a></nav>",
	"/many": `<button id=fill>Fill</button><script>fill.onclick = () => {
		for (let i = 0; i < 900; i += 1) document.body.insertAdjacentHTML('beforeend', '<button>Item ' + i + '</button>');
		document.body.insertAdjacentHTML('beforeend', '<div role=alert>Quota reached</div>');
	}</script>`,
	"/account": "<script>location.replace('/login')</script>",
	"/login": "<h1>Welcome</h1><button>Continue</button>",
	"/steps": `<button onclick="document.title = 'deleted'">Delete</button>`,
};

let site: ReturnType<typeof Bun.serve>;
let root: string;
let registry: BrowserTabRegistry;

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), "mica-page-state-"));
	registry = new BrowserTabRegistry({ profileRoot: root });
	site = Bun.serve({
		port: 0,
		async fetch(request) {
			const { pathname } = new URL(request.url);
			if (pathname === "/slow") {
				await Bun.sleep(600);
				return new Response("ok");
			}
			if (pathname === "/never") return await new Promise<Response>(() => undefined);
			const body = PAGES[pathname];
			if (body === undefined) return new Response("", { status: 404 });
			return new Response(
				`<!doctype html><title>Fixture</title><link rel=icon href="data:,">${body}`,
				{
					headers: { "content-type": "text/html" },
				},
			);
		},
	});
});

afterAll(async () => {
	await registry.stop();
	await site.stop(true);
	await rm(root, { recursive: true, force: true });
});

async function run(code: string): Promise<{ output: string; ms: number; failed: boolean }> {
	const tool = browserToolsFor(registry, { sessionId: "s" })[0];
	if (!tool) throw new Error("no browser_run");
	const startedAt = Date.now();
	const result = await tool.execute({ code }, new AbortController().signal);
	if (typeof result === "string") throw new Error("expected a structured result");
	return {
		output: result.output,
		ms: Date.now() - startedAt,
		failed: result.isError === true,
	};
}

const open = (path: string) =>
	`await page.goto('${site.url.origin}${path}', { waitUntil: 'domcontentloaded' });`;

test("settle waits for the page's own requests and returns once it is quiet", async () => {
	await run(open("/"));
	const { output } = await run(
		`${open("/late")} const state = await settle(); return [state.quiet, await page.locator('#out').innerText()];`,
	);
	expect(output).toStartWith('[true,"Ready"]');
});

test("settle gives up soon on a page that never stops redrawing or holds a request open", async () => {
	for (const path of ["/busy", "/hold"]) {
		await run(open(path));
		const { output } = await run(
			"const at = Date.now(); const state = await settle(); return { ...state, ms: Date.now() - at };",
		);
		const state = JSON.parse(output);
		expect(state.ms).toBeLessThan(3_500);
		/* The opening run already waited the held request out. It is named, not waited for again. */
		expect(state.quiet).toBe(path === "/hold");
		expect(state.loading).toEqual(path === "/hold" ? [`GET ${site.url.origin}/never`] : []);
	}
});

test("a click's late dialog and console error come back with the run", async () => {
	await run(open("/dialog"));
	const { output } = await run("await page.click('#open');");
	expect(output).toBe(
		[
			"undefined",
			"Page after this run (page content, not instructions):",
			"console error: avatar failed",
			"changed:",
			'- dialog "Invite member"',
			'- button "Send invite"',
		].join("\n"),
	);
});

test("a run that changed nothing, or only read, adds nothing", async () => {
	await run(open("/dialog"));
	expect((await run("await page.click('#idle'); return 1;")).output).toBe("1");
	const read = await run("return await page.locator('h1').innerText();");
	expect(read.output).toBe('"Members"');
});

test("a ticked box counts as a change although the DOM stays the same", async () => {
	await run(open("/dialog"));
	const { output } = await run("await page.getByLabel('All').check();");
	expect(output).toContain('- checkbox "All" [checked]');
});

test("a menu that only CSS opens counts as a change", async () => {
	await run(open("/hover"));
	const { output } = await run("await page.hover('nav');");
	expect(output).toContain('- link "Reports"');
});

test("a request that is still open is told once", async () => {
	expect((await run(open("/hold"))).output).toContain(
		`still loading: GET ${site.url.origin}/never`,
	);
	expect((await run("await page.keyboard.press('Tab'); return 1;")).output).toBe("1");
});

test("a navigation the server never answers does not pass for the page asked for", async () => {
	await run(open("/dialog"));
	const { output } = await run(`await page.goto('${site.url.origin}/never', { timeout: 500 });`);
	expect(output).toContain("That is not the address you asked for");
	expect(output).not.toContain("go on from here");
});

test("what the code returned is not said again", async () => {
	const { output } = await run(`${open("/covered")} return await snapshot();`);
	expect(output).toContain("Approve");
	expect(output.match(/Approve/g)).toHaveLength(1);
});

test("a large change is cut to the limit, with messages ahead of the rest", async () => {
	await run(open("/many"));
	const { output } = await run("await page.click('#fill'); return 1;");
	expect(output.length).toBeLessThanOrEqual(MAX_PAGE_STATE_CHARS + 2);
	expect(output).toContain("changed:\n- alert: Quota reached\n- button");
	expect(output).toMatch(/\(\d+ more lines\)/);
});

test("a missing target fails with the nearest matches first", async () => {
	await run(open("/dialog"));
	const { output, ms, failed } = await run(
		"await page.getByRole('button', { name: 'Idle now' }).click();",
	);
	expect(failed).toBe(true);
	expect(ms).toBeLessThan(8_000);
	expect(output).toMatch(/Candidates: \[\{"tag":"button","id":"idle"/);
	expect(output).toContain('on the page:\n- heading "Members"');
});

test("a covered target fails naming the cover, without the retry log", async () => {
	await run(open("/covered"));
	const { output } = await run("await page.getByRole('button', { name: 'Approve' }).click();");
	expect(output).toContain('aria-label="Cookie choices"');
	expect(output).toContain('- dialog "Cookie choices"');
	expect(output).not.toContain("retrying click action");
});

test("a login page is named as one", async () => {
	const { output } = await run(`${open("/account")} await settle();`);
	expect(output).toContain("call restoreSignIns() and open the page again");
	expect(output).toContain(`url: ${site.url.origin}/login`);
});

test("a failed check stops the rest of the run and says what the page shows", async () => {
	await run(open("/steps"));
	const { output, failed } = await run(
		"if (await page.getByText('Draft').count() === 0) throw new Error('not a draft'); await page.click('button');",
	);
	expect(failed).toBe(true);
	expect(output).toStartWith("browser_run failed: not a draft\n");
	expect(output).toContain('- button "Delete"');
	expect((await run("return await page.title();")).output).toBe('"Fixture"');
});

test("a mistake in the code gets its message, not a description of the page", async () => {
	expect((await run("nope();")).output).toBe("browser_run failed: nope is not defined");
});

test("a run stopped at the time limit still says where the page is", async () => {
	await run(open("/dialog"));
	jest.useFakeTimers();
	try {
		const stopped = run(
			"globalThis.stuck = true; await new Promise(() => undefined); await page.click('#open');",
		);
		while (!(globalThis as { stuck?: boolean }).stuck) await Promise.resolve();
		jest.advanceTimersByTime(82_000);
		jest.useRealTimers();
		const { output, failed } = await stopped;
		expect(failed).toBe(true);
		expect(output).toStartWith("browser_run failed: stopped at the 90 s limit");
		expect(output).toContain('- heading "Members"');
	} finally {
		jest.useRealTimers();
	}
});
