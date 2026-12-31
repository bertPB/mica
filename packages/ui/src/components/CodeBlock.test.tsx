import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CodeBlock } from "./CodeBlock.tsx";

test("chat code blocks offer copy beside the language, unlike file viewers", () => {
	expect(renderToStaticMarkup(<CodeBlock code="const x = 1;" lang="ts" />)).toContain(
		'aria-label="Copy code"',
	);
	expect(
		renderToStaticMarkup(<CodeBlock code="const x = 1;" lang="ts" showLanguage={false} />),
	).not.toContain('aria-label="Copy code"');
});
