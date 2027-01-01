import { parseGitHubRef } from "@mica/protocol";
import { clsx } from "clsx";
import {
	createContext,
	memo,
	useContext,
	useEffect,
	useReducer,
	useRef,
	useSyncExternalStore,
} from "react";
import ReactMarkdown, {
	type Components,
	defaultUrlTransform,
	type ExtraProps,
	type Options,
} from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math-extended";
import { artifactPath } from "../lib/file-links.ts";
import { useFilesStore } from "../lib/files-store.ts";
import { openLink, parseLink } from "../lib/links.ts";
import { CodeBlock } from "./CodeBlock.tsx";
import { GitHubLink } from "./GitHubSession.tsx";

/**
 * A `local://` reference an agent wrote, made openable.
 *
 * Resolved against this session's artifacts root rather than parsed as a URL: the
 * scheme is omp's, not the browser's, and letting an anchor try to navigate to it does
 * nothing except look broken.
 */
function ArtifactLink({ reference, children }: { reference: string; children: React.ReactNode }) {
	const artifactsRoot = useFilesStore((state) => state.artifactsRoot);
	const openFile = useFilesStore((state) => state.openFile);
	const path = artifactsRoot ? artifactPath(reference, artifactsRoot) : null;

	// Before the roots load, artifactsRoot is null, so there is no path to open.
	// This is the only reason a valid local reference stays plain text.
	if (!path) return <code className="md__inline-code">{children}</code>;

	return (
		<button type="button" onClick={() => void openFile(path)} className="md__artifact-link">
			{children}
		</button>
	);
}

const fenceLanguage = (className = "") => /language-([\w+-]+)/.exec(className)?.[1];

/**
 * react-markdown routes inline code and fenced blocks to one component. A fence has a
 * language class or spans multiple lines; a one-line fence without either is drawn inline.
 */
const isCodeBlock = (text: string, fence: string | undefined) =>
	Boolean(fence) || text.includes("\n");

/**
 * Markdown renderer.
 *
 * Uses the same libraries as OpenChamber (react-markdown + remark-gfm) but is
 * written fresh rather than ported: upstream's `MarkdownRendererImpl` is ~1150
 * lines wired into its streaming throttle hooks, text-selection decoration,
 * comment overlays, and mermaid viewer. None of that exists here yet, so porting
 * it would have meant dragging those systems along.
 *
 * Memoized because it re-renders on every streaming delta.
 */
/**
 * How each markdown node is drawn, built once.
 *
 * react-markdown hands each element to `jsx(components[name], …)`, so a map rebuilt
 * from inline arrows on every render gives React a new component type each time and
 * the whole subtree remounts. The streaming reply renders every frame, so its
 * paragraphs, lists, formulas and code blocks were torn down and rebuilt at display
 * rate, with any text selection lost. Module-level, the types are stable and React
 * updates in place.
 */
const MARKDOWN_COMPONENTS: Components = {
	p: ({ children }) => <p className="md__paragraph">{children}</p>,

	/*
	 * Sized in `em`, not `rem`. This component renders agent prose at 16px and
	 * also a subagent's brief inside a 14px machinery row, and an absolute ramp
	 * put 20px headings in that row, where they shouted over the conversation.
	 * Relative sizes keep one ratio in both places.
	 */
	h1: ({ children }) => <h1 className="md__heading md__heading--level-1">{children}</h1>,
	h2: ({ children }) => <h2 className="md__heading md__heading--level-2">{children}</h2>,
	h3: ({ children }) => <h3 className="md__heading md__heading--level-3">{children}</h3>,
	h4: ({ children }) => <h4 className="md__heading md__heading--level-4">{children}</h4>,

	ul: ({ children }) => <ul className="md__list md__list--unordered">{children}</ul>,
	ol: ({ children }) => <ol className="md__list md__list--ordered">{children}</ol>,
	// Only a footnote has an id, for its link to find.
	li: ({ id, children }) => (
		<li id={id} className="md__list-item">
			{children}
		</li>
	),

	a: MarkdownLink,

	blockquote: ({ children }) => <blockquote className="md__blockquote">{children}</blockquote>,

	hr: () => <hr className="md__rule" />,

	table: ({ children }) => (
		// Wide tables scroll inside their own container rather than
		// forcing the whole message to scroll sideways.
		<div className="md__table-wrap">
			<table className="md__table">{children}</table>
		</div>
	),
	th: ({ children }) => <th className="md__table-cell md__table-header">{children}</th>,
	td: ({ children }) => <td className="md__table-cell">{children}</td>,

	code: ({ className, children }) => {
		const text = String(children ?? "").replace(/\n$/, "");
		const fence = fenceLanguage(className);

		if (isCodeBlock(text, fence)) return <CodeBlock code={text} lang={fence} />;

		return <code className="md__inline-code">{text}</code>;
	},

	// The fence's <pre> is handled by CodeBlock; passing it through would
	// nest a second <pre>.
	pre: ({ children }) => <>{children}</>,
};

