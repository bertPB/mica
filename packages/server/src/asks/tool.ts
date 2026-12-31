import type { HostToolSpec } from "@mica/agent-host";
import {
	type AskAnswer,
	type AskQuestion,
	AskQuestionSchema,
	MAX_ASK_QUESTIONS,
	RESERVED_ASK_LABELS,
} from "@mica/protocol";
import type { HostToolResult } from "../agent/runner.ts";
import type { AskBroker, AskCancelCause } from "./broker.ts";

export const ASK_TOOL_NAME = "ask_user";

const EMPTY_RESULT =
	"The call asked nothing. Write at least one question, each with at least two options, and call this again.";

export function readQuestions(
	input: unknown,
): { ok: true; questions: AskQuestion[] } | { ok: false; reason: string } {
	if (!input || typeof input !== "object" || !("questions" in input)) {
		return { ok: false, reason: EMPTY_RESULT };
	}
	const raw = input.questions;
	if (!Array.isArray(raw) || raw.length === 0) return { ok: false, reason: EMPTY_RESULT };
	if (raw.length > MAX_ASK_QUESTIONS) {
		return { ok: false, reason: `Ask at most ${MAX_ASK_QUESTIONS} questions at once.` };
	}

	const questions: AskQuestion[] = [];
	const ids = new Set<string>();
	for (const [index, value] of raw.entries()) {
		const parsed = AskQuestionSchema.safeParse(value);
		if (!parsed.success) {
			const issue = parsed.error.issues[0]?.message ?? "invalid question";
			if (issue === "an option uses a label the client adds itself") {
				return {
					ok: false,
					reason: `questions[${index}] uses a reserved option label; do not use ${RESERVED_ASK_LABELS.join(", ")}.`,
				};
			}
			return { ok: false, reason: `questions[${index}] is invalid: ${issue}` };
		}
		const question = parsed.data;
		if (ids.has(question.id)) {
			return { ok: false, reason: `questions[${index}] repeats the id \`${question.id}\`.` };
		}
		ids.add(question.id);
		questions.push(question);
	}
	return { ok: true, questions };
}

export function describeAnswers(
	questions: readonly AskQuestion[],
	answers: readonly AskAnswer[],
	note?: string,
): string {
	const answerByQuestion = new Map(answers.map((answer) => [answer.questionId, answer]));
	const lines = questions.map((question) => {
		const answer = answerByQuestion.get(question.id);
		if (!answer) return `${question.question}\n  (no answer)`;
		const choices = answer.selectedOptions.join(", ");
		const custom = answer.customInput?.trim();
		const selected =
			choices && custom
				? `${choices}, "${custom}"`
				: choices || (custom ? `"${custom}"` : "(no answer)");
		return `${question.question}\n  ${selected}`;
	});
	const body = lines.join("\n");
	return note ? `${body}\n\nThey added: ${note}` : body;
}

const ASK_TOOL: HostToolSpec = {
	name: ASK_TOOL_NAME,
	label: "Ask the user",
	description:
		"Ask the user to choose between options, and wait for the answer. Use this at a fork you should not pick alone: a design decision, an ambiguous instruction, or a choice that is expensive to undo. Give each question two or more options, each with a short label and a description saying what choosing it means. Do not use it for something you can work out by reading the code.",
	promptSnippet:
		"Use only for a material product or design choice the repository cannot answer. Inspect code and docs first, batch related questions in one call with no more than 8, and use one concise checkpoint for architectural work. Do not pause clear requests.",
	parameters: {
		type: "object",
		properties: {
			questions: {
				type: "array",
				description: "The questions to ask, at most 8. Every one is answered together.",
				items: {
					type: "object",
					properties: {
						id: { type: "string", description: "A short name for this question" },
						question: { type: "string", description: "The question, as one sentence" },
						header: { type: "string", description: "A two or three word subject chip" },
						options: {
							type: "array",
							description: "Two or more options. A way to type an answer is always added.",
							items: {
								type: "object",
								properties: {
									label: { type: "string", description: "The choice, in a few words" },
									description: {
										type: "string",
										description: "What choosing this means, and what it costs",
									},
									preview: {
										type: "string",
										description: "Longer supporting content, such as a snippet",
									},
								},
								required: ["label"],
							},
						},
						multi: { type: "boolean", description: "Allow more than one answer" },
						recommended: { type: "number", description: "Index of the option you would pick" },
					},
					required: ["id", "question", "options"],
				},
			},
		},
		required: ["questions"],
	},
};

/** Return the host description and keep execution local to this session. */
export function askToolFor(
	broker: AskBroker,
	sessionId: string,
): HostToolSpec & {
	execute: (params: unknown, signal: AbortSignal) => Promise<HostToolResult>;
} {
	return {
		...ASK_TOOL,
		execute: (params, signal) => executeAskTool(broker, sessionId, params, signal),
	};
}

/**
 * What the model is told when a question ends without an answer.
 *
 * A stopped turn is a person saying no, so it is reported as a failed call rather than
 * an answer that might invite the model to continue.
 */
function cancelledResult(cause: AskCancelCause): HostToolResult {
	switch (cause) {
		case "stopped":
			return {
				output:
					"The person stopped this turn. Do not ask again, do not call another tool, and do not carry on with the task. Stop here.",
				isError: true,
			};
		case "busy":
			return {
				output:
					"A question from this turn is already waiting for an answer. Wait for it rather than asking again.",
				isError: true,
			};
		case "empty":
			return { output: EMPTY_RESULT, isError: true };
	}
}

/** Execute a host tool call in the server process and wait for the broker answer. */
export async function executeAskTool(
	broker: AskBroker,
	sessionId: string,
	params: unknown,
	signal: AbortSignal,
): Promise<HostToolResult> {
	const read = readQuestions(params);
	if (!read.ok) return { output: read.reason, isError: true };
	const resolution = await broker.ask({ sessionId, questions: read.questions, signal });
	if (resolution.outcome === "chat") {
		const asked = read.questions.map((question) => question.question).join("\n");
		return `They would rather talk it through than pick from the list. Raise these in your own words:\n${asked}`;
	}
	if (resolution.outcome === "cancelled") {
		return cancelledResult(resolution.cause);
	}
	return describeAnswers(read.questions, resolution.answers, resolution.note);
}
