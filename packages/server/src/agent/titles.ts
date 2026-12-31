/**
 * Session titles.
 *
 * omp deliberately does not title sessions for us. `main.ts` sets `PI_NO_TITLE=1`
 * whenever the mode is `rpc`, `rpc-ui`, or `acp`, which switches off the title
 * generator that the terminal UI relies on. So every non-interactive host is expected
 * to name its own sessions, and an untitled session stays untitled forever.
 *
 * These are pure functions so the rules can be tested without a child.
 */

/** Longest title we will generate. Long enough to be useful, short enough to read. */
const MAX_GENERATED = 60;

/** Hard ceiling on any title, generated or typed. omp trims further if it wants. */
const MAX_TITLE = 200;

/** Maximum characters supplied to the local title model. */
const MAX_TINY_MESSAGE_CHARS = 2_000;

/** Greeting, acknowledgement and filler tokens that carry no task signal. */
const FILLER_TITLE_TOKENS = new Set<string>([
	"hi",
	"hii",
	"hiii",
	"hiya",
	"hey",
	"heya",
	"hello",
	"helo",
	"hullo",
	"yo",
	"ya",
	"sup",
	"wassup",
	"whatsup",
	"howdy",
	"greetings",
	"hola",
	"ciao",
	"aloha",
	"gm",
	"gn",
	"good",
	"morning",
	"afternoon",
	"evening",
	"night",
	"day",
	"thanks",
	"thank",
	"thx",
	"ty",
	"tysm",
	"cheers",
	"please",
	"pls",
	"plz",
	"ok",
	"okay",
	"okey",
	"k",
	"kk",
	"yep",
	"yes",
	"yeah",
	"yup",
	"nope",
	"no",
	"nah",
	"sure",
	"cool",
	"nice",
	"great",
	"awesome",
	"perfect",
	"lol",
	"lmao",
	"haha",
	"hehe",
	"test",
	"tests",
	"testing",
	"ping",
	"pong",
	"there",
	"you",
	"u",
	"hmm",
	"hmmm",
	"um",
	"uh",
	"so",
	"well",
	"anyway",
	"continue",
]);

