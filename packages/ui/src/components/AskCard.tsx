/**
 * The question the agent is waiting on. It takes the reply box's place, because it is what
 * the next message answers, and folds to a strip on top of the box so the transcript can be
 * read and a draft finished. It cannot be dismissed: the tool call is open behind it.
 *
 * One question is on screen at a time. An answered one becomes a row that opens it again.
 * Nothing reaches the agent until the last question is answered.
 */
import type { AskAnswer, AskQuestion, PendingAsk } from "@mica/protocol";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { CommandError } from "../lib/client.ts";
import { useFilesStore } from "../lib/files-store.ts";
import { usePhone } from "../lib/phone.ts";
import { CaretUpGlyph } from "./icons.tsx";

/**
 * How long the options stay inert after the card appears.
 *
 * A reconnect replays the question onto a new socket, and a click already on its way to
 * the old card would otherwise land on the new one and answer for you.
 */
const INERT_MS = 400;
/** Past this a question reads as a paragraph and is set like one. */
const LONG_QUESTION = 140;
const FOLD_DISTANCE = 60;

export type AskCardProps = {
	ask: PendingAsk | null;
	/** Names the question answered, which can be one that has since gone, so the server decides. */
	onAnswer: (askId: string, answers: AskAnswer[], note?: string) => void | Promise<void>;
	onSendAsMessage?: (text: string) => void;
	expired?: boolean;
	/** Decline the list and ask to talk it through instead. */
	onChat: () => void;
	/** The card has gone, which can be after the question it held did. */
	onClosed?: () => void;
	/** Stops the turn the question holds open. */
	onStop?: () => void;
	/** Changes when the focus belongs in the reply box, which the open card stands in for. */
	focusToken?: number;
	/** Changes when the reader asks to reply, or opens something over the card, which folds it. */
	replyToken?: number;
};

/**
 * What a person has put together for one question, before it is sent. `typed` outlives
 * `otherChosen`: picking a listed option unchooses the typed answer but keeps it on screen.
 */
type Draft = { selected: string[]; typed: string; otherChosen: boolean };

const emptyDraft = (): Draft => ({ selected: [], typed: "", otherChosen: false });

/** Whether a draft says enough to count as an answer. */
export function draftIsAnswered(draft: Draft): boolean {
	if (draft.selected.length > 0) return true;
	return draft.otherChosen && draft.typed.trim().length > 0;
}

/** Turn a draft into what the wire carries. */
export function draftToAnswer(question: AskQuestion, draft: Draft): AskAnswer {
	const typed = draft.typed.trim();
	return {
		questionId: question.id,
		selectedOptions: [...draft.selected],
		...(draft.otherChosen && typed.length > 0 ? { customInput: typed } : {}),
	};
}

/** What the row of an answered question shows. */
export function chosenLabel(draft: Draft): string {
	const typed = draft.otherChosen ? draft.typed.trim() : "";
	return [...draft.selected, typed].filter(Boolean).join(", ");
}

export function answersAsMessage(
	questions: AskQuestion[],
	answers: AskAnswer[],
	note?: string,
): string {
	return questions
		.flatMap((question) => {
			const answer = answers.find((entry) => entry.questionId === question.id);
			const text =
				answer && [...answer.selectedOptions, answer.customInput].filter(Boolean).join(", ");
			return text ? [`${question.question}: ${text}`] : [];
		})
		.concat(note?.trim() ? [note.trim()] : [])
		.join("\n");
}

/** Someone in the middle of a sentence keeps the field they are writing in. */
function isWriting(): boolean {
	if (typeof document === "undefined") return false;
	const field = document.activeElement;
	return field instanceof HTMLTextAreaElement && field.value.trim() !== "";
}

