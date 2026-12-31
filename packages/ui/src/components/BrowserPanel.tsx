import type { BrowserInputEvent } from "@mica/protocol";
import type {
	ClipboardEvent as ReactClipboardEvent,
	KeyboardEvent as ReactKeyboardEvent,
	PointerEvent as ReactPointerEvent,
	WheelEvent as ReactWheelEvent,
} from "react";
import { useEffect, useRef, useState } from "react";
import { type SessionBrowser, useBrowserStore } from "../lib/browser-store.ts";
import { BackGlyph, CloseGlyph, ForwardGlyph, RefreshGlyph } from "./icons.tsx";
import { Button } from "./ui/button.tsx";
import { PaneEmpty } from "./ui/PaneEmpty.tsx";
import { PaneHeader } from "./ui/PaneHeader.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

const EMPTY_SESSION: SessionBrowser = {
	tabs: [],
	activeId: null,
	loading: false,
	error: null,
	frame: null,
	controlling: false,
};

type Props = {
	sessionId: string;
	motion?: "entering" | "leaving";
	onClose?: () => void;
};

type PagePoint = {
	x: number;
	y: number;
};

type MouseButton = Extract<BrowserInputEvent, { kind: "mouse" }>["button"];

function pagePoint(
	image: HTMLImageElement,
	clientX: number,
	clientY: number,
	viewport: { width: number; height: number },
): PagePoint {
	const rect = image.getBoundingClientRect();
	if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
	return {
		x: Math.min(viewport.width, Math.max(0, ((clientX - rect.left) / rect.width) * viewport.width)),
		y: Math.min(
			viewport.height,
			Math.max(0, ((clientY - rect.top) / rect.height) * viewport.height),
		),
	};
}

function mouseButton(button: number): MouseButton {
	switch (button) {
		case 1:
			return "middle";
		case 2:
			return "right";
		default:
			return "left";
	}
}

function modifiers(event: ReactKeyboardEvent<HTMLImageElement>): number {
	return (
		(event.altKey ? 1 : 0) |
		(event.ctrlKey ? 2 : 0) |
		(event.metaKey ? 4 : 0) |
		(event.shiftKey ? 8 : 0)
	);
}

function printableText(event: ReactKeyboardEvent<HTMLImageElement>): string | undefined {
	return event.key.length === 1 && !event.altKey && !event.ctrlKey && !event.metaKey
		? event.key
		: undefined;
}

