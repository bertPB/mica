/**
 * A plan, as structure rather than as text.
 *
 * The agent writes its plan as markdown, and the review surface needs to navigate it:
 * which sections exist, which have been read, where the steps are. That means parsing
 * headings and numbered items, which is all this does. Rendering stays with the markdown
 * component — a section's body is handed back untouched.
 *
 * **Sections nest.** omp instructs the agent to write `##`/`###` markdown so it can
 * revise a section at a time: its `N*` edit locator targets a heading through every
 * deeper heading beneath it, up to the next same-or-higher one. So a real plan for
 * cross-cutting work is deep rather than flat, and a parser that treats every heading as
 * top-level would report a document nineteen rows wide that is really five rows deep.
 *
 * Written small rather than pulling in a parser. The plan's shape is narrow: headings,
 * prose, numbered steps, bullets, and fenced code. The only genuinely tricky part is
 * that a fence can contain anything, including lines that look like headings, so fences
 * are tracked rather than assumed away.
 */

/** One numbered step, in document order. */
export type PlanStep = {
	/**
	 * Position across the whole plan, from 1.
	 *
	 * Continuous across sections rather than restarting, so a person can say "step 19"
	 * and mean one thing. omp numbers them per section, so this is ours.
	 */
	number: number;
	text: string;
};

export type PlanSection = {
	/** The heading the agent wrote, verbatim. */
	heading: string;
	/** What to call it on screen. See {@link LABELS}. */
	label: string;
	/** How many `#` the heading had. Nesting is carried by {@link children}, not by this. */
	level: number;
	/**
	 * This section's own markdown, still markdown, and **not** including its subsections.
	 *
	 * A parent usually opens with a sentence or two before its first subsection, and that
	 * opening is what belongs beside the parent's own heading.
	 */
	body: string;
	/** Subsections, in document order. */
	children: PlanSection[];
	/** Numbered items in this section's own body. Steps of a subsection live on it. */
	steps: PlanStep[];
	/**
	 * The section's own opening sentence, for a row that is collapsed.
	 *
	 * Its own words rather than a summary, because a summary would have to be invented
	 * and this screen exists to get someone to read what is actually there. A collapsed
	 * row with only a name makes skipping easy and uninformed.
	 */
	opening: string;
};

/**
 * Plain names for the sections omp asks its agent to write.
 *
 * omp's own headings are serviceable but stiff, and this surface is the one place a
 * user reads a whole document rather than skimming a log.
 *
 * Anything unrecognised keeps the agent's own heading, which is also what every
 * subsection gets. A plan is prose, so a sixth section or a renamed one is a thing that
 * happens, and inventing a label for it would be worse than showing what was written.
 */
const LABELS: ReadonlyArray<readonly [RegExp, string]> = [
	[/^context$/i, "What you asked for"],
	[/^approach$/i, "Steps"],
	[/^critical files( & anchors)?$/i, "The files that matter"],
	[/^verification$/i, "How I'll know it worked"],
	/*
	 * Not just "What I'm assuming".
	 *
	 * The section carries contingencies as well as assumptions — the agent
	 * pre-authorising its own behaviour under conditions it expects to hit, which is the
	 * more consequential half. A label naming only the assumptions undersells the part
	 * worth reading.
	 */
	[/^assumptions( & contingencies)?$/i, "What I'm assuming, and what I'll do if"],
];

function labelFor(heading: string): string {
	const trimmed = heading.trim();
	for (const [pattern, label] of LABELS) {
		if (pattern.test(trimmed)) return label;
	}
	return trimmed;
}

