/**
 * A scripted model for the dev server, so every state the UI has can be reached on
 * demand without a provider: a question, an approval, tool cards, a long streamed
 * turn, running helpers, thinking and a failed turn.
 *
 * The dev server loads this into every host it starts. Pick `dev/states` in the
 * model picker and send one of the words in `HELP`. Everything goes through the real
 * host, server and protocol, so what appears is what a live agent would produce.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AssistantMessage,
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxThinking,
	fauxToolCall,
} from "../packages/agent-host/node_modules/@earendil-works/pi-ai";
import type { ExtensionAPI } from "../packages/agent-host/node_modules/@earendil-works/pi-coding-agent";

const HELP = `Scripted dev model. Send one word:

- \`ask\`: two questions through \`ask_user\`
- \`approve\`: a \`bash\` call, which asks first when the approval gate is on
- \`tools\`: \`bash\` and \`read\` cards, one of them failing
- \`work\`: a whole turn of reading, editing and running, with a line between the steps
- \`commands\`: commands that finish at once, print, stay silent, draw a progress bar and run together
- \`slow\`: a long markdown answer, streamed for about 15 seconds
- \`helpers\`: two background helpers that stream for a while
- \`think\`: thinking, then an answer
- \`plan\`: a draft through \`propose_plan\`, once planning is on
- \`error\`: a turn that fails`;

const SLOW = `## A long answer

This streams slowly so the running turn can be looked at: the composer's Stop button, the
working indicator, the scroll anchoring, and what the sidebar shows for a busy session.

### A list

1. The first item, with \`inline code\` and **bold** text.
2. The second item, long enough to wrap onto a second line on a phone-width screen, which
   is where wrapping inside list items usually goes wrong.
3. A third, with a [link](https://example.com).

### Code

\`\`\`ts
export function greet(name: string): string {
	return \`Hello, \${name}.\`;
}
\`\`\`

### A table

| State | Where it shows | Reached by |
| --- | --- | --- |
| Question | Above the composer | \`ask\` |
| Approval | In the transcript | \`approve\` |
| Helpers | Active Work | \`helpers\` |

> A quote, to check its rule and indent against the paragraphs around it.

That is the end of the long answer. ${"Filler that keeps the stream going a little longer. ".repeat(12)}`;

/*
 * A helper's own agent file outranks the `model` argument, so a stock agent type
 * would spend real quota. This one is pinned to the scripted model and written
 * into the dev work directory as a project agent by `writeScriptedAgent`.
 */
export const SCRIPTED_AGENT = "scripted";

export function writeScriptedAgent(workDir: string): void {
	const directory = join(workDir, ".pi", "agents");
	mkdirSync(directory, { recursive: true });
	writeFileSync(
		join(directory, `${SCRIPTED_AGENT}.md`),
		[
			"---",
			"description: Answers from the scripted dev model. Dev server only.",
			"model: dev/states",
			"---",
			"",
			"Follow the scripted dev model.",
			"",
		].join("\n"),
	);
}

const SCRIPTS: Record<string, () => AssistantMessage> = {
	ask: () =>
		fauxAssistantMessage(
			fauxToolCall("ask_user", {
				questions: [
					{
						id: "storage",
						header: "Storage",
						question: "Which storage backend should the index use?",
						options: [
							{ label: "SQLite", description: "One file in the worktree, no service." },
							{
								label: "Postgres",
								description: "A server to run, in exchange for concurrent writers.",
								preview: "DATABASE_URL=postgres://localhost/index",
							},
						],
						recommended: 0,
					},
					{
						id: "checks",
						header: "Checks",
						question: "Which checks should run before each commit?",
						options: [
							{ label: "Type-check", description: "About 20 seconds." },
							{ label: "Lint", description: "About 2 seconds." },
							{ label: "Unit tests", description: "About a minute." },
						],
						multi: true,
					},
				],
			}),
			{ stopReason: "toolUse" },
		),
	plan: () =>
		fauxAssistantMessage(
			fauxToolCall("propose_plan", {
				title: "Index the worktree with SQLite",
				plan: [
					"## Goal",
					"",
					"Keep a searchable index of the worktree in one SQLite file.",
					"",
					"## Steps",
					"",
					"1. Add the schema and a migration.",
					"2. Fill the index on start, then follow file changes.",
					"3. Answer search requests from the index.",
					"",
					"## Validation",
					"",
					"- `bun test packages/server/src/index`",
				].join("\n"),
			}),
			{ stopReason: "toolUse" },
		),
	approve: () =>
		fauxAssistantMessage(
			[
				fauxText("This needs a shell command."),
				fauxToolCall("bash", { command: "echo 'approved and ran'" }),
			],
			{ stopReason: "toolUse" },
		),
	tools: () =>
		fauxAssistantMessage(
			[
				fauxToolCall("bash", { command: "ls -la" }),
				fauxToolCall("read", { path: "does-not-exist.md" }),
			],
			{ stopReason: "toolUse" },
		),
	slow: () => fauxAssistantMessage(SLOW),
	helpers: () =>
		fauxAssistantMessage(
			[1, 2].map((index) =>
				fauxToolCall("Agent", {
					description: `Scripted helper ${index}`,
					prompt: "slow",
					subagent_type: SCRIPTED_AGENT,
					run_in_background: true,
				}),
			),
			{ stopReason: "toolUse" },
		),
	think: () =>
		fauxAssistantMessage([
			fauxThinking(
				"The question is short, so the answer can be too. Checking nothing else is implied.",
			),
			fauxText("Thought about it; the answer is yes."),
		]),
	error: () =>
		fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: "Scripted failure from the dev model.",
		}),
};

const WORK_FILE = join(tmpdir(), "mica-dev-states.ts");

