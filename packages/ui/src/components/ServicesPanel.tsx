/*
 * The Services pane: every service and job of the selected session's project, its saved
 * commands, and the log of the row picked.
 *
 * Built from the shared pane rows and the GitHub pane's name and meta lines, so it reads as
 * one of the panes rather than a console of its own. A row owned by another session names
 * that session, and the name is the way there.
 */

import type { ServiceDefinition, ServiceInfo } from "@mica/protocol";
import { clsx } from "clsx";
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useBackClose } from "../lib/back-close.ts";
import { usePhone } from "../lib/phone.ts";
import {
	byRecency,
	endedAgo,
	formatDuration,
	isLive,
	primaryPort,
	statusLabel,
	statusTone,
	visibleServices,
} from "../lib/services.ts";
import { useServicesStore } from "../lib/services-store.ts";
import { projectLabel, sessionLabel } from "../lib/sessions.ts";
import { useStore } from "../store.ts";
import {
	CopyGlyph,
	DeleteGlyph,
	DismissGlyph,
	EditGlyph,
	ExternalGlyph,
	FolderGlyph,
	NewGlyph,
	RefreshGlyph,
	StartGlyph,
	StopGlyph,
	TerminalGlyph,
} from "./icons.tsx";
import { MachinePlace } from "./MachinePlace.tsx";
import { useNow } from "./services/useNow.ts";
import { Button } from "./ui/button.tsx";
import { PaneEmpty } from "./ui/PaneEmpty.tsx";
import { PaneHeader } from "./ui/PaneHeader.tsx";
import { PaneToolbar } from "./ui/PaneToolbar.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

const EMPTY_DEFINITIONS: ServiceDefinition[] = [];
const LOG_TAIL = 400;
const LOG_POLL_MS = 2_000;
const ERROR_LINE = /\b(error|exception|fatal|panic)\b/i;

const DOT_TONE = {
	live: "status-dot--ambient",
	settled: "status-dot--finished",
	failed: "status-dot--failed",
	idle: "status-dot--idle",
} as const;

