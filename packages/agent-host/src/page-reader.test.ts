import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { grantAdmission } from "./admission-fixture.ts";
import { connectHost, createHostRuntime, serveHost } from "./index.ts";
import { type FetchedPage, readFetchedPage } from "./page-reader.ts";
import { pageText } from "./page-text.ts";
import { webAccessConfigPath } from "./web-access.ts";

const PARAGRAPH = `<p>${"Some ordinary words in a sentence, with commas. ".repeat(12)}</p>`;
const ARTICLE = `<!doctype html><title>Herons</title><article><h2>Where they nest</h2>${PARAGRAPH.repeat(3)}<p>More at <a href="/reeds">the reeds</a>.</p></article>`;
const NESTED = `${"<div>".repeat(20_000)}<p>deep inside</p>`;

function page(text: string, isHTML = true): FetchedPage {
	return {
		url: "https://birds.test/heron",
		baseUrl: "https://birds.test/heron",
		linkHeader: null,
		isHTML,
		text,
	};
}

/** The longest time in which nothing else could run in this process, in milliseconds. */
async function longestBlock(work: () => Promise<void>): Promise<number> {
	let longest = 0;
	let last = performance.now();
	const lap = () => {
		longest = Math.max(longest, performance.now() - last);
		last = performance.now();
	};
	const timer = setInterval(lap, 10);
	await work();
	clearInterval(timer);
	lap();
	return longest;
}

/*
 * In this process each of the hostile pages below takes from half a minute to hours, in
 * one piece. So a limit of ten seconds tells the two apart on a busy machine too.
 */
const BLOCKED = 10_000;

describe("a page an agent fetches", () => {
	const directory = mkdtempSync(join(tmpdir(), "page-reader-"));
	const pages: Record<string, string> = { "/article": ARTICLE, "/nested": NESTED };
	const site = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (request) =>
			new Response(pages[new URL(request.url).pathname], {
				headers: { "Content-Type": "text/html", Link: '</openapi.json>; rel="service-desc"' },
			}),
	});
	afterAll(async () => {
		await site.stop(true);
		await rm(directory, { recursive: true, force: true });
	});

	test("is read by the tool without holding up its host", async () => {
		const agentDir = join(directory, "agent");
		mkdirSync(agentDir);
		writeFileSync(
			webAccessConfigPath(agentDir),
			JSON.stringify({ ssrf: { allowRanges: ["127.0.0.0/8"] } }),
		);
		const modelRuntime = await ModelRuntime.create({
			authPath: join(directory, "auth.json"),
			modelsPath: null,
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
		const faux = fauxProvider({ provider: "faux", api: "faux", models: [{ id: "faux-1" }] });
		modelRuntime.registerNativeProvider(faux.provider);
		const runtime = await createHostRuntime({
			cwd: directory,
			agentDir,
			sessionsRoot: join(directory, "sessions"),
			modelRuntime,
			settingsManager: SettingsManager.inMemory({
				defaultProvider: "faux",
				defaultModel: "faux-1",
				defaultThinkingLevel: "off",
			}),
			extensions: { subagents: false, mcp: false, marketplace: false, memory: false },
		});
		const server = await serveHost({ runtime, socketPath: join(directory, "host.sock") });
		try {
			const client = await connectHost({
				socketPath: server.socketPath,
				onAdmission: grantAdmission,
			});
			const session = client.session("s");
			await session.open({
				cwd: directory,
				model: { provider: "faux", modelId: "faux-1" },
				tools: ["fetch_content"],
			});
			const results: string[] = [];
			faux.setResponses([
				fauxAssistantMessage(
					["/article", "/nested"].map((path) =>
						fauxToolCall("fetch_content", { url: `${site.url.origin}${path}` }),
					),
					{ stopReason: "toolUse" },
				),
				(context) => {
					for (const message of context.messages) {
						if (message.role !== "toolResult") continue;
						results.push(
							(message as ToolResultMessage).content
								.map((part) => (part.type === "text" ? part.text : ""))
								.join(""),
						);
					}
					return fauxAssistantMessage([fauxText("done")], { stopReason: "stop" });
				},
			]);

			const block = await longestBlock(async () => {
				await session.send({ type: "session.prompt", text: "read both" });
			});

			expect(block).toBeLessThan(BLOCKED);
			const [article, nested] = results;
			expect(article).toContain("## Where they nest");
			expect(article).toContain(`[the reeds](${site.url.origin}/reeds)`);
			expect(article).toContain(`<${site.url.origin}/openapi.json>`);
			expect(nested).toContain("Reading the structure of this page was stopped");
			expect(nested).toContain("deep inside");
		} finally {
			await server.stop();
			await runtime.shutdown();
		}
	}, 180_000);

	test("gives its plain text when its shape takes too long", async () => {
		const attributes = Array.from({ length: 100_000 }, (_, index) => `a${index}="v"`).join(" ");
		const hostile = {
			attributes: `<div ${attributes}>${PARAGRAPH.repeat(20)}</div>`,
			brokenLists: "<ul><li>Some ordinary words".repeat(10_000),
			siblings: `${PARAGRAPH.repeat(20)}${"x<br>".repeat(400_000)}`,
		};
		const block = await longestBlock(async () => {
			await Promise.all(
				Object.values(hostile).map(async (html) => {
					const result = await readFetchedPage(page(`<html><body>${html}`));
					expect(result.error).toBeNull();
					expect(result.content).toContain("Reading the structure of this page was stopped");
					expect(result.content).toContain("Some ordinary words");
				}),
			);
		});
		expect(block).toBeLessThan(BLOCKED);
	}, 180_000);

	test("stops being read when the user stops the turn", async () => {
		const stop = new AbortController();
		const reading = readFetchedPage(page(NESTED), stop.signal);
		await Bun.sleep(1_000);
		const stopped = performance.now();
		stop.abort();
		// It settles once the worker has closed its output, so the worker is gone as well.
		await expect(reading).rejects.toThrow("abort");
		expect(performance.now() - stopped).toBeLessThan(BLOCKED);
	}, 60_000);

	test("cannot come back larger than a download may be", async () => {
		const result = await readFetchedPage(page('"data:x" '.repeat(100_000), false));
		expect(result.content).toContain("Only this much of it was kept");
		expect(result.content.length).toBeLessThan(5.3 * 1024 * 1024);
	}, 60_000);
});

describe("the plain text of a page", () => {
	test("keeps the words and leaves out scripts, styles and comments", () => {
		expect(
			pageText(
				"<title>Herons</title><style>p{}</style><script>if (a < b) c()</script><!-- no --><style-guide>Birds</style-guide><h1>One <em>two</em></h1>\n\n<p>3 < 4 &amp; caf&#233; &#x1F426;&nbsp;&copy;</p>",
			),
		).toBe("Herons\nBirds\nOne two\n3 < 4 & café 🐦 &copy;");
	});

	test("takes a time that depends on the length alone", () => {
		const started = performance.now();
		for (const part of [
			"<script ",
			"<script>",
			"<!--",
			"</script ",
			"<",
			"<a",
			"&",
			"&#",
			" ",
			" \n",
			"\t<",
		]) {
			pageText(part.repeat(Math.floor(5_000_000 / part.length)));
		}
		expect(performance.now() - started).toBeLessThan(60_000);
	}, 600_000);
});
