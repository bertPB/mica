import { useLayoutEffect, useRef, useState } from "react";

export function SessionTitleInput({
	title,
	onRename,
	onClose,
}: {
	title: string;
	onRename: (title: string) => Promise<void>;
	onClose: () => void;
}) {
	const [draft, setDraft] = useState(title);
	const [error, setError] = useState<string | null>(null);
	const inputRef = useRef<HTMLInputElement>(null);
	const settled = useRef(false);
	useLayoutEffect(() => {
		inputRef.current?.focus();
	}, []);
	const commit = async () => {
		if (settled.current) return;
		settled.current = true;
		if (!draft.trim()) {
			onClose();
			return;
		}
		try {
			await onRename(draft.trim());
			onClose();
		} catch (cause) {
			settled.current = false;
			setError(cause instanceof Error ? cause.message : String(cause));
		}
	};
	return (
		<>
			<input
				ref={inputRef}
				className="chat-shell__header-title-input"
				aria-label="Rename session"
				value={draft}
				onChange={(event) => setDraft(event.target.value)}
				onBlur={() => void commit()}
				onKeyDown={(event) => {
					if (event.key === "Enter") {
						event.preventDefault();
						void commit();
					}
					if (event.key === "Escape") {
						event.preventDefault();
						settled.current = true;
						onClose();
					}
				}}
			/>
			{error ? <p className="chat-shell__header-title-error">{error}</p> : null}
		</>
	);
}
