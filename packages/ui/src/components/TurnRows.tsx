import type { ModelChange, ModelInfo } from "@mica/protocol";
import { clsx } from "clsx";
import { type ComponentProps, type CSSProperties, memo, type ReactNode } from "react";
import { formatElapsed } from "../lib/active-work.ts";
import { modelDisplayName } from "../lib/models.ts";
import { usePhone } from "../lib/phone.ts";
import { DESKTOP_TURNS, foldInset, PHONE_TURNS, type SheetPart } from "../lib/turn-layout.ts";
import { summarizeTurn } from "../lib/turn-summary.ts";
import { type Turn, turnElapsed } from "../lib/turns.ts";
import type { OutgoingMessage } from "../store.ts";
import { PendingMessage } from "./MessageView.tsx";
import { TurnRule } from "./NoticeView.tsx";
import { LiveRow } from "./WorkRow.tsx";

/** One row of the conversation, and the part of the agent's card it draws. */
export function TurnRow({
	gap = 0,
	sheet,
	chat = false,
	children,
}: {
	gap?: number;
	sheet?: SheetPart | undefined;
	/** A chat has no card: the answer lies on the sheet itself. */
	chat?: boolean;
	children: ReactNode;
}) {
	return (
		<div
			className={clsx("turn-row", sheet && "turn-row--sheet", sheet && !chat && "turn-row--card")}
			data-sheet={sheet}
			style={gap > 0 ? { marginTop: gap } : undefined}
		>
			{children}
		</div>
	);
}

/** How a strip looks at its place in the stack, counted from the front one, which nothing covers. */
export function stripStyle(depth: number) {
	return {
		"--inset": `${foldInset(depth)}px`,
		"--behind": String(Math.min(1, Math.max(0, depth - 1))),
	};
}

/** One folded turn as a strip. A strip with another one under it reaches in behind it. */
export function FoldStrip(props: ComponentProps<"button">) {
	return <button type="button" className="fold-row" {...props} />;
}

export const TurnSummary = memo(function TurnSummary({ turn }: { turn: Turn }) {
	const { label, answer } = summarizeTurn(turn);
	return (
		<>
			<span className="fold-row__label">{label}</span>
			<span className="fold-row__answer">{answer}</span>
			<span className="fold-row__time">{formatElapsed(turnElapsed(turn))}</span>
		</>
	);
});

export function OlderTurns({ loading }: { loading: boolean }) {
	return <span className="fold-row__label">{loading ? "Loading…" : "Load older turns"}</span>;
}

/** A strip where the turn itself would be, for one the reader folded. */
export function FoldRow({
	depth = 1,
	gap,
	onClick,
	disabled,
	children,
}: {
	depth?: number;
	gap: number;
	onClick: () => void;
	disabled?: boolean;
	children: ReactNode;
}) {
	const { step } = usePhone() ? PHONE_TURNS : DESKTOP_TURNS;
	return (
		<div
			className="turn-row"
			style={{ height: step, marginTop: gap, "--fold-step": `${step}px` } as CSSProperties}
		>
			<FoldStrip style={stripStyle(depth) as CSSProperties} onClick={onClick} disabled={disabled}>
				{children}
			</FoldStrip>
		</div>
	);
}

export function ModelChangeRule({
	change,
	models,
}: {
	change: ModelChange;
	models: readonly ModelInfo[];
}) {
	const { from, to, thinkingLevel } = change;
	const sameModel = from?.provider === to.provider && from.id === to.id;
	return (
		<TurnRule title={new Date(change.timestamp).toLocaleString()}>
			{sameModel && thinkingLevel
				? `Effort set to ${thinkingLevel}`
				: `Switched to ${modelDisplayName(models, to.id, to.provider)}`}
			{change.actor === "auto" ? " automatically" : null}
		</TurnRule>
	);
}

/** A turn that starts with a message still on its way. */
export function PendingTurn({
	messages,
	experience,
	entering,
}: {
	messages: readonly OutgoingMessage[];
	experience: "chat" | "code";
	/** False for a message already on screen when this view opened. */
	entering: (message: OutgoingMessage) => boolean;
}) {
	const { part } = usePhone() ? PHONE_TURNS : DESKTOP_TURNS;
	return (
		<div>
			{messages.map((message, index) => (
				<TurnRow key={message.localId ?? message.text} gap={index === 0 ? 0 : part}>
					<PendingMessage
						message={message}
						experience={experience}
						state="sending"
						entering={entering(message)}
					/>
				</TurnRow>
			))}
			<TurnRow gap={part} sheet="only" chat={experience === "chat"}>
				<LiveRow verb={experience === "chat" ? "Thinking" : "Starting the agent"} />
			</TurnRow>
		</div>
	);
}
