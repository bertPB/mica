import { describe, expect, test } from "bun:test";
import type { BranchPoint, ChatMessage } from "@mica/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { MessageView, messageTime, PendingMessage } from "./MessageView.tsx";

test.each([
	[undefined, "Resumed after mica restarted"],
	[{ crashed: true }, "Resumed after the agent stopped unexpectedly"],
])("renders the restart notice without the model note", (details, marker) => {
	const html = renderToStaticMarkup(
		<MessageView
			message={{
				id: "msg:0",
				index: 0,
				role: "custom",
				customType: "mica:restart-resume",
				display: true,
				details,
				content: [{ type: "text", text: "Private restart instructions" }],
				timestamp: 0,
			}}
			tools={{}}
		/>,
	);
	expect(html).toContain(marker);
	expect(html).not.toContain("Private restart instructions");
});

test("renders the service notice text as the outcome", () => {
	const html = renderToStaticMarkup(
		<MessageView
			message={{
				id: "msg:0",
				index: 0,
				timestamp: 0,
				role: "custom",
				customType: "mica:service-notice",
				display: true,
				content: [{ type: "text", text: "Service web exited with code 7." }],
			}}
			tools={{}}
		/>,
	);
	expect(html).toContain('work-row__label">Service web exited with code 7.<');
});

test.each([
	[{ job: true, status: "passed" }, "Job finished"],
	[{ job: true, status: "failed" }, "Job failed"],
	[{ job: true, status: "timed_out" }, "Job timed out"],
	[{ status: "passed" }, "Watch finished"],
	[
		{ job: true, status: "pending", silent: { serviceId: "j1", since: 1_000 } },
		"Job silent for 10 minutes",
	],
])("a result names the job it belongs to: %j", (details, label) => {
	const html = renderToStaticMarkup(
		<MessageView
			message={{
				id: "msg:0",
				index: 0,
				timestamp: 606_000,
				role: "custom",
				customType: "mica:github-watch-completion",
				display: true,
				details: { watchId: "w1", label: "Layout tests", ...details },
				content: [{ type: "text", text: "Words for the model" }],
			}}
			tools={{}}
		/>,
	);
	expect(html).toContain(`work-row__label">${label}</span> Layout tests<`);
	expect(html).not.toContain("Words for the model");
});

const userMessage: ChatMessage = {
	id: "msg:1",
	index: 1,
	timestamp: 1,
	role: "user",
	content: [{ type: "text", text: "continue from here" }],
};

test.each(["chat", "code"] as const)(
	"GitHub enrichment respects the %s transcript",
	(experience) => {
		const text = "https://github.com/acme/tools/pull/14";
		const message: ChatMessage = { ...userMessage, content: [{ type: "text", text }] };
		const markup = [
			renderToStaticMarkup(<MessageView experience={experience} message={message} tools={{}} />),
			renderToStaticMarkup(
				<MessageView
					experience={experience}
					message={{ ...message, role: "assistant" }}
					tools={{}}
				/>,
			),
			renderToStaticMarkup(
				<PendingMessage
					experience={experience}
					state="sending"
					message={{ text, images: [], files: [] }}
				/>,
			),
		];
		for (const html of markup) {
			expect(html).toContain(`href="${text}"`);
			expect(html.includes("github-ref")).toBe(experience === "code");
		}
	},
);

const skillMessage: ChatMessage = {
	id: "msg:skill",
	index: 2,
	timestamp: 2,
	role: "user",
	content: [
		{
			type: "text",
			text: '<skill name="team-skills-pr" location="/project/.pi/skills/team-skills-pr/SKILL.md">\nReferences are relative to /project/.pi/skills/team-skills-pr.\n\n# Create PR\n\nCreate the pull request.\n</skill>\n\nCreate a PR for the current branch.',
		},
	],
};

function render(
	branchPoint?: BranchPoint,
	branching = false,
	revert?: { revertAvailable: boolean },
): string {
	return renderToStaticMarkup(
		<MessageView
			message={userMessage}
			tools={{}}
			branchPoint={branchPoint}
			branching={branching}
			onBranch={() => undefined}
			{...(revert ? { onRevert: () => undefined, ...revert } : {})}
		/>,
	);
}

