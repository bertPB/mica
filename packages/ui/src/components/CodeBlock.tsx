// biome-ignore-all lint/security/noDangerouslySetInnerHtml: Shiki generates escaped HTML from local source code.
import { clsx } from "clsx";
import { useEffect, useMemo, useState } from "react";
import {
	getHighlighterFor,
	loadedHighlighterFor,
	MICA_SHIKI_THEME,
	resolveLanguage,
} from "../lib/markdown/highlighter.ts";
import { CheckGlyph, PasteGlyph } from "./icons.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

/**
 * A fenced code block.
 *
 * Renders plain until Shiki has the grammar, then colours it. Waiting for the
 * highlighter before drawing anything would make a streaming reply flicker between
 * empty and filled.
 *
 * The colouring is worked out while this renders, never from an effect. A streaming
 * reply rewrites its text every frame, and colouring afterwards meant each frame
 * painted the markup built for the frame before it. The block trailed the prose around
 * it by a step, threw away and rebuilt its whole coloured subtree every frame, and
 * dropped to plain whenever the fence tag was still half typed. Reading the highlighter
 * synchronously keeps the markup and the code in step, whatever the text does.
 */
export function CodeBlock({
	code,
	lang,
	className,
	showLanguage = true,
}: {
	code: string;
	lang?: string;
	className?: string;
	showLanguage?: boolean;
}) {
	const language = resolveLanguage(lang);
	const [copyNotice, setCopyNotice] = useState("");
	const highlighter = language ? loadedHighlighterFor(language) : null;
	/*
	 * Counted rather than flagged. A block that outlives a language change loads a
	 * second grammar, and a flag already set to true would not draw it.
	 */
	const [, countGrammar] = useState(0);

	useEffect(() => {
		if (!language || highlighter) return;
		let cancelled = false;
		void getHighlighterFor(language).then((next) => {
			if (!cancelled && next) countGrammar((count) => count + 1);
		});
		return () => {
			cancelled = true;
		};
	}, [language, highlighter]);

	const html = useMemo(() => {
		if (!highlighter || !language) return null;
		try {
			return highlighter.codeToHtml(code, { lang: language, theme: MICA_SHIKI_THEME });
		} catch {
			// Unsupported grammar for this snippet; plain text is fine.
			return null;
		}
	}, [code, language, highlighter]);

	const shell = clsx("code-block__shell", className);
	const label = showLanguage && lang;
	const frame = clsx("code-block__frame", label && "code-block__frame--labeled");
	const header = label ? (
		<span className="code-block__language">
			{label}
			<Tooltip content={copyNotice || "Copy code"} delay={200}>
				<button
					type="button"
					className="code-block__copy"
					aria-label={copyNotice || "Copy code"}
					onClick={async () => {
						try {
							await navigator.clipboard.writeText(code);
							setCopyNotice("Copied");
						} catch {
							setCopyNotice("Could not copy. Try again.");
						}
					}}
				>
					{copyNotice === "Copied" ? <CheckGlyph /> : <PasteGlyph />}
				</button>
			</Tooltip>
		</span>
	) : null;

	if (html) {
		return (
			<div className={frame}>
				{header}
				{/*
				 * Shiki output is generated from the code we passed in, not from remote
				 * content, so this is not a user-controlled HTML injection path.
				 */}
				<div
					className={clsx(shell, "code-block__shell--highlighted")}
					dangerouslySetInnerHTML={{ __html: html }}
				/>
			</div>
		);
	}

	return (
		<div className={frame}>
			{header}
			<pre className={shell}>
				<code className="code-block__code">{code}</code>
			</pre>
		</div>
	);
}