export function ServicesPanel({
	sessionId,
	motion,
	onClose,
	onSelectSession,
	onOpenTerminal,
}: {
	sessionId: string;
	motion?: string;
	onClose: () => void;
	onSelectSession: (id: string) => void;
	onOpenTerminal: (terminalId: string) => void;
}) {
	const services = useServicesStore((state) => state.services);
	const projectId = useServicesStore((state) => state.projects[sessionId]);
	const selectedId = useServicesStore((state) => state.selectedId);
	const error = useServicesStore((state) => state.error);
	const sessions = useStore((state) => state.sessions);
	const status = useStore((state) => state.status);
	const definitions = useStore((state) => state.serviceDefinitions[sessionId] ?? EMPTY_DEFINITIONS);
	const definitionError = useStore((state) => state.serviceDefinitionErrors[sessionId]?.message);
	/* Keyed, so opening the form on another target starts it afresh rather than keeping edits. */
	const [draft, setDraft] = useState<{ key: number; draft: Draft } | null>(null);
	const openForm = (next: Draft) =>
		setDraft((current) => ({ key: (current?.key ?? 0) + 1, draft: next }));
	const now = useNow();

	/* Opening re-reads both lists, so a missed event cannot leave a stale row on show. */
	useEffect(() => {
		if (status !== "open") return;
		void useServicesStore.getState().load(sessionId);
		void useStore
			.getState()
			.loadServiceDefinitions()
			.catch(() => undefined);
	}, [sessionId, status]);

	const visible = useMemo(
		() => byRecency(visibleServices(services, sessionId, projectId)),
		[services, sessionId, projectId],
	);
	const titles = useMemo(
		() => new Map(sessions.map((session) => [session.id, sessionLabel(session)])),
		[sessions],
	);
	const session = sessions.find((candidate) => candidate.id === sessionId);
	const selected = visible.find((service) => service.id === selectedId);
	/* A phone has no room for the list and a log together, so the log replaces the list. */
	const phone = usePhone();
	const drilled = phone && selected !== undefined;
	const backToList = () => useServicesStore.getState().select(null);
	useBackClose(drilled, backToList);
	const groups = [
		{ label: "Services", rows: visible.filter((service) => service.kind === "service") },
		{ label: "Jobs", rows: visible.filter((service) => service.kind === "job") },
	];

	const owner = (id: string | undefined, prefix?: string) =>
		id && id !== sessionId && titles.has(id) ? (
			<span className="services-pane__owner">
				{prefix}
				<button
					type="button"
					className="text-btn github-item__session"
					onClick={(event) => {
						event.stopPropagation();
						onSelectSession(id);
					}}
				>
					{titles.get(id)}
				</button>
			</span>
		) : null;

	const row = (service: ServiceInfo) => {
		const tone = statusTone(service);
		const live = tone === "live";
		const stopper =
			service.status === "stopped" && service.stoppedBy
				? service.stoppedBy.by === "user"
					? "stopped by you"
					: service.stoppedBy.sessionId !== service.sessionId
						? owner(service.stoppedBy.sessionId, "stopped by ")
						: null
				: null;
		return (
			<li
				key={service.id}
				className="pane-row pane-row--item services-pane__row"
				aria-selected={service.id === selectedId}
				data-selected={service.id === selectedId || undefined}
				data-tone={tone}
				onClick={() => useServicesStore.getState().select(service.id)}
			>
				<span className="services-pane__mark">
					<span className={clsx("status-dot", DOT_TONE[tone])} aria-hidden="true" />
				</span>
				<div className="github-item__main">
					<button type="button" className="github-item__title services-pane__name">
						{service.name}
					</button>
					<ServiceMeta>
						{service.pc && service.pc.deviceId !== session?.target?.deviceId ? (
							<MachinePlace name={service.pc.deviceName} />
						) : null}
						{live && service.ports.length > 0 ? (
							<span className="mono">{service.ports.map((port) => `:${port}`).join(" ")}</span>
						) : null}
						{owner(service.sessionId)}
						{live && service.kind === "job" ? (
							<span>{formatDuration(now - service.startedAt)}</span>
						) : null}
						{!live && service.finishedAt !== undefined ? (
							<span>{endedAgo(service, now)}</span>
						) : null}
						{stopper}
					</ServiceMeta>
				</div>
				<span className="services-pane__state">{statusLabel(service)}</span>
			</li>
		);
	};

	const empty = visible.length === 0 && definitions.length === 0 && draft === null;

	return (
		<aside
			className="chat-shell__pane services-pane"
			data-pane-motion={motion}
			aria-label="Services pane"
		>
			<PaneHeader
				title="Services"
				context={
					session?.target?.deviceName ??
					(projectLabel(session?.repoRoot ?? session?.cwd) || undefined)
				}
				onClose={drilled ? backToList : onClose}
				{...(drilled ? { closeLabel: "Back to services" } : {})}
				actions={
					// A saved command runs on the server, where a session on a PC does not work.
					session?.target ? null : (
						<Tooltip content="Save a command" delay={200}>
							<button
								type="button"
								className="icon-btn"
								aria-label="Save a command"
								onClick={() => openForm(draftOf())}
							>
								<NewGlyph />
							</button>
						</Tooltip>
					)
				}
			/>
			{drilled ? null : empty ? (
				<PaneEmpty title="Nothing has run in this repository" />
			) : (
				<div className="services-pane__list">
					{groups.map((group) =>
						group.rows.length > 0 ? (
							<section key={group.label}>
								<h3 className="pane-group">{group.label}</h3>
								<ul className="services-pane__rows">{group.rows.map(row)}</ul>
							</section>
						) : null,
					)}
					{definitions.length > 0 || draft ? (
						<section>
							<h3 className="pane-group">Saved</h3>
							{draft ? (
								<DefinitionForm key={draft.key} draft={draft.draft} onDone={() => setDraft(null)} />
							) : null}
							<ul className="services-pane__rows">
								{definitions.map((definition) => (
									<SavedRow
										key={definition.id}
										definition={definition}
										onEdit={() => openForm(draftOf(definition))}
									/>
								))}
							</ul>
						</section>
					) : null}
					{error || definitionError ? (
						<button
							type="button"
							className="services-pane__error"
							onClick={() => useServicesStore.getState().dismissError()}
						>
							{error ?? definitionError}
						</button>
					) : null}
				</div>
			)}
			{selected ? (
				<ServiceLog
					key={selected.id}
					service={selected}
					sessionId={sessionId}
					onOpenTerminal={onOpenTerminal}
				/>
			) : null}
		</aside>
	);
}

/* Present only when it has something in it, so a bare row stays one line. */
function ServiceMeta({ children }: { children: ReactNode[] }) {
	if (!children.some(Boolean)) return null;
	return <div className="github-item__meta">{children}</div>;
}

type Draft = { id?: string; name: string; command: string; cwd: string };

function draftOf(definition?: ServiceDefinition): Draft {
	return definition
		? {
				id: definition.id,
				name: definition.name,
				command: definition.command,
				cwd: definition.cwd ?? "",
			}
		: { name: "", command: "", cwd: "" };
}

function validate(draft: Draft): string | null {
	if (!draft.name.trim()) return "Give this command a name.";
	if (!draft.command.trim()) return "Enter a command to run.";
	if (draft.cwd.trim().startsWith("/")) return "Working directory must be relative.";
	return null;
}