/** The folder of the document being drawn, where its relative links start. */
export const LinkFolder = createContext<string | undefined>(undefined);

/**
 * Only a web page gets an address. The rest has none, so that no click, modifier or menu
 * can send the browser to a page that does not exist.
 */
function MarkdownLink({
	href = "",
	id,
	children,
}: {
	href?: string;
	id?: string;
	children?: React.ReactNode;
}) {
	const folder = useContext(LinkFolder);
	const target = parseLink(href);
	if (target.kind === "web")
		return (
			<a href={href} target="_blank" rel="noreferrer" className="md__link">
				{children}
			</a>
		);
	if (target.kind === "local")
		return <ArtifactLink reference={target.reference}>{children}</ArtifactLink>;
	const open = (event: React.SyntheticEvent) => {
		// A footnote. Other messages can have the same ids, so only this text is searched.
		const note =
			/^#./.test(href) &&
			event.currentTarget.closest(".md__prose")?.querySelector(`#${CSS.escape(href.slice(1))}`);
		if (note) note.scrollIntoView({ block: "nearest" });
		else openLink(target, folder);
	};
	if (target.kind === "artifact")
		return (
			<button type="button" className="md__artifact-link" onClick={open}>
				{children}
			</button>
		);
	return (
		// Not a button: that is one box, which cannot wrap with its sentence.
		<span
			id={id}
			role="link"
			tabIndex={0}
			className="md__link md__link--in-app"
			onClick={open}
			onKeyDown={(event) => {
				if (event.key === "Enter") open(event);
			}}
		>
			{children}
		</span>
	);
}

const TRANSCRIPT_COMPONENTS: Components = {
	...MARKDOWN_COMPONENTS,
	a: (props) =>
		props.href && parseGitHubRef(props.href) ? (
			<GitHubLink href={props.href}>{props.children}</GitHubLink>
		) : (
			<MarkdownLink {...props} />
		),
};

/**
 * The text to draw, updated at most every so often while it keeps changing.
 *
 * A streaming reply changes on every delta, and each change re-parsed the whole reply,
 * so a long answer cost more per token the longer it got. A 600-line reply kept the
 * tab busy for minutes after it finished, events queued behind the parses, and the
 * page stopped answering. The first value and the last one are always drawn.
 *
 * Text that is due is taken up in the render that brings it. Set from the effect, it asked for
 * another render after every delta, and on a page too slow to keep up React took fifty of
 * those in a row for an endless loop.
 */
function useSettledText(text: string): string {
	const drawn = useRef({ text, at: 0 });
	const [, redraw] = useReducer((count: number) => count + 1, 0);
	// ponytail: interval from length, not measured parse time; measure it if replies still lag.
	const due = drawn.current.at + 50 + text.length / 100;
	if (text !== drawn.current.text && performance.now() >= due)
		drawn.current = { text, at: performance.now() };
	const shown = drawn.current.text;
	useEffect(() => {
		if (text === shown) return;
		const timer = setTimeout(() => {
			drawn.current = { text, at: performance.now() };
			redraw();
		}, due - performance.now());
		return () => clearTimeout(timer);
	}, [text, shown, due]);
	return shown;
}

