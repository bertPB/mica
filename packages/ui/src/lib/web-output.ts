/**
 * What a `web_search` or `fetch_content` call says about itself.
 *
 * Both tools answer the model in prose and hand the client the same thing as data.
 * Read as data, a search is a provider and a list of pages, and a fetch is one page
 * with a title. Read as prose, both are a wall of text with the links spelled out
 * inside it, which is what the transcript showed before this.
 *
 * The provider matters more than it looks. `pi-web-access` picks one from a chain of
 * more than twenty and falls through on failure, so the name is the difference
 * between "Exa answered" and "everything before Exa was down".
 */

/** One page a search cited, or a page a fetch read. */
export type WebSource = {
	title: string;
	url: string;
	/** The bare host, worked out once here rather than in a render pass. */
	host: string;
};

/** One query inside a search, with whichever provider answered it. */
export type WebSearchQuery = {
	query: string;
	/** Null when the call failed before a provider answered. */
	provider: string | null;
	sources: WebSource[];
};

export type WebSearchDetails = {
	kind: "search";
	queries: WebSearchQuery[];
	/** Distinct providers that answered, in the order they first appear. */
	providers: string[];
	sourceCount: number;
	/** The written answer, with the tool's own source list taken out of it. */
	answer: string | null;
};

export type WebFetchDetails = {
	kind: "fetch";
	sources: WebSource[];
	/** The page title, when the fetch found one. */
	title: string | null;
	/** Characters retrieved, which is not how much reached the transcript. */
	totalChars: number | null;
};

export type WebDetails = WebSearchDetails | WebFetchDetails;

/**
 * A source block as the search tool writes it, and the footer after the last one.
 *
 * Both are replaced by the rendered list, so leaving them in would print every link
 * twice. The shapes are exact rather than guessed: `formatSearchSummary` joins the
 * answer to its sources with this separator, and the tool appends the stored-result
 * line for the model to quote back when it wants the full text.
 */
const SOURCE_BLOCK = /\n\n---\n\n\*\*Sources:\*\*\n[\s\S]*?(?=\n\n## Query: "|$)/g;
const STORED_FOOTER = /\n*---\nResults stored as responseId[\s\S]*$/;

/**
 * The written part of a search result.
 *
 * Returns null when nothing is left, which happens when a search found pages but the
 * provider wrote no prose. An empty answer block is worse than none.
 */
function answerFrom(output: string | undefined): string | null {
	if (output === undefined || output.length === 0) return null;
	const prose = output.replace(STORED_FOOTER, "").replace(SOURCE_BLOCK, "").trim();
	return prose.length > 0 ? prose : null;
}

function str(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * The host of a page we are willing to link to.
 *
 * Undefined for anything that is not plain web traffic. These addresses come from a
 * search provider, so they are somebody else's strings arriving in an `href`, and
 * `data:` and `javascript:` both run in this origin when followed. Only `http` and
 * `https` navigate away, which is the only thing a source link should ever do.
 *
 * `www.` goes from what is shown, because it is four characters that never tell
 * anyone anything.
 */
function hostOf(url: string): string | undefined {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return undefined;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
	return parsed.hostname.replace(/^www\./, "");
}

function readSource(value: unknown): WebSource | undefined {
	if (!value || typeof value !== "object") return undefined;
	const row = value as Record<string, unknown>;
	const url = str(row.url);
	if (!url) return undefined;
	const host = hostOf(url);
	if (host === undefined) return undefined;
	const title = str(row.title);
	/*
	 * This provider writes "N/A" where it has no title, and that is worse than
	 * nothing: it reads as a real heading. The URL says more.
	 */
	const usable = title && title !== "N/A" ? title : url;
	return { title: usable, url, host };
}

function readSources(value: unknown): WebSource[] {
	if (!Array.isArray(value)) return [];
	const sources: WebSource[] = [];
	for (const entry of value) {
		const source = readSource(entry);
		if (source) sources.push(source);
	}
	return sources;
}

/**
 * Narrow a `web_search` result to its providers and pages.
 *
 * `queryDetails` only exists because we patch it in, so an unpatched install returns
 * null here and the row falls back to its text. That is the same fallback every
 * other unrecognised tool gets, rather than an empty frame that looks broken.
 */
function asWebSearch(
	record: Record<string, unknown>,
	output: string | undefined,
): WebSearchDetails | null {
	if (!Array.isArray(record.queryDetails)) return null;

	const queries: WebSearchQuery[] = [];
	const providers: string[] = [];
	let sourceCount = 0;
	for (const entry of record.queryDetails) {
		if (!entry || typeof entry !== "object") continue;
		const row = entry as Record<string, unknown>;
		const query = str(row.query);
		if (!query) continue;
		const provider = str(row.provider) ?? null;
		if (provider !== null && !providers.includes(provider)) providers.push(provider);
		const sources = readSources(row.sources);
		sourceCount += sources.length;
		queries.push({ query, provider, sources });
	}
	if (queries.length === 0) return null;

	return { kind: "search", queries, providers, sourceCount, answer: answerFrom(output) };
}

/**
 * Narrow a `fetch_content` result to the page it read.
 *
 * `urls` is the argument echoed back, so it is present even when the fetch failed.
 * A failed fetch still gets a row with its link, which is what a reader wants to
 * see: the address that did not answer.
 */
function asWebFetch(record: Record<string, unknown>): WebFetchDetails | null {
	if (!Array.isArray(record.urls) || record.urls.length === 0) return null;
	/*
	 * A fetch that read nothing keeps its text. The tool reports a refusal or a
	 * timeout as ordinary output, and a row showing only the address it was given
	 * would look like it worked.
	 */
	if (record.successful === 0) return null;

	const title = str(record.title) ?? null;
	const sources: WebSource[] = [];
	for (const entry of record.urls) {
		const url = str(entry);
		if (!url) continue;
		const host = hostOf(url);
		if (host === undefined) continue;
		/* One page keeps its title. Several share a call and none of them owns it. */
		const named = record.urls.length === 1 && title ? title : url;
		sources.push({ title: named, url, host });
	}
	if (sources.length === 0) return null;

	return {
		kind: "fetch",
		sources,
		title,
		totalChars: typeof record.totalChars === "number" ? record.totalChars : null,
	};
}

/** Narrow an unknown tool result to whichever web shape it is, or null. */
export function asWebDetails(
	toolName: string,
	details: unknown,
	output?: string,
): WebDetails | null {
	if (!details || typeof details !== "object") return null;
	const record = details as Record<string, unknown>;
	if (toolName === "web_search") return asWebSearch(record, output);
	if (toolName === "fetch_content") return asWebFetch(record);
	return null;
}

/** How much a folded web card is holding. */
export function summarizeWeb(details: WebDetails): string {
	if (details.kind === "fetch") {
		const [first] = details.sources;
		if (details.sources.length > 1) return `${details.sources.length} pages`;
		return first ? first.host : "no page";
	}
	return `${details.sourceCount} ${details.sourceCount === 1 ? "source" : "sources"}`;
}