function DefinitionForm({ draft: initial, onDone }: { draft: Draft; onDone: () => void }) {
	const [draft, setDraft] = useState(initial);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const save = () => {
		const message = validate(draft);
		if (message) {
			setError(message);
			return;
		}
		setBusy(true);
		void useStore
			.getState()
			.saveServiceDefinition({
				...(draft.id ? { id: draft.id } : {}),
				name: draft.name.trim(),
				command: draft.command,
				...(draft.cwd.trim() ? { cwd: draft.cwd.trim() } : {}),
			})
			.then(onDone)
			.catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
			.finally(() => setBusy(false));
	};
	return (
		<form
			className="services-form"
			onSubmit={(event) => {
				event.preventDefault();
				save();
			}}
		>
			<label className="services-form__label">
				Name
				<span className="field">
					<input
						value={draft.name}
						onChange={(event) => setDraft({ ...draft, name: event.target.value })}
						placeholder="web"
					/>
				</span>
			</label>
			<label className="services-form__label">
				Command
				<span className="field field--area">
					<textarea
						className="mono"
						value={draft.command}
						onChange={(event) => setDraft({ ...draft, command: event.target.value })}
						placeholder="bun run dev"
						rows={3}
					/>
				</span>
			</label>
			<label className="services-form__label">
				Working directory
				<span className="field">
					<input
						className="mono"
						value={draft.cwd}
						onChange={(event) => setDraft({ ...draft, cwd: event.target.value })}
						placeholder="packages/app"
					/>
				</span>
			</label>
			{error ? <p className="services-pane__action-error">{error}</p> : null}
			<div className="services-form__actions">
				<Button type="submit" size="sm" variant="commit" disabled={busy}>
					Save
				</Button>
				<Button type="button" size="sm" variant="dismiss" disabled={busy} onClick={onDone}>
					Cancel
				</Button>
			</div>
		</form>
	);
}

function SavedRow({ definition, onEdit }: { definition: ServiceDefinition; onEdit: () => void }) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const run = (action: () => Promise<unknown>) => {
		setBusy(true);
		setError(null);
		void action()
			.catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
			.finally(() => setBusy(false));
	};
	return (
		<li className="pane-row pane-row--item services-pane__saved">
			<span className="services-pane__mark" />
			<div className="github-item__main">
				<span className="github-item__title">{definition.name}</span>
				<div className="github-item__meta">
					<span className="services-pane__command">{definition.command}</span>
					{definition.cwd ? (
						<span className="services-pane__command services-pane__cwd">
							<FolderGlyph size={12} />
							{definition.cwd}
						</span>
					) : null}
				</div>
				{error ? <p className="services-pane__action-error">{error}</p> : null}
			</div>
			<div className="services-pane__actions">
				<Tooltip content="Edit" delay={200}>
					<button
						type="button"
						className="icon-btn services-pane__quiet"
						aria-label={`Edit ${definition.name}`}
						disabled={busy}
						onClick={onEdit}
					>
						<EditGlyph />
					</button>
				</Tooltip>
				<Tooltip content="Delete" delay={200}>
					<button
						type="button"
						className="icon-btn services-pane__quiet"
						aria-label={`Delete ${definition.name}`}
						disabled={busy}
						onClick={() => run(() => useStore.getState().deleteServiceDefinition(definition.id))}
					>
						<DeleteGlyph />
					</button>
				</Tooltip>
				<Button
					size="sm"
					variant="outline"
					disabled={busy}
					onClick={() => run(() => useStore.getState().startService(definition.id))}
				>
					<StartGlyph />
					Start
				</Button>
			</div>
		</li>
	);
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

type LogState = { term: string; lines: string[] } | { term: string; error: string };

/* The search runs on the server over the whole log, which numbers each hit `N: line`. */
function searchHits(output: string): string[] {
	return output ? output.split("\n").map((line) => line.replace(/^\d+: /, "")) : [];
}