type HastElement = NonNullable<ExtraProps["node"]>;
type HastChild = HastElement["children"][number];

const BREAKS_LINE = /^(?:p|h[1-6]|ul|ol|li|blockquote|hr|table|thead|tbody|tr|th|td|section|br)$/;

function breaksLine(node: HastChild | undefined): boolean {
	if (!node) return true;
	if (node.type !== "element") return false;
	if (node.tagName !== "pre") return BREAKS_LINE.test(node.tagName);
	const code = node.children[0];
	if (code?.type !== "element") return true;
	const text = code.children[0]?.type === "text" ? code.children[0].value : "";
	return isCodeBlock(text.replace(/\n$/, ""), fenceLanguage(String(code.properties.className)));
}

/**
 * The Markdown to HTML step puts a newline between blocks and after each `<br>`, as source
 * layout. A user bubble is `pre-wrap` so that typed line breaks and pasted indentation
 * show, and there each of those newlines would be drawn as a blank line.
 */
function dropLayoutNewlines() {
	return function clean(parent: { children: HastChild[] }) {
		parent.children = parent.children.filter(
			(child, index, all) =>
				child.type !== "text" ||
				child.value !== "\n" ||
				!(breaksLine(all[index - 1]) || breaksLine(all[index + 1])),
		);
		for (const child of parent.children) if (child.type === "element") clean(child);
	};
}

const REMARK_PLUGINS = [remarkGfm, remarkMath];
const REHYPE_PLUGINS: NonNullable<Options["rehypePlugins"]> = [dropLayoutNewlines];
let mathPlugins = REHYPE_PLUGINS;
let mathLoading: Promise<void> | undefined;
const mathListeners = new Set<() => void>();

export function loadMath(): Promise<void> {
	mathLoading ??= import("rehype-katex").then(({ default: rehypeKatex }) => {
		mathPlugins = [...REHYPE_PLUGINS, rehypeKatex];
		for (const listener of mathListeners) listener();
	});
	return mathLoading;
}

function subscribeMath(listener: () => void) {
	mathListeners.add(listener);
	return () => {
		mathListeners.delete(listener);
	};
}
const getMathPlugins = () => mathPlugins;

const MarkdownBody = memo(function MarkdownBody({
	text,
	className,
	githubLinks,
}: {
	text: string;
	className?: string;
	githubLinks?: boolean;
}) {
	// `math` fences are rendered by rehype-katex too, with no delimiter in the text. A loose
	// match only costs loading KaTeX early.
	const hasMath = /\$|\\\(|\\\[|(?:`{3,}|~{3,})\s*math\b/.test(text);
	const rehypePlugins = useSyncExternalStore(subscribeMath, getMathPlugins, getMathPlugins);
	useEffect(() => {
		if (hasMath) void loadMath().catch(() => undefined);
	}, [hasMath]);
	return (
		<div className={clsx("md__prose", className)}>
			<ReactMarkdown
				remarkPlugins={REMARK_PLUGINS}
				rehypePlugins={hasMath ? rehypePlugins : REHYPE_PLUGINS}
				urlTransform={(url, key) =>
					// What opens in the app never becomes an address in the page.
					key === "href" && !/^(?:web|unsupported)$/.test(parseLink(url).kind)
						? url
						: defaultUrlTransform(url)
				}
				components={githubLinks ? TRANSCRIPT_COMPONENTS : MARKDOWN_COMPONENTS}
			>
				{text}
			</ReactMarkdown>
		</div>
	);
});

export const Markdown = memo(function Markdown({
	text,
	className,
	githubLinks,
}: {
	text: string;
	className?: string;
	githubLinks?: boolean;
}) {
	return (
		<MarkdownBody text={useSettledText(text)} className={className} githubLinks={githubLinks} />
	);
});
