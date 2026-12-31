/**
 * The agent asking you a question.
 *
 * The agent stops part way through a job, puts a short list of options on screen, and
 * waits. The turn does not end. The tool call is still open and the child is still
 * alive, so nothing moves until an answer comes back.
 *
 * omp has a question tool of its own. Mica cannot answer it: omp's RPC mode never
 * offers the rich dialog, and its plain path is a sequence of blocking terminal dialogs
 * that no client can reply to. So the bridge extension switches omp's tool off, and this
 * one takes its place. The shapes here follow omp's, so a model writes the same call it
 * would have written anyway.
 *
 * A batch is one payload and one round trip. Every question is answered before anything
 * reaches the agent, which is why an answer carries the whole set rather than one at a
 * time.
 */
import { z } from "zod";

/** How much text any one field may carry, so a bad call cannot flood a client. */
const SHORT = 400;
const LONG = 4_000;

/**
 * One thing a person can choose.
 *
 * `description` says what choosing it means. `preview` is longer supporting content,
 * such as a snippet, which a client draws only for the option actually chosen.
 */
export const AskOptionSchema = z
	.object({
		label: z.string().min(1).max(SHORT),
		description: z.string().max(LONG).optional(),
		preview: z.string().max(LONG).optional(),
	})
	.strict();
export type AskOption = z.infer<typeof AskOptionSchema>;

/**
 * Labels a client adds itself, which the agent may not use.
 *
 * Every question offers a way out into free text, whatever the agent wrote, and a way to
 * refuse the whole list and talk instead. An agent that wrote one of these as an option
 * would produce two rows that look the same and do different things.
 */
export const RESERVED_ASK_LABELS: readonly string[] = [
	"Other (type your own)",
	"Chat about this",
	"Next →",
];

/** The most questions one call may ask, and the most options any one may offer. */
export const MAX_ASK_QUESTIONS = 8;
export const MAX_ASK_OPTIONS = 12;

/**
 * One question.
 *
 * `multi` turns the list from one choice into several. `recommended` is the index of the
 * option the agent would pick, which a client marks rather than pre-selects.
 */
export const AskQuestionSchema = z
	.object({
		id: z.string().min(1).max(SHORT),
		question: z.string().min(1).max(LONG),
		/** A short chip naming the subject, for a client with room to draw one. */
		header: z.string().max(SHORT).optional(),
		options: z.array(AskOptionSchema).min(2).max(MAX_ASK_OPTIONS),
		multi: z.boolean().optional(),
		recommended: z.int().nonnegative().optional(),
	})
	.strict()
	.refine(
		(question) =>
			question.recommended === undefined || question.recommended < question.options.length,
		{ message: "the recommended option is not one of the options", path: ["recommended"] },
	)
	.refine(
		(question) => !question.options.some((option) => RESERVED_ASK_LABELS.includes(option.label)),
		{ message: "an option uses a label the client adds itself", path: ["options"] },
	);
export type AskQuestion = z.infer<typeof AskQuestionSchema>;

/**
 * A question waiting on an answer.
 *
 * `askedAt` is the server's clock, not the client's. A client counts the wait from it,
 * and that count survives a reconnect, because the socket is not what is being timed.
 *
 * There is no expiry. A question holds the turn open for as long as it takes, the way a
 * plan does, because a question answered by a machine is worse than one still waiting.
 */
export const PendingAskSchema = z
	.object({
		askId: z.string(),
		questions: z.array(AskQuestionSchema).min(1).max(MAX_ASK_QUESTIONS),
		askedAt: z.number(),
	})
	.strict();
export type PendingAsk = z.infer<typeof PendingAskSchema>;

/** What was chosen for one question. */
export const AskAnswerSchema = z
	.object({
		questionId: z.string().min(1),
		/** Labels, in the order they were offered. Empty when only free text was given. */
		selectedOptions: z.array(z.string().max(SHORT)).max(MAX_ASK_OPTIONS),
		/** What was typed under "Other". */
		customInput: z.string().max(LONG).optional(),
	})
	.strict()
	.refine(
		(answer) => answer.selectedOptions.length > 0 || (answer.customInput?.trim().length ?? 0) > 0,
		{ message: "an answer needs a chosen option or some text", path: ["selectedOptions"] },
	);
export type AskAnswer = z.infer<typeof AskAnswerSchema>;

/**
 * How a question stopped waiting.
 *
 * `answered` carries the choices. `chat` is a person declining the whole list and asking
 * to talk it through, which is a real answer rather than a cancel: the agent is told so
 * and raises the questions in prose. `cancelled` is nobody answering, because the turn
 * was stopped or the child went away.
 */
export const AskOutcomeSchema = z.enum(["answered", "chat", "cancelled"]);
export type AskOutcome = z.infer<typeof AskOutcomeSchema>;

/** A settled question, as a client learns of it. */
export const AskSettlementSchema = z
	.object({
		askId: z.string(),
		outcome: AskOutcomeSchema,
		/** Why, when nobody answered. */
		reason: z.string().optional(),
	})
	.strict();
export type AskSettlement = z.infer<typeof AskSettlementSchema>;
