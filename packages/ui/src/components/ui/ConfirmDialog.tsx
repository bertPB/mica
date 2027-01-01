import { type ReactNode, useCallback, useEffect, useState } from "react";
import { Button } from "./button.tsx";
import { Modal } from "./Modal.tsx";

type Question = {
	title: string;
	/** What it happens to, in the words the rest of the app uses for it. */
	label?: string | undefined;
	/** What else goes, or stays, when it does. */
	detail?: string | undefined;
	/** The verb on the button. */
	action: string;
	busyAction?: string;
};

type Props = Question & {
	children?: ReactNode;
	onConfirm: () => void | Promise<void>;
	onClose: () => void;
};

/**
 * Asks once before something that cannot be taken back. It stays open while the action runs
 * and when it fails, with the reason showing.
 */
export function ConfirmDialog({
	title,
	label,
	detail,
	action,
	busyAction = action,
	children,
	onConfirm,
	onClose,
}: Props) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// Read while rendering: the button below takes the focus before any effect runs.
	const [asker] = useState(() =>
		typeof document === "undefined" ? null : (document.activeElement as HTMLElement | null),
	);
	useEffect(
		() => () => {
			// Only a focus that went nowhere is handed back, not one the answer moved.
			if (document.activeElement === document.body) asker?.focus({ preventScroll: true });
		},
		[asker],
	);

	const confirm = async (): Promise<void> => {
		if (busy) return;
		setBusy(true);
		setError(null);
		try {
			await onConfirm();
			onClose();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
			setBusy(false);
		}
	};

	return (
		<Modal
			width="confirm"
			onClose={onClose}
			dismissible={!busy}
			role="dialog"
			aria-modal="true"
			aria-label={title}
		>
			<header className="dialog__head">
				<h2 className="dialog__title">{title}</h2>
			</header>
			{label || detail || children || error ? (
				<div className="dialog__body">
					{label ? <p className="dialog__label">{label}</p> : null}
					{detail ? <p>{detail}</p> : null}
					{children}
					{error ? <p className="dialog__error">{error}</p> : null}
				</div>
			) : null}
			<footer className="dialog__foot">
				<Button variant="dismiss" onClick={onClose} disabled={busy}>
					Cancel
				</Button>
				<Button variant="destroy" onClick={() => void confirm()} disabled={busy} autoFocus>
					{busy ? busyAction : action}
				</Button>
			</footer>
		</Modal>
	);
}

/** The app's own `window.confirm`: ask, await the answer, and render the element beside it. */
export function useConfirm(): [ask: (question: Question) => Promise<boolean>, dialog: ReactNode] {
	const [asked, setAsked] = useState<{
		question: Question;
		answer: (yes: boolean) => void;
	} | null>(null);
	const ask = useCallback(
		(question: Question) =>
			new Promise<boolean>((answer) => {
				setAsked({ question, answer });
			}),
		[],
	);
	const dialog = asked ? (
		<ConfirmDialog
			{...asked.question}
			onConfirm={() => asked.answer(true)}
			onClose={() => {
				// Only the first answer counts, so closing after a yes says nothing new.
				asked.answer(false);
				setAsked(null);
			}}
		/>
	) : null;
	return [ask, dialog];
}