/** A heading, outside a code fence. Captures its depth and its text. */
const HEADING = /^(#{1,6})\s+(.*)$/;
/** A numbered item: `1.` or `1)`, with the text after it. */
const NUMBERED = /^\s{0,3}\d+[.)]\s+(.+)$/;
const FENCE = /^\s{0,3}(```|~~~)/;

/**
 * The first sentence of a block of markdown.
 *
 * Skips anything that is not prose — a heading, a list, a fence — because the opening
 * line of a section is often a bullet, and "- `clock.ts` — the field initializer" is not
 * a sentence anyone wants as a preview.
 *
 * Cut at a full stop followed by a space, so a version number or a file extension does
 * not end it early.
 */
export function openingSentence(body: string): string {
	let inFence = false;
	for (const raw of body.split("\n")) {
		if (FENCE.test(raw)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) continue;

		const line = raw.trim();
		if (line.length === 0) continue;
		if (HEADING.test(line) || NUMBERED.test(line)) continue;
		if (line.startsWith("-") || line.startsWith("*") || line.startsWith(">")) continue;

		const stop = line.search(/\.\s|\.$/);
		const sentence = stop === -1 ? line : line.slice(0, stop + 1);
		return sentence.trim();
	}
	return "";
}

/** One heading and the lines under it, before anything is nested. */
type Block = { depth: number; heading: string; lines: string[] };

/** Split the document into headings and their own lines, ignoring fenced content. */
function blocks(markdown: string): Block[] {
	const found: Block[] = [];
	// Depth 0 marks the text before the first heading. It is fixed up once the shallowest
	// real heading is known, so a preamble never ends up owning the document.
	let current: Block = { depth: 0, heading: "", lines: [] };
	let inFence = false;

	const keep = (block: Block) => {
		if (block.heading.length > 0 || block.lines.some((line) => line.trim().length > 0))
			found.push(block);
	};

	for (const line of markdown.split("\n")) {
		if (FENCE.test(line)) {
			inFence = !inFence;
			current.lines.push(line);
			continue;
		}

		// A `#` inside a fence is a comment, a shell prompt, or a heading in an example.
		const heading = inFence ? null : HEADING.exec(line);
		if (heading) {
			keep(current);
			current = {
				depth: (heading[1] ?? "#").length,
				heading: (heading[2] ?? "").trim(),
				lines: [],
			};
			continue;
		}
		current.lines.push(line);
	}
	keep(current);
	return found;
}

/**
 * Split a plan into its sections, nested as the agent wrote them.
 *
 * Text before the first heading becomes an untitled leading section rather than being
 * dropped — an agent that opens with a sentence should not have it disappear. It sits at
 * the top level and never adopts the headings that follow it.
 *
 * Returns nothing for an empty document, so a caller can tell "no plan yet" from "a plan
 * with no sections", which are different states while the agent is still writing.
 */
export function parsePlan(markdown: string): PlanSection[] {
	if (typeof markdown !== "string" || markdown.trim().length === 0) return [];

	const found = blocks(markdown);
	if (found.length === 0) return [];

	/*
	 * The shallowest heading is the top level, whatever it is spelled as. A plan that
	 * opens at `#` and one that opens at `##` are the same document, and only the
	 * relative depths carry the shape.
	 */
	const depths = found.filter((block) => block.depth > 0).map((block) => block.depth);
	const top = depths.length > 0 ? Math.min(...depths) : 1;

	const roots: PlanSection[] = [];
	// Sections still able to take children, shallowest first.
	const open: PlanSection[] = [];

	for (const block of found) {
		const depth = block.depth === 0 ? top : block.depth;
		const body = block.lines.join("\n").trim();
		const section: PlanSection = {
			heading: block.heading,
			label: labelFor(block.heading),
			level: depth,
			body,
			children: [],
			steps: numberedItems(body).map((text) => ({ number: 0, text })),
			opening: openingSentence(body),
		};

		while (open.length > 0 && (open[open.length - 1]?.level ?? 0) >= depth) open.pop();
		const parent = open[open.length - 1];
		if (parent) parent.children.push(section);
		else roots.push(section);

		// A preamble has no heading of its own, so nothing can sit beneath it.
		if (block.depth > 0) open.push(section);
	}

	number(roots, 0);
	return roots;
}

/**
 * Give every step its position in the document.
 *
 * Depth-first, and a section's own steps come before its subsections' — which is the
 * order they appear in the file, since a parent's prose precedes its first subheading.
 */
function number(sections: PlanSection[], from: number): number {
	let counter = from;
	for (const section of sections) {
		for (const step of section.steps) step.number = counter += 1;
		counter = number(section.children, counter);
	}
	return counter;
}

/**
 * Numbered items in one section's body.
 *
 * Only the first line of an item is taken. A step often runs to several lines of
 * qualification, and the review surface wants the instruction, not the essay — the whole
 * body is still rendered when the section is open.
 */
function numberedItems(body: string): string[] {
	const items: string[] = [];
	let inFence = false;
	for (const line of body.split("\n")) {
		if (FENCE.test(line)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) continue;
		const match = NUMBERED.exec(line);
		if (match?.[1]) items.push(match[1].trim());
	}
	return items;
}

/** Every step in the plan, in order, however deep it sits. What the steps-only view shows. */
export function allSteps(sections: PlanSection[]): PlanStep[] {
	return sections.flatMap((section) => [...section.steps, ...allSteps(section.children)]);
}

/**
 * How many steps a section holds, its subsections included.
 *
 * A count beside a parent has to be the sum of everything under it, or the outline
 * disagrees with the document it is describing.
 */
export function stepCount(section: PlanSection): number {
	return (
		section.steps.length + section.children.reduce((total, child) => total + stepCount(child), 0)
	);
}

/** Every section in the plan, flattened in document order. For read-tracking and jumps. */
export function allSections(sections: PlanSection[]): PlanSection[] {
	return sections.flatMap((section) => [section, ...allSections(section.children)]);
}