export function BrowserPanel({ sessionId, motion, onClose }: Props) {
	const session = useBrowserStore((state) => state.bySession[sessionId] ?? EMPTY_SESSION);
	const requestedTabId = useBrowserStore((state) => state.requestedTabId);
	const openToken = useBrowserStore((state) => state.openToken);
	const requestedOpenToken = useRef(0);
	const imageRef = useRef<HTMLImageElement>(null);
	const activeTab = session.tabs.find((tab) => tab.id === session.activeId);
	const [address, setAddress] = useState("");
	const navigating = useRef(false);
	useEffect(() => {
		if (!navigating.current) setAddress(activeTab?.id ? activeTab.url : "");
	}, [activeTab?.id, activeTab?.url]);
	const canNavigate = session.controlling && !!activeTab?.attached && !activeTab.closed;
	const navigate = async (action: "goto" | "back" | "forward" | "reload") => {
		if (!canNavigate || !activeTab) return;
		navigating.current = true;
		await useBrowserStore
			.getState()
			.navigate(activeTab.id, action, action === "goto" ? address : undefined);
		navigating.current = false;
		const current = useBrowserStore.getState().bySession[sessionId];
		if (!current?.error)
			setAddress(current?.tabs.find((tab) => tab.id === activeTab.id)?.url ?? address);
	};

	useEffect(() => {
		let disposed = false;
		const open = async (): Promise<void> => {
			await useBrowserStore.getState().load(sessionId);
			if (disposed) return;
			const current = useBrowserStore.getState().bySession[sessionId] ?? EMPTY_SESSION;
			const target = current.activeId ?? current.tabs.find((tab) => !tab.closed)?.id;
			if (target && current.tabs.find((tab) => tab.id === target)?.closed !== true)
				await useBrowserStore.getState().attach(target);
		};
		void open().catch(() => undefined);

		return () => {
			disposed = true;
			const current = useBrowserStore.getState().bySession[sessionId];
			if (current?.activeId) void useBrowserStore.getState().detach(current.activeId);
		};
	}, [sessionId]);

	/*
	 * A tab the agent opens after this pane mounted is announced by nothing: frames
	 * only travel for a tab somebody is already watching, so the list is the only way
	 * to learn of one. Without this, a pane left open while the agent starts browsing
	 * keeps saying the agent has not opened a page, which reads as broken.
	 *
	 * The look costs one command and stops the moment there is a live tab, so a
	 * watched page pays nothing for it.
	 */
	const waitingForTab = activeTab === undefined || activeTab.closed;
	useEffect(() => {
		if (!waitingForTab) return;
		const timer = setInterval(() => {
			void (async () => {
				await useBrowserStore.getState().load(sessionId);
				const current = useBrowserStore.getState().bySession[sessionId] ?? EMPTY_SESSION;
				const target = current.tabs.find((tab) => !tab.closed)?.id;
				if (target) await useBrowserStore.getState().attach(target);
			})().catch(() => undefined);
		}, 2_500);
		return () => clearInterval(timer);
	}, [sessionId, waitingForTab]);
	/*
	 * The deep link is read as two primitives rather than the tab object. The tab comes
	 * from a `find`, so its identity changes on every list update, and depending on it
	 * would re-run this effect for reasons that have nothing to do with the request.
	 */
	const requestedTab = requestedTabId
		? session.tabs.find((tab) => tab.id === requestedTabId)
		: undefined;
	const requestedOpenId = requestedTab?.id;
	const requestedOpenClosed = requestedTab?.closed ?? false;

	useEffect(() => {
		if (openToken === 0 || requestedOpenToken.current === openToken || !requestedOpenId) {
			return;
		}
		/*
		 * Consumed once per token. Without this a later manual tab switch would snap
		 * back to whichever tab the transcript row asked for.
		 */
		requestedOpenToken.current = openToken;
		if (requestedOpenClosed || requestedOpenId === session.activeId) return;
		void useBrowserStore
			.getState()
			.attach(requestedOpenId)
			.catch(() => undefined);
	}, [openToken, requestedOpenClosed, requestedOpenId, session.activeId]);

	useEffect(() => {
		if (session.controlling) imageRef.current?.focus();
	}, [session.controlling]);

	const sendPointer = (
		event: ReactPointerEvent<HTMLImageElement>,
		type: Extract<BrowserInputEvent, { kind: "mouse" }>["type"],
	): void => {
		if (!session.controlling || !activeTab || activeTab.closed || !activeTab.attached) return;
		event.preventDefault();
		event.stopPropagation();
		const point = pagePoint(
			imageRef.current ?? event.currentTarget,
			event.clientX,
			event.clientY,
			activeTab.viewport,
		);
		void useBrowserStore.getState().sendInput(activeTab.id, {
			kind: "mouse",
			type,
			x: point.x,
			y: point.y,
			...(type === "move" ? {} : { button: mouseButton(event.button), clickCount: 1 }),
		});
	};

	const sendWheel = (event: ReactWheelEvent<HTMLImageElement>): void => {
		if (!session.controlling || !activeTab || activeTab.closed || !activeTab.attached) return;
		event.preventDefault();
		event.stopPropagation();
		const point = pagePoint(
			imageRef.current ?? event.currentTarget,
			event.clientX,
			event.clientY,
			activeTab.viewport,
		);
		void useBrowserStore.getState().sendInput(activeTab.id, {
			kind: "mouse",
			type: "wheel",
			x: point.x,
			y: point.y,
			deltaX: event.deltaX,
			deltaY: event.deltaY,
		});
	};

	const sendKey = (event: ReactKeyboardEvent<HTMLImageElement>, type: "down" | "up"): void => {
		if (!session.controlling || !activeTab || activeTab.closed || !activeTab.attached) return;
		event.preventDefault();
		event.stopPropagation();
		const text = printableText(event);
		void useBrowserStore.getState().sendInput(activeTab.id, {
			kind: "key",
			type,
			key: event.key,
			...(event.code ? { code: event.code } : {}),
			...(text ? { text } : {}),
			modifiers: modifiers(event),
		});
	};

	const sendPaste = (event: ReactClipboardEvent<HTMLImageElement>): void => {
		if (!session.controlling || !activeTab || activeTab.closed || !activeTab.attached) return;
		event.preventDefault();
		event.stopPropagation();
		const text = event.clipboardData.getData("text");
		if (text) void useBrowserStore.getState().sendInput(activeTab.id, { kind: "text", text });
	};

	const toggleControl = (): void => {
		if (!activeTab || activeTab.closed || !activeTab.attached) return;
		useBrowserStore.getState().setControlling(activeTab.id, !session.controlling);
	};
	const frameSrc = session.frame ? `data:image/jpeg;base64,${session.frame.data}` : undefined;

	return (
		<aside
			className="chat-shell__pane browser-panel"
			data-pane-motion={motion}
			aria-label="Browser pane"
		>
			<PaneHeader
				title="Browser"
				onClose={onClose}
				actions={
					<>
						{activeTab && !activeTab.closed ? (
							<Button
								size="sm"
								variant={session.controlling ? "outline" : "dismiss"}
								aria-pressed={session.controlling}
								onClick={toggleControl}
								disabled={!activeTab.attached}
							>
								{session.controlling ? "Release control" : "Take control"}
							</Button>
						) : null}
						{activeTab && !activeTab.closed ? (
							<Tooltip content="Close page" delay={200}>
								<button
									type="button"
									className="icon-btn"
									aria-label="Close page"
									onClick={() => void useBrowserStore.getState().close(activeTab.id)}
								>
									<CloseGlyph />
								</button>
							</Tooltip>
						) : null}
					</>
				}
			/>
			{activeTab ? (
				<div className="browser-panel__navigation">
					<Tooltip content="Back" delay={200}>
						<button
							type="button"
							className="icon-btn"
							aria-label="Back"
							disabled={!canNavigate}
							onClick={() => void navigate("back")}
						>
							<BackGlyph />
						</button>
					</Tooltip>
					<Tooltip content="Forward" delay={200}>
						<button
							type="button"
							className="icon-btn"
							aria-label="Forward"
							disabled={!canNavigate}
							onClick={() => void navigate("forward")}
						>
							<ForwardGlyph />
						</button>
					</Tooltip>
					<Tooltip content="Reload" delay={200}>
						<button
							type="button"
							className="icon-btn"
							aria-label="Reload"
							disabled={!canNavigate}
							onClick={() => void navigate("reload")}
						>
							<RefreshGlyph />
						</button>
					</Tooltip>
					<div className="field browser-panel__address">
						<input
							value={address}
							placeholder="Enter URL"
							disabled={!canNavigate}
							onChange={(event) => setAddress(event.target.value)}
							onKeyDown={(event) => {
								if (event.key === "Enter") {
									event.preventDefault();
									void navigate("goto");
								}
							}}
						/>
					</div>
				</div>
			) : null}
			{session.error ? (
				<p className="browser-panel__error" role="status" aria-live="polite">
					{session.error}
				</p>
			) : null}
			<div className={activeTab ? "pane-well browser-panel__body" : "browser-panel__body"}>
				{activeTab && frameSrc ? (
					<div className="browser-panel__stage" data-swipe-ignore="">
						<img
							ref={imageRef}
							className={
								activeTab.closed
									? "browser-panel__frame browser-panel__frame--closed"
									: "browser-panel__frame"
							}
							src={frameSrc}
							alt={activeTab.title ? `Preview of ${activeTab.title}` : "Browser page preview"}
							width={session.frame?.width}
							height={session.frame?.height}
							tabIndex={session.controlling ? 0 : -1}
							draggable={false}
							onPointerMove={(event) => sendPointer(event, "move")}
							onPointerDown={(event) => sendPointer(event, "down")}
							onPointerUp={(event) => sendPointer(event, "up")}
							onWheel={sendWheel}
							onKeyDown={(event) => sendKey(event, "down")}
							onKeyUp={(event) => sendKey(event, "up")}
							onPaste={sendPaste}
						/>
						{activeTab.closed ? (
							<p className="browser-panel__closed">This page has closed.</p>
						) : null}
					</div>
				) : activeTab ? (
					<div className="browser-panel__empty">
						<p>
							{activeTab.closed
								? "This page has closed."
								: session.loading
									? "Connecting to the page…"
									: "Waiting for the first frame…"}
						</p>
					</div>
				) : (
					<PaneEmpty title="No page open" />
				)}
			</div>
		</aside>
	);
}
