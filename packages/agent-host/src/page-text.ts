const INLINE = new Set(
	"a abbr b bdi bdo cite code data del dfn em font i ins kbd label mark q s samp small span strong sub sup time tt u var wbr".split(
		" ",
	),
);

const ENTITIES: Record<string, string> = {
	amp: "&",
	apos: "'",
	gt: ">",
	lt: "<",
	nbsp: " ",
	quot: '"',
};

/**
 * The text of a page whose structure could not be read.
 *
 * Its time must depend on the length of the page alone. So each pattern also matches
 * what is never closed, up to the end of the page: a pattern that fails there is tried
 * again from every following tag.
 */
export function pageText(html: string): string {
	return html
		.replace(
			/<(script|style)(?=[\s/>]|$)[^>]*(?:>[\s\S]*?(?:<\/\1\s*>|$)|$)|<!--[\s\S]*?(?:-->|$)|<(?:\/?([a-z][a-z0-9]*)|[!?])[^>]*(?:>|$)/gi,
			(_tag, _skipped, name?: string) => (name && INLINE.has(name.toLowerCase()) ? "" : "\n"),
		)
		.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]{2,8}));/gi, (entity, decimal, hex, name) => {
			if (name) return ENTITIES[name] ?? entity;
			const code = decimal ? Number(decimal) : Number.parseInt(hex, 16);
			return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
		})
		.replace(/[^\S\n]+/g, " ")
		.replace(/\s*\n\s*/g, "\n")
		.trim();
}
