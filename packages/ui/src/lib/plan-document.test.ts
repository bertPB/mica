import { describe, expect, test } from "bun:test";
import { allSections, allSteps, openingSentence, parsePlan, stepCount } from "./plan-document.ts";

/**
 * A real plan, copied out of a session rather than written for the test.
 *
 * The five headings are what omp instructs its agent to write, and every plan produced
 * while testing plan mode used exactly these. Inventing a shape here is how a parser
 * ends up matching nothing real.
 */
const REAL = `## Context
\`clock.ts\` defines \`Deadline\`; its field initializer already fixes the deadline at construction. The requested regression test should prove that repeated calls do not extend the window.

## Approach
1. Delete the stale comment in \`clock.ts\` line 2. Leave the implementation unchanged.
2. Add \`clock.test.ts\` using fake timers. Import \`Deadline\`, set time to 0, construct one.

## Critical files & anchors
- \`clock.ts\` — \`Deadline.deadline\` and \`Deadline.expired()\`.

## Verification
- Run \`npx vitest run clock.test.ts\`. It must pass the fixed-window sequence.

## Assumptions & contingencies
- Keep the existing 20_000 ms duration. If vitest is unavailable, treat that as missing infrastructure.
`;

describe("parsePlan", () => {
	test("finds omp's five sections", () => {
		expect(parsePlan(REAL).map((section) => section.heading)).toEqual([
			"Context",
			"Approach",
			"Critical files & anchors",
			"Verification",
			"Assumptions & contingencies",
		]);
	});

	test("renames them into plain language", () => {
		expect(parsePlan(REAL).map((section) => section.label)).toEqual([
			"What you asked for",
			"Steps",
			"The files that matter",
			"How I'll know it worked",
			"What I'm assuming, and what I'll do if",
		]);
	});

	test("the assumptions label names the contingencies too", () => {
		// That half is the agent pre-authorising itself, and it is the more consequential
		// one. A label naming only assumptions undersells what is in there.
		const label = parsePlan("## Assumptions & contingencies\nIf x, do y.\n")[0]?.label;
		expect(label).toContain("what I'll do if");
	});

	test("an unrecognised heading keeps the agent's own words", () => {
		const sections = parsePlan("## Rollback plan\nFlip the flag back.\n");
		expect(sections[0]?.label).toBe("Rollback plan");
	});

	test("numbers steps continuously across sections, not per section", () => {
		const plan = "## Approach\n1. first\n2. second\n\n## Rollback\n1. third\n";
		expect(allSteps(parsePlan(plan)).map((step) => step.number)).toEqual([1, 2, 3]);
		expect(allSteps(parsePlan(plan))[2]?.text).toBe("third");
	});

	test("a prose section has no steps", () => {
		const [context] = parsePlan(REAL);
		expect(context?.steps).toEqual([]);
	});

	test("bullets are not steps", () => {
		// Three of the five sections are bulleted, and calling those steps would treble
		// the count the approve button reports.
		expect(allSteps(parsePlan(REAL))).toHaveLength(2);
	});

	test("keeps the body as markdown for rendering", () => {
		expect(parsePlan(REAL)[2]?.body).toContain("`Deadline.expired()`");
	});

	test("text before the first heading is kept, not dropped", () => {
		const sections = parsePlan("An opening line.\n\n## Approach\n1. do it\n");
		expect(sections).toHaveLength(2);
		expect(sections[0]?.heading).toBe("");
		expect(sections[0]?.body).toBe("An opening line.");
	});

	test("empty input is no sections, which is not the same as an empty plan", () => {
		expect(parsePlan("")).toEqual([]);
		expect(parsePlan("   \n\n")).toEqual([]);
	});
});

/**
 * A second real plan, with a fenced command inside Verification.
 *
 * Kept because a fence is where a hand-rolled parser breaks, and a fence the agent
 * actually wrote is more convincing than one composed to pass.
 */
const REAL_WITH_FENCE = `## Context
\`clock.ts\` already computes the deadline in the instance-field initializer, so it is fixed at construction. The only source defect visible here is the stale comment claiming the opposite.

## Approach
1. In \`clock.ts\`, delete line 2's inaccurate bug comment.
2. Add \`clock.test.ts\` using Bun's built-in \`bun:test\` imports.

## Verification
Run from the scratch directory:

\`\`\`sh
bun test clock.test.ts
\`\`\`

Expected: the controlled-clock test passes.

## Assumptions & contingencies
"Fixed once" means once per instance. If the required lifetime is process-wide, change the field to a static and extend the test.
`;

describe("a real plan carrying a fenced command", () => {
	test("splits into its four sections", () => {
		// This one has no "Critical files" section, which is itself worth having: the
		// five headings are what the agent is asked for, not what it always writes.
		expect(parsePlan(REAL_WITH_FENCE).map((section) => section.heading)).toEqual([
			"Context",
			"Approach",
			"Verification",
			"Assumptions & contingencies",
		]);
	});

	test("counts only the two real steps", () => {
		expect(allSteps(parsePlan(REAL_WITH_FENCE))).toHaveLength(2);
	});

	test("keeps the command in the body so it renders as code", () => {
		const verification = parsePlan(REAL_WITH_FENCE)[2];
		expect(verification?.label).toBe("How I'll know it worked");
		expect(verification?.body).toContain("bun test clock.test.ts");
	});

	test("previews the prose above the fence, not the command", () => {
		expect(parsePlan(REAL_WITH_FENCE)[2]?.opening).toBe("Run from the scratch directory:");
	});
});

