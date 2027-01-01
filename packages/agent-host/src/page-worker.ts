/**
 * Reads one fetched page in a process of its own. `page-reader.ts` starts it and may end
 * it at any moment, so it writes the plain text first and the good result after it.
 */

import type { FetchedPage, ReadPage } from "./page-reader.ts";
import { pageText } from "./page-text.ts";

// Not literal, so that the type check leaves the package's own sources alone.
const PACKAGE = "pi-web-access";
const { readPage } = (await import(`${PACKAGE}/extract.ts`)) as {
	readPage: (page: FetchedPage) => Promise<ReadPage>;
};
const { sanitizeInlineDataUris } = (await import(`${PACKAGE}/data-uri-sanitize.ts`)) as {
	sanitizeInlineDataUris: (text: string, source: string) => { text: string };
};

/** As much as a page may be to download. Reading can make it many times longer. */
const MAX_CHARS = 5 * 1024 * 1024;

/** The host does this as well, but there a page full of `data:` addresses takes seconds. */
function bounded(content: string): string {
	const { text } = sanitizeInlineDataUris(content, "page");
	return text.length > MAX_CHARS
		? `${text.slice(0, MAX_CHARS)}\n\n[The page goes on. Only this much of it was kept.]`
		: text;
}

async function send(result: ReadPage): Promise<void> {
	await Bun.write(
		Bun.stdout,
		`${JSON.stringify({ ...result, content: bounded(result.content) })}\n`,
	);
}

// Defuddle logs a failed conversion, and standard output is for the results.
console.log = console.error;

const page = (await Bun.stdin.json()) as FetchedPage;
if (page.isHTML) {
	await send({ url: page.url, title: "", content: pageText(page.text), error: null });
}
await send(await readPage(page));
