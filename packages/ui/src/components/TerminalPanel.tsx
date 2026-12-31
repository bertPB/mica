import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useEffect, useRef, useState } from "react";
import { watchSystemMode } from "../lib/appearance.ts";
import { useGuiSettings } from "../lib/gui-settings.ts";
import { settledTerminalGeometry, type TerminalGeometry } from "../lib/terminal-layout.ts";
import { type SessionTerminals, useTerminalStore } from "../lib/terminal-store.ts";
import { useStore } from "../store.ts";
import { CloseGlyph, NewGlyph } from "./icons.tsx";
import { PaneHeader } from "./ui/PaneHeader.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

const MAX_TERMINALS_PER_SESSION = 4;
const EMPTY_SESSION: SessionTerminals = {
	terminals: [],
	activeId: null,
	loading: false,
	error: null,
	generation: 0,
	backlog: "",
	droppedBytes: 0,
};

type Props = {
	sessionId: string;
	targetId?: string | null;
	motion?: "entering" | "leaving";
	onClose?: () => void;
};

function cssValue(name: string): string {
	return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

export function TerminalPanel({ sessionId, targetId, motion, onClose }: Props) {
	const session = useTerminalStore((state) => state.bySession[sessionId] ?? EMPTY_SESSION);
	const sessionCwd = useStore(
		(state) => state.sessions.find((session) => session.id === sessionId)?.cwd,
	);
	const mode = useGuiSettings((state) => state.mode);
	const accentColor = useGuiSettings((state) => state.accentColor);
	const containerRef = useRef<HTMLDivElement>(null);
	const terminalRef = useRef<Terminal | null>(null);
	const activeIdRef = useRef<string | null>(null);
	const motionRef = useRef(motion);
	const geometryRef = useRef<(() => TerminalGeometry | null) | null>(null);
	const initializeRef = useRef<(() => void) | null>(null);
	const initializationRef = useRef<"idle" | "running" | "loaded" | "done">("idle");
	const resizeTimerRef = useRef<number | undefined>(undefined);
	const [terminalReady, setTerminalReady] = useState(false);
	const [geometryReady, setGeometryReady] = useState(false);
	const [title, setTitle] = useState("");
	activeIdRef.current = session.activeId;
	motionRef.current = motion;

	useEffect(() => {
		const container = containerRef.current;
		if (!container) return;
		let disposed = false;
		initializationRef.current = "idle";
		setGeometryReady(false);
		const terminal = new Terminal({
			cursorBlink: true,
			/*
			 * A resolved font stack, not `var(--font-machine)`.
			 *
			 * xterm measures one character cell with whatever it is given here and lays
			 * every row out on that measurement. A CSS variable is not a font the
			 * measuring canvas can resolve, so it sized cells from a fallback while the
			 * stylesheet painted the real face: rows overlapped and lines wrapped early.
			 */
			fontFamily: cssValue("--font-machine"),
			fontSize: 13,
			lineHeight: 1.2,
			scrollback: 5_000,
			// Programs pair any two ANSI colours, and no palette reads well in every pairing.
			minimumContrastRatio: 4.5,
		});
		const fit = new FitAddon();
		terminal.loadAddon(fit);
		terminal.open(container);
		terminalRef.current = terminal;

		const applyFit = (): TerminalGeometry | null => {
			if (
				disposed ||
				motionRef.current !== undefined ||
				(initializationRef.current !== "loaded" && initializationRef.current !== "done")
			)
				return null;
			const rect = container.getBoundingClientRect();
			if (rect.width <= 0 || rect.height <= 0) return null;
			try {
				fit.fit();
			} catch {
				return null;
			}
			return settledTerminalGeometry(
				terminal,
				{ width: rect.width, height: rect.height },
				motionRef.current,
			);
		};

		geometryRef.current = applyFit;

		const initialize = (): void => {
			if (
				disposed ||
				motionRef.current !== undefined ||
				initializationRef.current === "running" ||
				initializationRef.current === "done"
			)
				return;
			const needsLoad = initializationRef.current === "idle";
			initializationRef.current = "running";
			void (async () => {
				try {
					if (targetId !== undefined && targetId !== null) {
						const current = useTerminalStore.getState().bySession[sessionId] ?? EMPTY_SESSION;
						if (current.activeId && current.activeId !== targetId) {
							await useTerminalStore.getState().detach(current.activeId);
							useTerminalStore.getState().clearActive(sessionId);
						}
					}
					if (needsLoad) {
						if (typeof document !== "undefined" && document.fonts?.ready)
							await document.fonts.ready;
						if (disposed) return;
						if (motionRef.current !== undefined) {
							initializationRef.current = "idle";
							return;
						}
						await useTerminalStore.getState().load(sessionId);
						if (disposed) return;
						if (motionRef.current !== undefined) {
							initializationRef.current = "idle";
							return;
						}
					}
					initializationRef.current = "loaded";
					const initial = applyFit();
					if (!initial) {
						initializationRef.current = "loaded";
						return;
					}
					initializationRef.current = "running";
					const current = useTerminalStore.getState().bySession[sessionId] ?? EMPTY_SESSION;
					const explicitTarget = targetId !== undefined && targetId !== null;
					const target = explicitTarget
						? targetId
						: (current.activeId ??
							current.terminals.find((terminal) => !terminal.serviceOwned)?.id);
					if (explicitTarget && current.activeId && current.activeId !== target) {
						await useTerminalStore.getState().detach(current.activeId);
						useTerminalStore.getState().clearActive(sessionId);
					}
					if (target)
						await useTerminalStore.getState().select(sessionId, target, initial.cols, initial.rows);
					else await useTerminalStore.getState().open(sessionId, initial.cols, initial.rows);
					if (disposed) return;
					if (motionRef.current !== undefined) {
						initializationRef.current = "loaded";
						return;
					}
					if (!useTerminalStore.getState().bySession[sessionId]?.activeId) {
						initializationRef.current = "loaded";
						return;
					}
					initializationRef.current = "done";
					setGeometryReady(true);
				} catch {
					if (!disposed) initializationRef.current = "idle";
				}
			})();
		};
		initializeRef.current = initialize;

		const dataSubscription = terminal.onData((data) => {
			const terminalId = activeIdRef.current;
			if (terminalId)
				void useTerminalStore
					.getState()
					.input(terminalId, data)
					.catch(() => undefined);
		});
		const titleSubscription = terminal.onTitleChange((nextTitle) => setTitle(nextTitle));
		const resizeObserver = new ResizeObserver(() => {
			initialize();
			if (resizeTimerRef.current !== undefined) window.clearTimeout(resizeTimerRef.current);
			resizeTimerRef.current = window.setTimeout(() => {
				resizeTimerRef.current = undefined;
				const next = applyFit();
				const terminalId = useTerminalStore.getState().bySession[sessionId]?.activeId;
				if (next && terminalId)
					void useTerminalStore
						.getState()
						.resize(terminalId, next.cols, next.rows)
						.catch(() => undefined);
			}, 100);
		});
		setTerminalReady(true);
		resizeObserver.observe(container);

		return () => {
			disposed = true;
			initializationRef.current = "idle";
			geometryRef.current = null;
			initializeRef.current = null;
			if (resizeTimerRef.current !== undefined) window.clearTimeout(resizeTimerRef.current);
			resizeTimerRef.current = undefined;
			resizeObserver.disconnect();
			dataSubscription.dispose();
			titleSubscription.dispose();
			const terminalId = useTerminalStore.getState().bySession[sessionId]?.activeId;
			if (terminalId) {
				useTerminalStore.getState().setOutputSink(terminalId, null);
				void useTerminalStore.getState().detach(terminalId);
			}
			terminal.dispose();
			terminalRef.current = null;
			setTerminalReady(false);
			setGeometryReady(false);
		};
	}, [sessionId, targetId]);

	useEffect(() => {
		if (!terminalReady || motion !== undefined) return;
		initializeRef.current?.();
	}, [motion, terminalReady]);

	useEffect(() => {
		if (!terminalReady || motion !== undefined || !session.activeId) return;
		const next = geometryRef.current?.();
		if (!next) return;
		void useTerminalStore
			.getState()
			.resize(session.activeId, next.cols, next.rows)
			.catch(() => undefined);
	}, [motion, session.activeId, terminalReady]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: mode and accent change the tokens `cssValue` reads.
	useEffect(() => {
		const terminal = terminalRef.current;
		if (!terminal || !terminalReady) return;
		const paint = () => {
			const red = cssValue("--failure-readable");
			const green = cssValue("--success-readable");
			const yellow = cssValue("--rust-readable");
			const blue = cssValue("--md-syntax-function");
			const magenta = cssValue("--md-syntax-keyword");
			const cyan = cssValue("--md-syntax-property");
			const ink = cssValue("--ink");
			const ground = cssValue("--ground");
			const dark = document.documentElement.classList.contains("dark");
			const white = dark ? ink : ground;
			terminal.options.theme = {
				background: cssValue("--well"),
				foreground: ink,
				cursor: cssValue("--live"),
				black: dark ? ground : ink,
				red,
				green,
				yellow,
				blue,
				magenta,
				cyan,
				white,
				brightBlack: cssValue("--text-quiet"),
				brightRed: red,
				brightGreen: green,
				brightYellow: yellow,
				brightBlue: blue,
				brightMagenta: magenta,
				brightCyan: cyan,
				brightWhite: white,
			};
		};
		paint();
		// A frame later, because the app's own listener is what switches the tokens over.
		return watchSystemMode(() => requestAnimationFrame(paint));
	}, [accentColor, mode, terminalReady]);

	const replayKey = `${session.generation}:${session.backlog}`;
	useEffect(() => {
		const terminal = terminalRef.current;
		if (!terminal || !terminalReady || !replayKey) return;
		terminal.reset();
		if (session.backlog) terminal.write(session.backlog);
	}, [replayKey, session.backlog, terminalReady]);

	useEffect(() => {
		const terminal = terminalRef.current;
		const activeId = session.activeId;
		if (!terminal || !terminalReady || !activeId) return;
		useTerminalStore.getState().setOutputSink(activeId, (data) => terminal.write(data));
		return () => useTerminalStore.getState().setOutputSink(activeId, null);
	}, [session.activeId, terminalReady]);

	const activeTerminal = session.terminals.find((terminal) => terminal.id === session.activeId);
	const userTerminals = session.terminals.filter((terminal) => !terminal.serviceOwned);
	const controlsDisabled = !geometryReady || session.loading || motion !== undefined;
	const currentGeometry = (): TerminalGeometry | null => geometryRef.current?.() ?? null;
	const openTerminal = (): void => {
		if (controlsDisabled) return;
		const next = currentGeometry();
		if (!next) return;
		void useTerminalStore
			.getState()
			.open(sessionId, next.cols, next.rows)
			.catch(() => undefined);
	};
	const selectTerminal = (terminalId: string): void => {
		if (controlsDisabled) return;
		const next = currentGeometry();
		if (!next) return;
		void useTerminalStore
			.getState()
			.select(sessionId, terminalId, next.cols, next.rows)
			.catch(() => undefined);
	};

	return (
		<aside
			className="chat-shell__pane terminal-panel"
			data-pane-motion={motion}
			aria-label="Terminal pane"
		>
			<PaneHeader
				title="Terminal"
				context={
					activeTerminal?.cwd && sessionCwd && activeTerminal.cwd !== sessionCwd ? (
						<code title={title}>Started in {activeTerminal.cwd}</code>
					) : undefined
				}
				onClose={onClose}
			/>
			{session.droppedBytes > 0 ? (
				<p className="terminal-panel__error">Dropped {session.droppedBytes} bytes.</p>
			) : null}
			<div className="terminal-panel__tabs" role="tablist">
				{userTerminals.map((terminal) => (
					<div
						className="terminal-panel__tab"
						data-selected={terminal.id === session.activeId || undefined}
						key={terminal.id}
					>
						<button
							type="button"
							className="terminal-panel__tab-button"
							disabled={controlsDisabled}
							onClick={() => selectTerminal(terminal.id)}
						>
							Terminal {terminal.index}
							{terminal.exited ? (
								<span
									className="terminal-panel__tab-exit"
									data-failed={terminal.exitCode ? true : undefined}
								>
									{terminal.exitCode ? `Exit ${terminal.exitCode}` : "Exited"}
								</span>
							) : null}
						</button>
						{terminal.id === session.activeId ? (
							<button
								type="button"
								className="terminal-panel__tab-close"
								disabled={controlsDisabled}
								onClick={() => void useTerminalStore.getState().close(sessionId, terminal.id)}
								aria-label={`Close terminal ${terminal.index}`}
							>
								<CloseGlyph />
							</button>
						) : null}
					</div>
				))}
				<Tooltip
					content={
						userTerminals.length >= MAX_TERMINALS_PER_SESSION
							? `${MAX_TERMINALS_PER_SESSION} terminals at most`
							: "New terminal"
					}
					delay={200}
				>
					<button
						type="button"
						className="icon-btn terminal-panel__new"
						aria-label="New terminal"
						onClick={openTerminal}
						disabled={userTerminals.length >= MAX_TERMINALS_PER_SESSION || controlsDisabled}
					>
						<NewGlyph />
					</button>
				</Tooltip>
			</div>
			{session.error ? <p className="terminal-panel__error">{session.error}</p> : null}
			<div
				ref={containerRef}
				className="pane-well terminal-panel__body"
				onClick={() => terminalRef.current?.focus()}
				onKeyDown={(event) => event.stopPropagation()}
			/>
		</aside>
	);
}