export function AskCard(props: AskCardProps) {
	const [held, setHeld] = useState(props.ask);
	const [dirty, setDirty] = useState(false);
	/* `ask.settled` can arrive before the reply to the send, so a question that
	 * vanishes mid-send has not expired; the send's outcome decides. */
	const [sending, setSending] = useState(false);
	const inFlight = useRef(false);
	if (props.ask && props.ask.askId !== held?.askId && !dirty) {
		setHeld(props.ask);
	}
	const ask = dirty ? held : (props.ask ?? held);
	if (!ask || (!props.ask && !dirty)) return null;
	return (
		<AskCardContent
			key={ask.askId}
			{...props}
			ask={ask}
			expired={props.expired || (!sending && props.ask?.askId !== ask.askId)}
			onAnswer={async (answers, note) => {
				if (inFlight.current) return;
				inFlight.current = true;
				setSending(true);
				try {
					await props.onAnswer(ask.askId, answers, note);
					setDirty(false);
				} finally {
					inFlight.current = false;
					setSending(false);
				}
			}}
			onSendAsMessage={(text) => {
				props.onSendAsMessage?.(text);
				setDirty(false);
			}}
			onDirty={() => setDirty(true)}
		/>
	);
}

function AskCardContent({
	ask,
	onAnswer,
	onChat,
	onSendAsMessage,
	onClosed,
	onStop,
	focusToken,
	replyToken,
	expired = false,
	onDirty,
}: Omit<AskCardProps, "ask" | "onAnswer"> & {
	ask: PendingAsk;
	onAnswer: (answers: AskAnswer[], note?: string) => void | Promise<void>;
	onDirty: () => void;
}) {
	const phone = usePhone();
	const [answerError, setAnswerError] = useState<string | null>(null);
	const [rejected, setRejected] = useState(false);
	const [drafts, setDrafts] = useState<Record<string, Draft>>({});
	const [openIndex, setOpenIndex] = useState(0);
	const [note, setNote] = useState<string | null>(null);
	const [live, setLive] = useState(false);
	const [collapsed, setCollapsed] = useState(isWriting);
	/*
	 * Another pane writes in the reply box, or sends the reader there. Folded during the render
	 * rather than in an effect: the box takes the focus in an effect of the same commit, and
	 * cannot while covered.
	 */
	const inserting = useFilesStore((state) => state.pendingReference !== null);
	const [seenReply, setSeenReply] = useState(replyToken);
	if ((inserting && !collapsed) || seenReply !== replyToken) {
		setSeenReply(replyToken);
		setCollapsed(true);
	}
	const cardRef = useRef<HTMLElement>(null);
	const otherRef = useRef<HTMLTextAreaElement>(null);
	const noteRef = useRef<HTMLTextAreaElement>(null);
	const drag = useRef({ y: 0, dy: 0, held: false });

	useEffect(() => {
		const timer = window.setTimeout(() => setLive(true), INERT_MS);
		return () => window.clearTimeout(timer);
	}, []);

	const closed = useRef(onClosed);
	closed.current = onClosed;
	useEffect(() => () => closed.current?.(), []);

	/* The box the card covers can no longer hold the focus, so the card takes it over. */
	const seenToken = useRef(focusToken);
	useLayoutEffect(() => {
		const sent = seenToken.current !== focusToken;
		seenToken.current = focusToken;
		if (phone || collapsed || cardRef.current?.contains(document.activeElement)) return;
		const focused = document.activeElement;
		if (sent || focused === document.body || focused?.closest(".session-composer"))
			cardRef.current?.focus({ preventScroll: true });
	}, [phone, collapsed, focusToken]);

	const questions = ask.questions;
	const current = questions[openIndex];
	const long = (current?.question.length ?? 0) > LONG_QUESTION;
	const draftFor = (question: AskQuestion): Draft => drafts[question.id] ?? emptyDraft();
	/*
	 * Answer appears only when nothing else is left to answer. Counting answers would say
	 * "Answer" on the first question the moment you picked something, with a second
	 * question still untouched behind it.
	 */
	const isLast = !questions.some(
		(question, index) => index !== openIndex && !draftIsAnswered(draftFor(question)),
	);
	const currentDraft = current ? draftFor(current) : emptyDraft();
	const ready = draftIsAnswered(currentDraft);

	// The typed answer grows to a few lines before it scrolls; the cap is in the CSS. The
	// width decides the wrap, so a narrower pane remeasures too.
	// biome-ignore lint/correctness/useExhaustiveDependencies: the text and the question decide the height, and folding mounts the field anew.
	useLayoutEffect(() => {
		const element = otherRef.current;
		if (!element) return;
		const measure = () => {
			element.style.height = "auto";
			element.style.height = `${element.scrollHeight}px`;
		};
		measure();
		let width = element.clientWidth;
		const observer = new ResizeObserver(() => {
			if (element.clientWidth === width) return;
			width = element.clientWidth;
			measure();
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, [currentDraft.typed, openIndex, collapsed]);

	const update = (question: AskQuestion, change: Partial<Draft>): void => {
		onDirty();
		setDrafts((held) => ({
			...held,
			[question.id]: { ...(held[question.id] ?? emptyDraft()), ...change },
		}));
	};

	const pick = (question: AskQuestion, label: string): void => {
		if (!live) return;
		const draft = draftFor(question);
		if (question.multi === true) {
			const selected = draft.selected.includes(label)
				? draft.selected.filter((entry) => entry !== label)
				: [...draft.selected, label];
			update(question, { selected });
			return;
		}
		update(question, { selected: [label], otherChosen: false });
	};

	/** The typed answer. In a single-choice question it replaces the listed pick. */
	const type = (question: AskQuestion, typed: string): void => {
		if (typed.trim() === "") update(question, { typed, otherChosen: false });
		else
			update(question, {
				typed,
				otherChosen: true,
				...(question.multi === true ? {} : { selected: [] }),
			});
	};

	const openQuestion = (index: number): void => {
		setOpenIndex(index);
		cardRef.current?.scrollTo(0, 0);
	};

	/** Move on, or send when this was the last one. */
	const advance = (): void => {
		if (!current || !ready || !live) return;
		const next = questions.findIndex(
			(question, index) => index !== openIndex && !draftIsAnswered(draftFor(question)),
		);
		if (next === -1) {
			Promise.resolve(
				onAnswer(
					questions.map((question) => draftToAnswer(question, draftFor(question))),
					note ?? undefined,
				),
			).catch((error: unknown) => {
				if (error instanceof CommandError && error.protocolError.code === "invalid_state") {
					setRejected(true);
				} else {
					setAnswerError(error instanceof Error ? error.message : String(error));
				}
			});
			return;
		}
		openQuestion(next);
		// The typed-answer field is reused by the next question; a digit meant to pick an
		// option there must not land in it.
		cardRef.current?.focus();
	};

	const handleKeys = (event: React.KeyboardEvent): void => {
		if (collapsed) return;
		if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			advance();
			return;
		}
		if (!current || event.target instanceof HTMLTextAreaElement) return;
		if (event.key === "Escape") {
			event.preventDefault();
			onStop?.();
			return;
		}
		if (/^[1-9]$/.test(event.key)) {
			const index = Number(event.key) - 1;
			const option = current.options[index];
			if (option) {
				event.preventDefault();
				pick(current, option.label);
			} else if (index === current.options.length) {
				event.preventDefault();
				otherRef.current?.focus();
			}
		}
	};

	/* On a phone the card is a sheet, and pulls down like one. */
	const pull = (event: React.PointerEvent): void => {
		const { current: state } = drag;
		const card = cardRef.current;
		if (!state.held || !card) return;
		state.dy = Math.max(0, event.clientY - state.y);
		card.style.transition = "none";
		card.style.transform = `translateY(${state.dy}px)`;
	};
	const release = (event: React.PointerEvent): void => {
		const { current: state } = drag;
		const card = cardRef.current;
		if (!state.held || !card) return;
		state.held = false;
		card.style.transition = "";
		card.style.transform = "";
		if (event.type === "pointerup" && state.dy > FOLD_DISTANCE) setCollapsed(true);
	};
	const pulled = {
		onPointerDown: (event: React.PointerEvent): void => {
			drag.current = { y: event.clientY, dy: 0, held: phone && !collapsed };
			if (drag.current.held) event.currentTarget.setPointerCapture(event.pointerId);
		},
		onPointerMove: pull,
		onPointerUp: release,
		onPointerCancel: release,
	};

	if (expired || rejected) {
		return (
			<section className="ask-card" data-collapsed="true">
				<p className="ask-card__ended">This question ended before your answer arrived.</p>
				<button
					type="button"
					className="ask-card__quiet"
					onClick={() =>
						onSendAsMessage?.(
							answersAsMessage(
								questions,
								questions.map((question) => draftToAnswer(question, draftFor(question))),
								note ?? undefined,
							),
						)
					}
				>
					Send as a message
				</button>
			</section>
		);
	}

	return (
		<section
			className="ask-card"
			data-collapsed={collapsed}
			ref={cardRef}
			tabIndex={-1}
			aria-label="The agent is waiting for your answer"
			onKeyDown={handleKeys}
		>
			{phone && !collapsed ? <div className="ask-card__grab" {...pulled} /> : null}
			{collapsed
				? null
				: questions.map((question, index) => {
						const draft = draftFor(question);
						if (index === openIndex || !draftIsAnswered(draft)) return null;
						return (
							<button
								type="button"
								key={question.id}
								className="ask-card__answered"
								onClick={() => openQuestion(index)}
							>
								<span>{question.question}</span>
								<b>{chosenLabel(draft)}</b>
							</button>
						);
					})}

			<button
				type="button"
				className="ask-card__head"
				data-long={long}
				aria-expanded={!collapsed}
				onClick={() => {
					// The click that ends a pull is not one on the head.
					if (drag.current.dy <= 8) setCollapsed((held) => !held);
				}}
				{...pulled}
			>
				<span className="ask-card__mark" aria-hidden="true">
					?
				</span>
				<span className="ask-card__question">{current?.question}</span>
				{questions.length > 1 ? (
					<span className="ask-card__step">
						{openIndex + 1} of {questions.length}
					</span>
				) : null}
				<CaretUpGlyph className="ask-card__caret" />
			</button>

			{current && !collapsed ? (
				<>
					<div className="ask-card__body">
						{current.options.map((option, index) => {
							const selected = currentDraft.selected.includes(option.label);
							return (
								<div key={option.label}>
									<button
										type="button"
										className="ask-card__option"
										data-selected={selected}
										data-inert={!live}
										onClick={() => pick(current, option.label)}
									>
										<span
											className="ask-card__control"
											data-shape={current.multi === true ? "square" : "circle"}
											data-on={selected}
											aria-hidden="true"
										/>
										<span className="ask-card__option-body">
											<span className="ask-card__option-label">
												{option.label}
												{current.recommended === index ? <em>Recommended</em> : null}
											</span>
											{option.description ? (
												<span className="ask-card__option-description">{option.description}</span>
											) : null}
										</span>
									</button>
									{/* Only under the option actually chosen: four at once make one question 500px tall. */}
									{selected && option.preview ? (
										<pre className="ask-card__preview">{option.preview}</pre>
									) : null}
								</div>
							);
						})}
					</div>

					<footer className="ask-card__foot">
						<div className="ask-card__reply">
							{/* Its own field, so the reply box underneath never loses a draft. */}
							<textarea
								ref={otherRef}
								rows={1}
								value={currentDraft.typed}
								data-chosen={currentDraft.otherChosen}
								placeholder={
									current.options.length > 0 ? "Or answer in your own words" : "Your answer"
								}
								aria-label="Your own answer"
								onFocus={() => {
									// An empty field is not an answer, so focusing one leaves the current pick alone.
									if (!currentDraft.otherChosen && currentDraft.typed.trim() !== "")
										type(current, currentDraft.typed);
								}}
								onChange={(event) => type(current, event.target.value)}
								onKeyDown={(event) => {
									if (event.key !== "Enter" || event.shiftKey || event.metaKey || event.ctrlKey)
										return;
									event.preventDefault();
									advance();
								}}
							/>
							{note !== null ? (
								<textarea
									ref={noteRef}
									className="ask-card__note"
									value={note}
									rows={1}
									placeholder="Note"
									aria-label="A note to send with your answer"
									onChange={(event) => {
										onDirty();
										setNote(event.target.value);
									}}
								/>
							) : null}
							{answerError ? <p className="ask-card__error">{answerError}</p> : null}
						</div>
						<div className="ask-card__actions">
							<button type="button" className="ask-card__quiet" onClick={onChat} disabled={!live}>
								Chat about this
							</button>
							{note === null ? (
								<button
									type="button"
									className="ask-card__quiet"
									onClick={() => {
										setNote("");
										requestAnimationFrame(() => noteRef.current?.focus());
									}}
								>
									Add a note
								</button>
							) : null}
							<button
								type="button"
								className="ask-card__send"
								disabled={!ready || !live}
								onClick={advance}
							>
								{isLast ? "Answer" : "Next"}
							</button>
						</div>
					</footer>
				</>
			) : null}
		</section>
	);
}