describe("MessageView user actions", () => {
	test("renders copy and branch actions without changing the message body", () => {
		const html = render({ entryId: "entry-1", text: "continue from here" });

		expect(html).toContain("message-view__user-actions");
		expect(html).toContain('aria-label="Copy message"');
		expect(html).toContain('aria-label="Branch from here"');
		expect(html).toContain('class="message-view__actions-inner"');
		expect(html).toContain('class="message-view__action-label">Copy</span>');
		expect(html).toContain('class="message-view__action-label">Branch</span>');
		expect(html).toContain("continue from here");
	});

	test("renders user text as Markdown", () => {
		const html = renderToStaticMarkup(
			<MessageView
				message={{
					...userMessage,
					id: "msg:3",
					content: [{ type: "text", text: "**bold**\n\n```\nconst value = 1;\n```" }],
				}}
				tools={{}}
			/>,
		);

		expect(html).toContain("<strong>bold</strong>");
		expect(html).toContain("message-view__user-markdown");
		expect(html).toContain("const value = 1;");
		expect(html).not.toContain("**bold**");
		expect(html).not.toContain("```");
	});

	test("keeps typed line breaks in user text and drops the newlines between blocks", () => {
		const text = [
			"one\n*two*\n*three*  \nfour",
			"- *a*\n  *b*\n  - nested\n- c",
			"<config>\n  <name>x</name>\n</config>",
			"1. loose\n\n2. list",
		].join("\n\n");
		const message = { text, images: [], files: [] };
		const markup = [
			renderToStaticMarkup(
				<MessageView message={{ ...userMessage, content: [{ type: "text", text }] }} tools={{}} />,
			),
			renderToStaticMarkup(<PendingMessage message={message} state="sending" />),
		];
		for (const html of markup) {
			const prose = html.replace(/ class="[^"]*"/g, "");
			expect(prose).toContain(
				"<p>one\n<em>two</em>\n<em>three</em><br/>four</p><ul><li><em>a</em>\n<em>b</em><ul><li>nested</li></ul></li><li>c</li></ul>",
			);
			expect(prose).toContain("&lt;config&gt;\n  &lt;name&gt;x&lt;/name&gt;\n&lt;/config&gt;<ol>");
			expect(prose).toContain("<ol><li><p>loose</p></li><li><p>list</p></li></ol>");
		}
	});

	test("keeps one-line fences, which are drawn inline, on separate lines", () => {
		const html = renderToStaticMarkup(
			<MessageView
				message={{
					...userMessage,
					content: [{ type: "text", text: "```\na\n```\n\n```\nb\n```\n\n```ts\nc\n```" }],
				}}
				tools={{}}
			/>,
		);
		expect(html).toContain('>a</code>\n<code class="md__inline-code">b</code><div');
	});

	test("keeps Motion on a sending bubble but not a queued row", () => {
		const message = { text: "on its way", images: [], files: [], localId: "outgoing-1" };
		const sending = renderToStaticMarkup(<PendingMessage message={message} state="sending" />);
		const queued = renderToStaticMarkup(<PendingMessage message={message} state="queued" />);

		expect(sending).toContain("opacity:0");
		expect(sending).toContain("translateY(8px)");
		expect(sending).toContain("message-view__user-bubble");
		expect(queued).not.toContain('style="opacity:0');
		expect(queued).toContain("message-view--queued");
	});

	test("offers to remove a queued message once the server lists it", () => {
		const message = { text: "next", images: [], files: [], localId: "q" };
		const listed = {
			id: "q",
			mode: "steer" as const,
			text: "next",
			images: 2,
			files: ["plan.pdf"],
		};
		const draw = (shown: typeof message & { listed?: typeof listed }) =>
			renderToStaticMarkup(<PendingMessage message={shown} state="queued" onRemove={() => {}} />);

		expect(draw(message)).not.toContain("message-view__queued-remove");
		const html = draw({ ...message, listed });
		expect(html).toContain("message-view__queued-remove");
		expect(html).toContain("2 images");
		expect(html).toContain("plan.pdf");
	});

	test("keeps queued skill and attachment details with the local identity", () => {
		const html = renderToStaticMarkup(
			<PendingMessage
				message={{
					text: "/skill:team-skills-pr Create a PR for the current branch.",
					images: [{ type: "image", mimeType: "image/png", data: "image" }],
					files: [{ name: "plan.pdf", mimeType: "application/pdf", data: "pdf" }],
					localId: "queued-1",
				}}
				state="queued"
			/>,
		);

		expect(html).toContain('data-local-id="queued-1"');
		expect(html).toContain("message-view__skill-name");
		expect(html).toContain("team-skills-pr");
		expect(html).toContain("Create a PR for the current branch.");
		expect(html).toContain("1 image");
		expect(html).toContain("plan.pdf");
		expect(html).not.toContain("/skill:team-skills-pr");
	});

	test("renders skill invocations as an inspectable first-party card", () => {
		const html = renderToStaticMarkup(<MessageView message={skillMessage} tools={{}} />);

		expect(html).toContain("message-view__skill");
		expect(html).toContain("team-skills-pr");
		expect(html).toContain("/project/.pi/skills/team-skills-pr/SKILL.md");
		expect(html).toContain("Create a PR for the current branch.");
		expect(html).not.toContain("&lt;skill name=");
		expect(html).toContain('message-view__user-text">Create a PR');
	});
	test("renders pending skill commands as a clean token", () => {
		const html = renderToStaticMarkup(
			<PendingMessage
				message={{
					text: "/skill:team-skills-pr Create a PR for the current branch.",
					images: [],
					files: [],
				}}
				state="sending"
			/>,
		);

		expect(html).toContain("message-view__skill-name");
		expect(html).toContain("team-skills-pr");
		expect(html).toContain("Create a PR for the current branch.");
		expect(html).not.toContain("/skill:team-skills-pr");
	});

	test("renders branch position and disables the edge arrow", () => {
		const html = render({
			entryId: "entry-2",
			text: "continue from here",
			branch: { position: 1, total: 2, nextEntryId: "entry-3" },
		});

		expect(html).toContain("1 / 2");
		expect(html).toContain('aria-label="Next branch">');
		expect(html).toContain('aria-label="Previous branch" disabled=""');
	});

	test("disables branch controls while a navigation is in flight", () => {
		const html = render(
			{
				entryId: "entry-2",
				text: "continue from here",
				branch: { position: 1, total: 2, nextEntryId: "entry-3" },
			},
			true,
		);

		expect(html).toContain('aria-label="Branch from here" disabled=""');
		expect(html).toContain('aria-label="Previous branch" disabled=""');
		expect(html).toContain('aria-label="Next branch" disabled=""');
	});

	/*
	 * Reverting sits with branching because both act on the message that began the turn.
	 * A turn that called no tools has a message and no run summary, so this is also the
	 * only place it can be offered from.
	 */
	test("offers reverting beside branching, and only when a turn was recorded", () => {
		const withRecord = render({ entryId: "entry-1", text: "continue from here" }, false, {
			revertAvailable: true,
		});
		const withoutRecord = render({ entryId: "entry-1", text: "continue from here" });

		expect(withRecord).toContain('aria-label="Revert this turn"');
		expect(withoutRecord).not.toContain("Revert this turn");
	});

	test("shows why reverting is unavailable rather than hiding the control", () => {
		const html = render({ entryId: "entry-1", text: "continue from here" }, false, {
			revertAvailable: false,
		});

		expect(html).toContain("reverting needs a git repository");
		expect(html).toContain('disabled=""');
	});
});