const TITLE_WORD = /[\p{L}\p{N}]+/gu;
const FENCED_CODE_BLOCK = /```+[\s\S]*?(?:```+|$)/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequences are the input being removed.
const ANSI_ESCAPE = /\u001b\[[0-9;]*m/g;
const XML_BLOCK = /<([a-zA-Z][\w-]*)(?:\s[^>]*)?>[\s\S]*?<\/\1>/g;
const LONG_HEX_RUN = /\b[0-9a-fA-F]{12,}\b/g;
const SHORT_HASH_CHARS = 7;
const MIN_STRIPPED_TITLE_CHARS = 12;
const MAX_GENERATED_WORDS = 7;
const GITHUB_WORK_ITEM_URL =
	/\b(?:https?:\/\/)?(?:www\.)?github\.com\/[^/\s]+\/[^/\s]+\/(issues|pulls?)\/(\d+)(?=$|[\s/?#),.;:>])/iu;
const GITHUB_WORK_ITEM_URLS = new RegExp(GITHUB_WORK_ITEM_URL.source, "giu");
const SPELLED_WORK_ITEM = /\b(issue|pr|pull request)\s*#?(\d+)\b/iu;
const REVIEW_WORDING = /\b(?:review\w*|check|look (?:at|over)|go over)\b/iu;
/** Make arbitrary text safe to pass as `/rename <title>`. */
export function normalizeTitle(raw: string): string {
	return raw.replace(/\s+/gu, " ").trim().slice(0, MAX_TITLE);
}

/** Drop terminal color escape sequences before giving text to the tiny model. */
export function stripAnsi(message: string): string {
	return message.replace(ANSI_ESCAPE, "");
}

/** Remove paired XML/tool envelopes while leaving ordinary inline tags alone. */
export function stripXmlBlocks(message: string): string {
	return message.replace(XML_BLOCK, " ");
}

/** Keep a recognizable short prefix instead of a full commit hash. */
export function shortenHashes(message: string): string {
	return message.replace(LONG_HEX_RUN, (match) => match.slice(0, SHORT_HASH_CHARS));
}

/** Preserve both ends when a message exceeds the tiny model's input bound. */
export function truncateTinyMessage(message: string): string {
	if (message.length <= MAX_TINY_MESSAGE_CHARS) return message;
	let omitted = message.length - MAX_TINY_MESSAGE_CHARS;
	let marker = "";
	let headChars = 0;
	let tailChars = 0;
	for (let pass = 0; pass < 2; pass += 1) {
		marker = `\n[… ${omitted} chars omitted …]\n`;
		const keptChars = Math.max(0, MAX_TINY_MESSAGE_CHARS - marker.length);
		headChars = Math.ceil((keptChars * 2) / 3);
		tailChars = keptChars - headChars;
		omitted = message.length - headChars - tailChars;
	}
	marker = `\n[… ${omitted} chars omitted …]\n`;
	return `${message.slice(0, headChars)}${marker}${message.slice(-tailChars)}`;
}

/** Remove fenced code, which tiny models tend to copy instead of summarizing. */
export function stripCodeBlocks(message: string): string {
	const cleaned = message
		.replace(FENCED_CODE_BLOCK, " ")
		.replace(/[ \t]+/gu, " ")
		.replace(/\n{3,}/gu, "\n\n")
		.trim();
	return cleaned.length >= MIN_STRIPPED_TITLE_CHARS ? cleaned : message;
}

/** Clean terminal, markup, hash and code noise without applying the length bound. */
export function cleanTinyMessage(message: string): string {
	return stripCodeBlocks(shortenHashes(stripXmlBlocks(stripAnsi(message))));
}

/** Apply the tiny-model cleanup and middle-truncation policy. */
export function preprocessTinyMessage(message: string): string {
	return truncateTinyMessage(cleanTinyMessage(message));
}

interface WorkItemReference {
	reference: string;
	isPullRequest: boolean;
}

function workItemReference(text: string): WorkItemReference | null {
	const url = text.match(GITHUB_WORK_ITEM_URL);
	if (url?.[1] && url[2]) {
		return { reference: `#${url[2]}`, isPullRequest: url[1].toLowerCase() !== "issues" };
	}
	const spelled = text.match(SPELLED_WORK_ITEM);
	if (spelled?.[1] && spelled[2]) {
		return { reference: `#${spelled[2]}`, isPullRequest: spelled[1].toLowerCase() !== "issue" };
	}
	return null;
}

/** Extract the short reference from a GitHub URL or a spelled-out issue or PR number. */
export function githubReferenceFromText(text: string): string | null {
	return workItemReference(text)?.reference ?? null;
}

function withoutReference(title: string, reference: string): string {
	const number = reference.slice(1);
	return normalizeTitle(
		title.replace(new RegExp(`(?:\\b(?:issue|pr|pull request)\\s*)?#?\\b${number}\\b`, "giu"), " "),
	).replace(/^[\s,;:-]+|[\s,;:-]+$/gu, "");
}

/** Put the work-item number first and, for a pull-request review, "Review" second. */
function prefixWorkItem(title: string, sourceText: string): string {
	const item = workItemReference(preprocessTinyMessage(sourceText));
	if (!item) return title;
	let rest = withoutReference(title, item.reference);
	const review = item.isPullRequest && REVIEW_WORDING.test(sourceText);
	if (review) {
		rest = rest.replace(/^review\w*\s*(?:of\s+)?/iu, "");
		const firstWord = rest.match(TITLE_WORD)?.[0] ?? "";
		const isName = new RegExp(`\\b${firstWord}\\b`, "u").test(sourceText.replace(/^\s*\S+/u, ""));
		if (firstWord && !isName) rest = `${rest.charAt(0).toLowerCase()}${rest.slice(1)}`;
	}
	return normalizeTitle([item.reference, review ? "Review" : "", rest].join(" "));
}

/** Reject messages whose meaningful-looking tokens are only conversational filler. */
function isFillerOnly(message: string): boolean {
	const tokens = message.toLowerCase().match(TITLE_WORD);
	if (!tokens) return true;
	return tokens.every((token) => FILLER_TITLE_TOKENS.has(token) || /^\d+$/.test(token));
}

/** Reject greetings and other low-signal messages before invoking local inference. */
export function isLowSignalTitleInput(message: string): boolean {
	return isFillerOnly(cleanTinyMessage(message));
}

/**
 * Normalize a title returned by the local model. A malformed or verbose answer is
 * rejected so the deterministic caller can use its safe fallback instead.
 */
export function normalizeGeneratedTitle(
	value: string | null | undefined,
	sourceText?: string,
): string | null {
	const firstLine = value?.trim().split(/\r?\n/, 1)[0]?.trim();
	if (!firstLine) return null;
	const unquoted = firstLine.replace(/^["']|["']$/g, "").trim();
	if (/^<title\s*\/>$/iu.test(unquoted)) return null;
	const title = unquoted
		.replace(/^<title>/iu, "")
		.replace(/<\/title>$/iu, "")
		.replace(/^["']|["']$/g, "")
		.replace(/[.!?]$/u, "")
		.trim();
	if (!title || title.toLowerCase() === "none") return null;
	const words = title.match(TITLE_WORD)?.length ?? 0;
	if (words === 0 || title.length > 80 || words > 12) return null;
	if (sourceText === undefined) return title;
	const item = workItemReference(preprocessTinyMessage(sourceText));
	const described = item ? withoutReference(title, item.reference) : title;
	if ((described.match(TITLE_WORD)?.length ?? 0) > MAX_GENERATED_WORDS) return null;
	if (hasInventedIdentifier(described, sourceText)) return null;
	return prefixWorkItem(reconcileTitleCasing(described, sourceText), sourceText);
}

/** A mixed-case word the message never contained is a garbled copy, not a name. */
function hasInventedIdentifier(title: string, sourceText: string): boolean {
	const sourceWords = new Set(
		Array.from(sourceText.matchAll(TITLE_WORD), ([token]) => token.toLowerCase()),
	);
	return Array.from(title.matchAll(TITLE_WORD)).some(
		([token]) => isDistinctiveCasing(token) && !sourceWords.has(token.toLowerCase()),
	);
}

const COMMON_TITLE_ACRONYMS = new Set<string>([
	"API",
	"CLI",
	"CPU",
	"CRUD",
	"CSS",
	"DNS",
	"ETL",
	"GPU",
	"HTML",
	"HTTP",
	"HTTPS",
	"ID",
	"JSON",
	"LLM",
	"REST",
	"SDK",
	"SSH",
	"TCP",
	"TLS",
	"TUI",
	"UI",
	"URI",
	"URL",
	"UX",
	"XML",
	"YAML",
]);

function reconcileTitleCasing(title: string, sourceText: string): string {
	const verbatim = new Set<string>();
	const distinctive = new Map<string, string>();
	const acronyms = new Map<string, string>();
	const shouty = isShoutySource(sourceText);
	for (const [token] of sourceText.matchAll(TITLE_WORD)) {
		verbatim.add(token);
		if (isDistinctiveCasing(token)) {
			const lower = token.toLowerCase();
			if (!distinctive.has(lower)) distinctive.set(lower, token);
		} else if (!shouty && isAllCapsAcronym(token)) {
			const lower = token.toLowerCase();
			if (!acronyms.has(lower)) acronyms.set(lower, token);
		}
	}
	let index = 0;
	return title.replace(TITLE_WORD, (token) => {
		const first = index === 0;
		index += 1;
		if (verbatim.has(token)) return token;
		const lower = token.toLowerCase();
		const restored = distinctive.get(lower);
		if (restored) return restored;
		if (isTitleCasedArtifact(token)) {
			const acronym = acronyms.get(lower);
			if (acronym) return acronym;
			return first ? token : lower;
		}
		return isCamelArtifact(token) ? lower : token;
	});
}

function isDistinctiveCasing(token: string): boolean {
	return /\p{Ll}/u.test(token) && /\p{L}\p{Lu}/u.test(token);
}

function isAllCapsAcronym(token: string): boolean {
	if (!isAllCapsWord(token)) return false;
	const upper = token.toUpperCase();
	if (COMMON_TITLE_ACRONYMS.has(upper)) return true;
	if (/\p{N}/u.test(token)) return true;
	return !/[AEIOU]/.test(upper);
}

function isAllCapsWord(token: string): boolean {
	const letters = token.match(/\p{L}/gu);
	if (!letters || letters.length < 2) return false;
	return /\p{Lu}/u.test(token) && !/\p{Ll}/u.test(token);
}

function isTitleCasedArtifact(token: string): boolean {
	if (!/^\p{Lu}/u.test(token)) return false;
	if (!/\p{Ll}/u.test(token)) return false;
	return !/\p{Lu}/u.test(token.slice(1));
}

function isShoutySource(sourceText: string): boolean {
	let run = 0;
	for (const [token] of sourceText.matchAll(TITLE_WORD)) {
		if (isAllCapsWord(token)) {
			run += 1;
			if (run >= 2) return true;
		} else {
			run = 0;
		}
	}
	return false;
}

function isCamelArtifact(token: string): boolean {
	return /^\p{Ll}/u.test(token) && /\p{Lu}/u.test(token);
}

/**
 * Derive a title from the first thing the user said when local inference is
 * unavailable or rejects its output.
 */
export function titleFromFirstMessage(text: string): string {
	const withoutFences = text
		.replace(/```[\s\S]*?```/gu, " ")
		.replace(/`([^`]*)`/gu, "$1")
		.replace(GITHUB_WORK_ITEM_URLS, " ");
	const plain = withoutFences.replace(/^\s*[#>\-*]+\s*/gmu, " ");
	const collapsed = normalizeTitle(plain);
	if (collapsed.length === 0) return prefixWorkItem("", text);
	const match = collapsed.match(/^(.{12,}?)([.!?])(\s|$)/u);
	const sentence = match ? `${match[1]}${match[2] === "." ? "" : match[2]}` : undefined;
	const candidate = sentence && sentence.length <= MAX_GENERATED ? sentence : collapsed;
	if (candidate.length <= MAX_GENERATED) return prefixWorkItem(candidate, text);
	const cut = candidate.slice(0, MAX_GENERATED);
	const lastSpace = cut.lastIndexOf(" ");
	const trimmed = lastSpace > MAX_GENERATED / 2 ? cut.slice(0, lastSpace) : cut;
	return prefixWorkItem(`${trimmed.replace(/[\s,;:]+$/u, "")}…`, text);
}

/** Whether a message has enough concrete signal to name a session. */
export function isWorthTitling(text: string): boolean {
	const collapsed = normalizeTitle(text);
	if (collapsed.length < 12) return false;
	if (collapsed.startsWith("/")) return false;
	// Keep markup here because the deterministic fallback still uses the original text.
	return !isFillerOnly(stripCodeBlocks(shortenHashes(stripAnsi(text))));
}
