import type { FormEvent } from "react";
import { useEffect, useState } from "react";
import type { ConnectionStatus } from "../lib/client.ts";
import { EMPTY_SESSION_MEMORY, useMemoryStore } from "../lib/memory-store.ts";
import { Button } from "./ui/button.tsx";
import { PaneEmpty } from "./ui/PaneEmpty.tsx";
import { PaneHeader } from "./ui/PaneHeader.tsx";
import { PaneToolbar } from "./ui/PaneToolbar.tsx";

type Props = {
	personal?: boolean;
	sessionId: string;
	connectionStatus: ConnectionStatus;
	motion?: "entering" | "leaving";
	onClose?: () => void;
};

export function MemoryPanel({ sessionId, connectionStatus, motion, onClose, personal }: Props) {
	return (
		<aside className="chat-shell__pane memory-panel" data-pane-motion={motion}>
			<PaneHeader title={personal ? "Personal memory" : "Memory"} onClose={onClose} />
			<MemoryList sessionId={sessionId} connectionStatus={connectionStatus} />
		</aside>
	);
}

/** The memories the session can read: its project's when it has one, everyone's otherwise. */
export function MemoryList({
	sessionId,
	connectionStatus,
}: Pick<Props, "sessionId" | "connectionStatus">) {
	const memory = useMemoryStore((state) => state.bySession[sessionId] ?? EMPTY_SESSION_MEMORY);
	const canLoad = connectionStatus === "open";

	useEffect(() => {
		if (canLoad) void useMemoryStore.getState().search(sessionId);
	}, [canLoad, sessionId]);

	const search = (event: FormEvent<HTMLFormElement>): void => {
		event.preventDefault();
		if (canLoad && !memory.loading) void useMemoryStore.getState().search(sessionId);
	};

	const hits = memory.result?.hits ?? [];
	const [openId, setOpenId] = useState<string>();

	return (
		<div className="memory-panel__body">
			<PaneToolbar
				onSubmit={search}
				input={{
					type: "search",
					value: memory.query,
					onChange: (event) => {
						const query = event.currentTarget.value;
						useMemoryStore.getState().setQuery(sessionId, query);
						if (query.trim() === "" && canLoad) void useMemoryStore.getState().list(sessionId);
					},
					placeholder: "Search by words or memory ID",
				}}
				action={
					memory.query.trim() ? (
						<Button type="submit" size="sm" disabled={memory.loading || !canLoad}>
							Search
						</Button>
					) : undefined
				}
			/>

			{memory.error ? (
				<p className="memory-panel__notice memory-panel__notice--error">{memory.error}</p>
			) : null}

			<div className="memory-panel__results">
				{hits.length ? (
					<>
						{hits.map((hit) => (
							<article
								className="memory-panel__row"
								key={hit.id}
								data-open={openId === hit.id || undefined}
								onClick={() => {
									// The end of a drag over the text to copy it is a click too.
									if (getSelection()?.isCollapsed === false) return;
									setOpenId(openId === hit.id ? undefined : hit.id);
								}}
							>
								<p className="memory-panel__content">{hit.content}</p>
								{openId === hit.id ? <code className="memory-panel__id">{hit.id}</code> : null}
							</article>
						))}
						{memory.result?.diagnostics?.truncated ? (
							<p className="memory-panel__notice">
								Older memories are not listed. Search finds them.
							</p>
						) : null}
					</>
				) : (
					<PaneEmpty
						title={
							memory.loading || (!memory.result && canLoad && !memory.error)
								? "Loading memories"
								: memory.error
									? "Memories unavailable"
									: memory.result
										? "No memories found"
										: "Not connected"
						}
					/>
				)}
			</div>
			{memory.query.trim() ? (
				<footer className="memory-panel__footer">
					<Button
						size="sm"
						variant="dismiss"
						disabled={memory.loading || !canLoad}
						onClick={() => {
							const store = useMemoryStore.getState();
							store.setQuery(sessionId, "");
							void store.list(sessionId);
						}}
					>
						Show all
					</Button>
				</footer>
			) : null}
		</div>
	);
}