/*
 * The watchdog's warning used to render as nothing: every `custom` message went to
 * the notice view, which drops anything that is not a completion notice. The model
 * then acted on a verdict the person watching had never been shown.
 */
describe("watchdog check-in", () => {
	const checkin: ChatMessage = {
		id: "msg:9",
		index: 9,
		timestamp: 9,
		role: "custom",
		customType: "subagent-checkin",
		display: true,
		content: [
			{
				type: "text",
				text: "Watchdog check-in on agent task-2 (3b055592-0105-4f8): NEEDS-ATTENTION: stopped after a provider transport failure.\n\nRead it with get_subagent_result, redirect it with steer_subagent, or stop it.",
			},
		],
	};

	test("shows the verdict and the helper it is about", () => {
		const html = renderToStaticMarkup(<MessageView message={checkin} tools={{}} />);
		expect(html).toContain("Check on task-2");
		expect(html).toContain("work-row--waiting");
		expect(html).toContain("stopped after a provider transport failure");
		// The half addressed to the model is instruction, not news.
		expect(html).not.toContain("get_subagent_result");
	});

	test("offers the transcript of the helper it names", () => {
		const html = renderToStaticMarkup(
			<MessageView
				message={checkin}
				tools={{}}
				runs={[
					{
						id: "3b055592-0105-4f8",
						agentId: "3b055592-0105-4f8",
						toolCallId: "call-a",
						state: "background",
						background: true,
					},
				]}
				onOpenSubagent={() => undefined}
			/>,
		);
		expect(html).toContain('<button type="button" class="work-row work-row--waiting"');
	});
});