describe("code fences", () => {
	const WITH_FENCE = `## Verification
Run it like this.

\`\`\`sh
# not a heading
1. not a step
\`\`\`

Then check the output.
`;

	test("a hash inside a fence does not start a section", () => {
		expect(parsePlan(WITH_FENCE)).toHaveLength(1);
	});

	test("a numbered line inside a fence is not a step", () => {
		expect(allSteps(parsePlan(WITH_FENCE))).toEqual([]);
	});

	test("the fence survives into the body for rendering", () => {
		expect(parsePlan(WITH_FENCE)[0]?.body).toContain("```sh");
	});
});

/**
 * A deep plan, which is what omp asks for on cross-cutting work.
 *
 * Its plan prompt tells the agent to write `##`/`###` sections so the `edit` tool's `N*`
 * locator can replace a heading and everything nested under it. So depth is instructed,
 * not incidental, and the small flat plans above are what a *small* task produces.
 */
const DEEP = `## Context
Move the session store off flat files.

## Approach
The work splits by behavior rather than by file.

### Schema changes
1. Add the table
2. Add the index

### Backfilling live data
The risky part. Sessions are written while this runs.

1. Read in batches of 500, oldest first
2. Write behind a flag, default off

## Verification
1. Run the suite
`;

describe("a plan with subsections", () => {
	test("nests them under their section instead of flattening", () => {
		const sections = parsePlan(DEEP);
		expect(sections.map((section) => section.heading)).toEqual([
			"Context",
			"Approach",
			"Verification",
		]);
		expect(sections[1]?.children.map((child) => child.heading)).toEqual([
			"Schema changes",
			"Backfilling live data",
		]);
	});

	test("a parent's body is its own opening, not its subsections", () => {
		// The parent's prose is what belongs beside the parent's heading. Swallowing the
		// children would render the whole section twice.
		const approach = parsePlan(DEEP)[1];
		expect(approach?.body).toBe("The work splits by behavior rather than by file.");
		expect(approach?.steps).toEqual([]);
	});

	test("a parent's count is the sum of everything beneath it", () => {
		// An outline whose count disagrees with the document is worse than no count.
		const approach = parsePlan(DEEP)[1];
		if (!approach) throw new Error("no Approach section");
		expect(stepCount(approach)).toBe(4);
	});

	test("steps still number continuously, across depth as well as across sections", () => {
		expect(allSteps(parsePlan(DEEP)).map((step) => step.number)).toEqual([1, 2, 3, 4, 5]);
		expect(allSteps(parsePlan(DEEP))[4]?.text).toBe("Run the suite");
	});

	test("a subsection keeps its own words, since only the five top ones are renamed", () => {
		expect(parsePlan(DEEP)[1]?.children[0]?.label).toBe("Schema changes");
	});

	test("flattening gives every section in document order", () => {
		expect(allSections(parsePlan(DEEP)).map((section) => section.heading)).toEqual([
			"Context",
			"Approach",
			"Schema changes",
			"Backfilling live data",
			"Verification",
		]);
	});

	test("a subsection's preview is its own opening sentence", () => {
		expect(parsePlan(DEEP)[1]?.children[1]?.opening).toBe("The risky part.");
	});

	test("a skipped level still lands under the right parent", () => {
		// The agent writes prose. `##` then `####` happens, and it means one level down.
		const sections = parsePlan("## A\ntext\n\n#### B\ntext\n\n### C\ntext\n");
		expect(sections).toHaveLength(1);
		expect(sections[0]?.children.map((child) => child.heading)).toEqual(["B", "C"]);
	});

	test("a plan written at one level up nests the same way", () => {
		// Only relative depth carries the shape, so a plan opening at `#` is the same
		// document as one opening at `##`.
		const sections = parsePlan("# A\ntext\n\n## B\ntext\n");
		expect(sections).toHaveLength(1);
		expect(sections[0]?.children[0]?.heading).toBe("B");
	});

	test("a preamble never adopts the headings that follow it", () => {
		const sections = parsePlan(
			"An opening line.\n\n## Approach\n1. do it\n\n### Detail\n1. more\n",
		);
		expect(sections.map((section) => section.heading)).toEqual(["", "Approach"]);
		expect(sections[0]?.children).toEqual([]);
		expect(sections[1]?.children[0]?.heading).toBe("Detail");
	});

	test("the flat plans are unaffected — every section stays top-level", () => {
		expect(parsePlan(REAL).every((section) => section.children.length === 0)).toBe(true);
	});
});

describe("openingSentence", () => {
	test("takes the first sentence, so a collapsed row still says something", () => {
		expect(openingSentence("The risky part. Sessions are written while this runs.")).toBe(
			"The risky part.",
		);
	});

	test("does not stop at a full stop inside a version or a filename", () => {
		expect(openingSentence("Requires node 22.4 to run. Then check.")).toBe(
			"Requires node 22.4 to run.",
		);
	});

	test("skips a leading bullet, which reads badly as a preview", () => {
		expect(openingSentence("- `clock.ts` — the field\n\nThe real sentence here.")).toBe(
			"The real sentence here.",
		);
	});

	test("skips a leading fence", () => {
		expect(openingSentence("```sh\nrun me\n```\n\nWhat it proves.")).toBe("What it proves.");
	});

	test("a section with nothing but bullets has no preview rather than a bad one", () => {
		expect(openingSentence("- one\n- two\n")).toBe("");
	});

	test("a single sentence with no trailing space still ends", () => {
		expect(openingSentence("Just the one.")).toBe("Just the one.");
	});
});