function ServiceLog({
	service,
	sessionId,
	onOpenTerminal,
}: {
	service: ServiceInfo;
	sessionId: string;
	onOpenTerminal: (terminalId: string) => void;
}) {
	const canForward = useServicesStore((state) => state.canForward);
	const busy = useServicesStore((state) => state.busy[service.id] === true);
	const forwarded = useServicesStore((state) => state.forwarding[service.id] !== undefined);
	const actionError = useServicesStore((state) => state.actionErrors[service.id]);
	const connected = useStore((state) => state.status === "open");
	const [query, setQuery] = useState("");
	const [log, setLog] = useState<LogState | null>(null);
	const bodyRef = useRef<HTMLDivElement>(null);
	const live = isLive(service);
	const port = primaryPort(service);
	const term = query.trim();
	/* Only the answer to the current query counts; a new query shows nothing until it has one. */
	const shown = log?.term === term ? log : null;

	useEffect(() => {
		if (!connected) return;
		let current = true;
		let issued = 0;
		let applied = 0;
		const fetchLog = () => {
			const request = ++issued;
			void useServicesStore
				.getState()
				.logs(sessionId, service.id, term ? { pattern: escapeRegExp(term) } : { tail: LOG_TAIL })
				.then(
					(output): LogState => ({
						term,
						lines: term ? searchHits(output) : output ? output.split("\n") : [],
					}),
					(cause: unknown): LogState => ({
						term,
						error: cause instanceof Error ? cause.message : String(cause),
					}),
				)
				.then((next) => {
					// A slow answer to an older refresh never replaces a newer one.
					if (!current || request < applied) return;
					applied = request;
					setLog(next);
				});
		};
		const timer = window.setTimeout(fetchLog, term ? 250 : 0);
		const poll = live && !term ? window.setInterval(fetchLog, LOG_POLL_MS) : undefined;
		return () => {
			current = false;
			window.clearTimeout(timer);
			window.clearInterval(poll);
		};
	}, [connected, sessionId, service.id, term, live]);

	/* The tail follows the newest line, as a terminal would. */
	useLayoutEffect(() => {
		const body = bodyRef.current;
		if (body && shown && !term) body.scrollTop = body.scrollHeight;
	}, [shown, term]);

	return (
		<section className="services-log" aria-label={`${service.name} log`}>
			<header className="services-log__head">
				<div className="github-item__main">
					<span className="github-item__title">{service.name}</span>
					<span className="services-pane__command">{service.command}</span>
				</div>
				<div className="chat-pane__strip-actions">
					{canForward && live && port !== undefined ? (
						<Button
							size="sm"
							variant="outline"
							disabled={busy}
							onClick={() => void useServicesStore.getState().open(service.id)}
						>
							<ExternalGlyph />
							Open
						</Button>
					) : null}
					{forwarded ? (
						<Tooltip content="Stop forwarding" delay={200}>
							<button
								type="button"
								className="icon-btn"
								aria-label="Stop forwarding"
								disabled={busy}
								onClick={() => void useServicesStore.getState().unforward(service.id)}
							>
								<DismissGlyph />
							</button>
						</Tooltip>
					) : null}
					{/* The server attaches a PTY only for the session that owns it. */}
					{live && service.terminalId && service.sessionId === sessionId ? (
						<Tooltip content="Open terminal" delay={200}>
							<button
								type="button"
								className="icon-btn"
								aria-label="Open terminal"
								onClick={() => onOpenTerminal(service.terminalId ?? "")}
							>
								<TerminalGlyph />
							</button>
						</Tooltip>
					) : null}
					{service.kind === "service" ? (
						<Tooltip content="Restart" delay={200}>
							<button
								type="button"
								className="icon-btn"
								aria-label="Restart"
								onClick={() => void useServicesStore.getState().restart(service.id, sessionId)}
							>
								<RefreshGlyph />
							</button>
						</Tooltip>
					) : null}
					{live ? (
						<Tooltip content="Stop" delay={200}>
							<button
								type="button"
								className="icon-btn"
								aria-label="Stop"
								onClick={() => void useServicesStore.getState().stop(service.id, sessionId)}
							>
								<StopGlyph />
							</button>
						</Tooltip>
					) : null}
				</div>
			</header>
			{actionError ? <p className="services-pane__action-error">{actionError}</p> : null}
			<PaneToolbar
				input={{
					value: query,
					onChange: (event) => setQuery(event.target.value),
					placeholder: "Search log",
					"aria-label": "Search log",
				}}
				action={
					service.logPath ? (
						<Tooltip content={service.logPath} delay={200}>
							<button
								type="button"
								className="icon-btn"
								aria-label="Copy log path"
								onClick={() => void navigator.clipboard.writeText(service.logPath ?? "")}
							>
								<CopyGlyph />
							</button>
						</Tooltip>
					) : undefined
				}
			/>
			<div className="pane-well services-log__body" ref={bodyRef}>
				{shown && "error" in shown ? (
					<p className="services-log__error">{shown.error}</p>
				) : shown && shown.lines.length === 0 ? (
					<p className="services-log__none">{term ? "No matching lines" : "No output"}</p>
				) : (
					shown?.lines.map((line, index) => (
						<div
							// biome-ignore lint/suspicious/noArrayIndexKey: Lines repeat, and a refresh replaces the whole list.
							key={index}
							className="services-log__line"
							data-tone={ERROR_LINE.test(line) ? "error" : undefined}
						>
							{term ? highlight(line, term) : line || " "}
						</div>
					))
				)}
			</div>
		</section>
	);
}

function highlight(line: string, term: string): ReactNode[] {
	const parts = line.split(term);
	return parts.flatMap((part, index) =>
		index === 0
			? [part]
			: [
					// biome-ignore lint/suspicious/noArrayIndexKey: A hit's position in the line is its identity.
					<mark key={index}>{term}</mark>,
					part,
				],
	);
}