describe("the compaction divider", () => {
	const divider = (details: Record<string, unknown>): string =>
		renderToStaticMarkup(
			<MessageView
				message={{
					id: "msg:0",
					index: 0,
					timestamp: 1,
					role: "custom",
					customType: "mica.compaction",
					display: true,
					content: [],
					details,
				}}
				tools={{}}
			/>,
		);

	test("keeps the summary behind the rule and says nothing about method or sizes", () => {
		const html = divider({
			summary: "resume",
			tokensBefore: 152_000,
			method: "snapcompact",
			frames: 8,
		});
		expect(html).toContain("Older messages compacted");
		expect(html).toContain("resume");
		expect(html).not.toContain("152k");
		expect(html).not.toContain("frames");
		expect(html).toContain("<details");
	});

	test("offers no disclosure when there is nothing behind it", () => {
		expect(divider({ summary: "", tokensBefore: 10 })).not.toContain("<details");
	});

	test("an unreadable payload draws nothing rather than a broken row", () => {
		expect(divider({ tokensBefore: "lots" })).toBe("");
	});
});

describe("assistant message footer", () => {
	const assistant: ChatMessage = { ...userMessage, role: "assistant" };
	test("marks aborted messages, including empty ones, but not normal messages", () => {
		for (const content of [assistant.content, []]) {
			const html = renderToStaticMarkup(
				<MessageView message={{ ...assistant, content, stopReason: "aborted" }} tools={{}} />,
			);
			expect(html).toContain("Interrupted");
		}
		expect(renderToStaticMarkup(<MessageView message={assistant} tools={{}} />)).not.toContain(
			"Interrupted",
		);
	});
	test("offers copy without user-only actions", () => {
		const html = renderToStaticMarkup(
			<MessageView message={assistant} tools={{}} onRevert={() => undefined} />,
		);
		expect(html).toContain('aria-label="Copy message"');
		expect(html).not.toContain("Revert this turn");
		expect(html).not.toContain("Branch from here");
	});
});

describe("message times", () => {
	test("uses local time today and includes the date for older messages", () => {
		const now = new Date(2026, 10, 14, 15, 0);
		const today = new Date(2026, 10, 14, 14, 32);
		const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
		expect(messageTime(today.getTime(), now)).toBe(time.format(today));
		for (const year of [2026, 2025]) {
			const earlier = new Date(year, 10, 12, 14, 32);
			const date = new Intl.DateTimeFormat(undefined, {
				month: "short",
				day: "numeric",
				...(year !== 2026 ? { year: "numeric" as const } : {}),
			}).format(earlier);
			expect(messageTime(earlier.getTime(), now)).toBe(`${date}, ${time.format(earlier)}`);
		}
	});
	test("omits unknown times and keeps short messages free of fold controls", () => {
		const html = renderToStaticMarkup(
			<MessageView message={{ ...userMessage, timestamp: 0 }} tools={{}} />,
		);
		expect(html).not.toContain("<time");
		expect(html).not.toContain("show all");
		expect(render()).toContain('dateTime="1970-01-01T00:00:00.001Z"');
	});
});