/* One entry per model call, so the run in the transcript grows the way a real one does. */
const WORK: readonly AssistantMessage["content"][] = [
	[
		fauxText("I’ll read what is there first, then change it."),
		fauxToolCall("read", { path: "package.json" }),
		fauxToolCall("read", { path: "README.md" }),
	],
	[fauxToolCall("bash", { command: "sleep 2; git log --oneline -3" })],
	[
		fauxToolCall("write", {
			path: WORK_FILE,
			content: "export const width = 800;\nexport const gutter = 24;\n",
		}),
	],
	[
		fauxText("The width has to grow a little on a wide window."),
		fauxToolCall("edit", {
			path: WORK_FILE,
			edits: [
				{
					oldText: "export const width = 800;",
					newText: "export const width = 880;\nexport const narrow = 800;",
				},
			],
		}),
	],
	[fauxToolCall("bash", { command: "sleep 5; echo 'All 1,462 tests passed'" })],
	[
		fauxText(
			[
				"## The column is wider",
				"",
				"It now grows from 800 to 880 pixels on a wide window, and stops there.",
				"",
				"- **Prose** keeps its measure, so lines are no longer than before.",
				"- **Code and tables** use the whole card.",
				"",
				"All tests passed.",
			].join("\n"),
		),
	],
];

const command = (description: string, line: string) =>
	fauxToolCall("bash", { description, command: line });

const COMMANDS: readonly AssistantMessage["content"][] = [
	[command("Reading the branch", "echo main")],
	[
		fauxText("The checks are running, so I’ll wait for them."),
		command(
			"Waiting for the CI checks of #8194",
			`for i in $(seq 10 34); do printf '\\033[32m15:%d:00Z\\033[0m check-%d SUCCESS %s\\n' $i $i "$(printf 'and a long tail %.0s' $(seq 1 20))"; sleep 1; done`,
		),
	],
	[fauxText("Next one says nothing."), command("Building the release", "sleep 8")],
	[
		fauxText("Then a download."),
		command(
			"Downloading the test files",
			"echo Fetching; for i in $(seq 1 40); do printf '\\r%3d%% of 120 MB' $((i * 5 / 2)); sleep 0.2; done; echo",
		),
	],
	[
		fauxText("And two at once."),
		command("Running the server tests", "for i in $(seq 1 12); do echo server $i; sleep 1; done"),
		command("Running the UI tests", "for i in $(seq 1 7); do echo ui $i; sleep 1; done"),
	],
	[fauxToolCall("bash", { command: "echo no words were given" })],
	[fauxText("All done.")],
];

type Message = { role: string; content: unknown };

function textOf(message: Message | undefined): string {
	if (!message) return "";
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	return message.content
		.map((part: { type?: string; text?: string }) => (part.type === "text" ? part.text : ""))
		.join("");
}

const faux = fauxProvider({
	provider: "dev",
	api: "dev-states",
	tokensPerSecond: 40,
	models: [
		{
			id: "states",
			name: "Scripted states",
			reasoning: true,
			contextWindow: 200_000,
			maxTokens: 8_192,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
	],
});

/*
 * The faux queue answers one call per entry and takes the entry before calling it,
 * so two helpers asking at once would find a one-entry queue empty. Keep it deep,
 * and have each answer replace itself.
 */
const QUEUE_DEPTH = 16;
const respond: FauxResponseFactory = (context) => {
	faux.appendResponses([respond]);
	const messages = context.messages as Message[];
	const last = messages.at(-1);
	const asked = messages.findLastIndex((message) => message.role === "user");
	const word = textOf(messages[asked]).trim().split(/\s+/)[0]?.toLowerCase() ?? "";
	const turn = word === "work" ? WORK : word === "commands" ? COMMANDS : undefined;
	if (turn) {
		const step = messages.slice(asked).filter((message) => message.role === "assistant").length;
		// Sent twice in a session, the same calls would find the results of the first time.
		const content = (turn[step] ?? [fauxText(HELP)]).map((part) =>
			part.type === "toolCall" ? { ...part, id: crypto.randomUUID() } : part,
		);
		return fauxAssistantMessage(content, {
			stopReason: content.some((part) => part.type === "toolCall") ? "toolUse" : "stop",
		});
	}
	if (last?.role === "toolResult") {
		return fauxAssistantMessage(`Done. The last tool said:\n\n> ${textOf(last).slice(0, 300)}`);
	}
	return SCRIPTS[word]?.() ?? fauxAssistantMessage(HELP);
};
faux.setResponses(Array.from({ length: QUEUE_DEPTH }, () => respond));

/* The dev server lists it too, so the new-session picker can start on it. */
export const devStatesProvider = faux.provider;

export default function devStates(pi: ExtensionAPI): void {
	pi.registerProvider(faux.provider);
	/*
	 * Base Pi restores a reopened session's model only once its provider counts as
	 * configured, and a keyless provider like this one counts only after an
	 * asynchronous refresh that restore does not wait for. The session then falls
	 * back to the default model and a scripted session quietly spends real quota.
	 * So put it back, retrying until the refresh lands.
	 */
	pi.on("session_start", async (_event, ctx) => {
		const selected = ctx.sessionManager
			.getBranch()
			.findLast((entry) => entry.type === "model_change");
		if (selected?.type !== "model_change" || selected.provider !== faux.provider.id) return;
		if (ctx.model?.provider === faux.provider.id) return;
		const model = ctx.modelRegistry.find(faux.provider.id, selected.modelId);
		if (!model) return;
		for (let attempt = 0; attempt < 20; attempt += 1) {
			if (await pi.setModel(model)) return;
			await Bun.sleep(50);
		}
	});
}
