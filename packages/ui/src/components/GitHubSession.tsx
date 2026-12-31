import {
	type GitHubDetails,
	type GitHubRef,
	type GitHubSummary,
	type GitHubWatch,
	gitHubRefUrl,
	parseGitHubRef,
} from "@mica/protocol";
import clsx from "clsx";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { MicaClient } from "../lib/client.ts";
import { createGitHubSummaryCache } from "../lib/github-cache.ts";
import {
	ciFails,
	githubDropTarget,
	githubError,
	githubGroup,
	runGitHubAction,
	startGitHubDrag,
	updateGitHubLink,
	useGitHubDetails,
} from "../lib/github-interactions";
import { usePhone } from "../lib/phone";
import { sessionLabel } from "../lib/sessions.ts";
import { useStore } from "../store.ts";
import {
	CheckGlyph,
	DismissGlyph,
	ExternalGlyph,
	GitHubClockGlyph,
	GitHubCommentGlyph,
	GitHubWrenchGlyph,
	NewGlyph,
	RefreshGlyph,
} from "./icons.tsx";
import { Button } from "./ui/button.tsx";
import { PaneEmpty } from "./ui/PaneEmpty.tsx";
import { PaneHeader } from "./ui/PaneHeader.tsx";
import { Sheet, SheetRow } from "./ui/Sheet.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

const caches = new WeakMap<
	MicaClient,
	{ revision: number; get: ReturnType<typeof createGitHubSummaryCache> }
>();
const EMPTY_LINKS: GitHubRef[] = [];
const EMPTY_WATCHES: GitHubWatch[] = [];
export const gitHubLabel = (ref: GitHubRef) => `${ref.owner}/${ref.repo}#${ref.number}`;
const sameRef = (a: GitHubRef, b: GitHubRef) => gitHubRefUrl(a) === gitHubRefUrl(b);

type Tone = GitHubSummary["state"] | "done" | "unknown";
const toneOf = (ref: GitHubRef, summary?: GitHubSummary): Tone =>
	!summary
		? "unknown"
		: ref.kind === "issues" && summary.state === "closed"
			? "done"
			: summary.state;
const STATE_WORD: Record<Tone, string> = {
	open: "Open",
	draft: "Draft",
	merged: "Merged",
	closed: "Closed",
	done: "Closed",
	unknown: "",
};

function useGitHubSummary(
	ref: GitHubRef | undefined,
	provided?: GitHubSummary,
): GitHubSummary | undefined {
	const client = useStore((state) => state.client);
	const revision = useStore((state) => state.connectionRevision);
	const status = useStore((state) => state.status);
	const key = ref ? gitHubRefUrl(ref) : undefined;
	const [loaded, setLoaded] = useState<{
		client: MicaClient;
		revision: number;
		key: string;
		summary?: GitHubSummary;
	}>();
	useEffect(() => {
		const target = key ? parseGitHubRef(key) : undefined;
		if (!client || !key || !target || provided || status !== "open") return;
		let cache = caches.get(client);
		if (cache?.revision !== revision) {
			cache = {
				revision,
				get: createGitHubSummaryCache(
					async (refs) =>
						(
							await client.send<{ summaries: GitHubSummary[] }>({
								command: "githubSummaries",
								refs,
							})
						).summaries,
				),
			};
			caches.set(client, cache);
		}
		let current = true;
		void cache.get(target).then((summary) => {
			if (current) setLoaded({ client, revision, key, summary });
		});
		return () => {
			current = false;
		};
	}, [client, revision, status, key, provided]);
	return (
		provided ??
		(loaded?.client === client && loaded.revision === revision && loaded.key === key
			? loaded.summary
			: undefined)
	);
}

function GitHubGlyph({ kind, state }: { kind: GitHubRef["kind"]; state?: GitHubSummary["state"] }) {
	const branch = (
		<>
			<circle cx="4.5" cy="3.5" r="1.6" />
			<circle cx="4.5" cy="12.5" r="1.6" />
		</>
	);
	let body: ReactNode;
	if (kind === "issues") {
		body =
			state === "closed" ? (
				<>
					<circle cx="8" cy="8" r="6.25" />
					<path d="m5.4 8.1 1.8 1.8 3.4-3.7" />
				</>
			) : (
				<>
					<circle cx="8" cy="8" r="6.25" />
					<circle cx="8" cy="8" r="1.3" fill="currentColor" stroke="none" />
				</>
			);
	} else if (state === "merged") {
		body = (
			<>
				{branch}
				<circle cx="11.5" cy="9" r="1.6" />
				<path d="M4.5 5.1v5.8M4.5 5.4c0 2.2 1.7 3.6 4 3.6h1.4" />
			</>
		);
	} else if (state === "closed") {
		body = (
			<>
				{branch}
				<circle cx="11.5" cy="12.5" r="1.6" />
				<path d="M4.5 5.1v5.8M11.5 7.6v3.3M9.9 2.4l3.2 3.2M13.1 2.4 9.9 5.6" />
			</>
		);
	} else if (state === "draft") {
		body = (
			<>
				{branch}
				<circle cx="11.5" cy="12.5" r="1.6" />
				<path d="M4.5 5.1v5.8" />
				<path d="M11.5 4v.01M11.5 7v.01" strokeWidth="2" />
			</>
		);
	} else {
		body = (
			<>
				{branch}
				<circle cx="11.5" cy="12.5" r="1.6" />
				<path d="M4.5 5.1v5.8M11.5 10.9V7a2.6 2.6 0 0 0-2.6-2.6H7M8.6 2.6 6.9 4.4l1.7 1.7" />
			</>
		);
	}
	return (
		<svg
			className="github-glyph"
			viewBox="0 0 16 16"
			aria-hidden="true"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.45"
			strokeLinecap="round"
			strokeLinejoin="round"
		>
			{body}
		</svg>
	);
}

function LinkIcon() {
	return (
		<svg
			className="github-glyph"
			viewBox="0 0 16 16"
			aria-hidden="true"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.45"
			strokeLinecap="round"
			strokeLinejoin="round"
		>
			<path d="M6.8 9.2 9.2 6.8M7.6 4.6l1-1a2.7 2.7 0 0 1 3.8 3.8l-1 1M8.4 11.4l-1 1a2.7 2.7 0 0 1-3.8-3.8l1-1" />
		</svg>
	);
}

export function GitHubLink({
	href,
	children,
	summary: provided,
	compact = false,
	sessionId,
}: {
	href: string;
	children?: ReactNode;
	summary?: GitHubSummary;
	compact?: boolean;
	sessionId?: string;
}) {
	const ref = parseGitHubRef(href);
	const fetchedSummary = useGitHubSummary(compact ? undefined : ref, provided);
	const item = useGitHubDetails(
		(s) => s.items[href] ?? (ref ? s.items[gitHubRefUrl(ref)] : undefined),
	);
	const summary = item ?? fetchedSummary;
	const peek = usePeek(ref, ref ? toneOf(ref, summary) : "unknown", sessionId);
	if (!ref)
		return (
			<a href={href} target="_blank" rel="noreferrer" className="md__link">
				{children}
			</a>
		);
	const custom = children != null && children !== href;
	const label = gitHubLabel(ref);
	const tone = toneOf(ref, summary);
	return (
		<>
			<a
				href={href}
				target="_blank"
				rel="noreferrer"
				className={clsx("github-ref", compact && "github-ref--compact")}
				data-state={tone}
				{...peek.handlers}
				aria-label={label}
				onClick={(event) => {
					peek.click(event);
					if (compact) event.stopPropagation();
				}}
			>
				<GitHubGlyph kind={ref.kind} state={summary?.state} />
				{compact ? <span className="github-ref__num">{ref.number}</span> : null}
				{compact && ciFails(item) ? (
					<span className="github-failure-dot" title="Checks failing" />
				) : null}
				{!compact ? (
					<>
						{custom || summary ? (
							<span className="github-ref__text">{custom ? children : summary?.title}</span>
						) : null}
						<span className="github-ref__num">{summary ? `#${ref.number}` : label}</span>
					</>
				) : null}
			</a>
			{peek.content}
		</>
	);
}

function usePeek(ref: GitHubRef | undefined, tone: Tone, sessionId?: string) {
	const phone = usePhone();
	const [anchor, setAnchor] = useState<DOMRect>();
	const [sheet, setSheet] = useState(false);
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const origin = useRef<{ x: number; y: number } | undefined>(undefined);
	const suppress = useRef(false);
	const clear = () => clearTimeout(timer.current);
	const leave = () => {
		clear();
		timer.current = setTimeout(() => setAnchor(undefined), 150);
	};
	useEffect(() => () => clearTimeout(timer.current), []);
	return {
		handlers: {
			draggable: Boolean(ref) && !phone,
			onDragStart: (event: React.DragEvent) => {
				if (ref) startGitHubDrag(event, ref, tone);
				clear();
				setAnchor(undefined);
			},
			onDragEnd: () => useGitHubDetails.setState({ drag: null }),
			onPointerEnter: (event: React.PointerEvent) => {
				if (ref && event.pointerType === "mouse" && !useGitHubDetails.getState().drag) {
					clear();
					setAnchor(event.currentTarget.getBoundingClientRect());
				}
			},
			onPointerLeave: (event: React.PointerEvent) => {
				if (event.pointerType === "mouse") leave();
			},
			onPointerDown: (event: React.PointerEvent) => {
				suppress.current = false;
				if (!ref || event.pointerType === "mouse") return;
				event.stopPropagation();
				clear();
				origin.current = { x: event.clientX, y: event.clientY };
				timer.current = setTimeout(() => {
					suppress.current = true;
					setSheet(true);
				}, 500);
			},
			onPointerMove: (event: React.PointerEvent) => {
				if (
					origin.current &&
					Math.hypot(event.clientX - origin.current.x, event.clientY - origin.current.y) > 10
				)
					clear();
			},
			onPointerUp: () => {
				origin.current = undefined;
				clear();
			},
			onPointerCancel: () => {
				origin.current = undefined;
				clear();
			},
			onContextMenu: (event: React.MouseEvent) => {
				if (origin.current || suppress.current) event.preventDefault();
			},
		},
		click(event: React.MouseEvent) {
			if (suppress.current) {
				event.preventDefault();
				suppress.current = false;
				return false;
			}
			return true;
		},
		content:
			ref && (anchor || sheet) ? (
				<GitHubPeek
					refItem={ref}
					sessionId={sessionId}
					anchor={sheet ? undefined : anchor}
					keep={clear}
					leave={leave}
					close={() => {
						clear();
						setAnchor(undefined);
						setSheet(false);
					}}
				/>
			) : null,
	};
}

function GitHubPeek({
	refItem,
	sessionId,
	anchor,
	keep,
	leave,
	close,
}: {
	refItem: GitHubRef;
	sessionId?: string;
	anchor?: DOMRect;
	keep: () => void;
	leave: () => void;
	close: () => void;
}) {
	const key = gitHubRefUrl(refItem);
	const cached = useGitHubDetails((s) => s.items[key]);
	const client = useStore((s) => s.client);
	const current = useStore((s) => s.selectedSessionId);
	const sessions = useStore((s) => s.sessions);
	const [loaded, setLoaded] = useState<GitHubDetails | null>(null);
	const item = cached ?? loaded;
	useEffect(() => {
		const ref = parseGitHubRef(key);
		if (!client || cached || sessionId || !ref) return;
		let live = true;
		void client
			.send<{ details: (GitHubDetails | null)[] }>({
				command: "githubDetails",
				refs: [ref],
			})
			.then(({ details }) => {
				if (live) setLoaded(details[0] ?? null);
			})
			.catch(() => undefined);
		return () => {
			live = false;
		};
	}, [client, cached, key, sessionId]);
	const targets = sessions
		.filter((s) => s.experience !== "chat")
		.sort((a, b) => Number(b.id === current) - Number(a.id === current));
	const linked = (id: string) =>
		targets.find((s) => s.id === id)?.githubLinks?.some((ref) => gitHubRefUrl(ref) === key);
	const link = (id: string) =>
		void updateGitHubLink(id, refItem, true).then(close).catch(githubError);
	const failing = item?.checks
		?.filter((check) => check.bucket === "fail")
		.map((check) => check.name)
		.join(", ");
	const body = (
		<>
			{anchor ? (
				<strong className="github-peek__title">{item?.title ?? gitHubLabel(refItem)}</strong>
			) : null}
			<div className="github-item__meta">
				{item ? <span className="github-state">{STATE_WORD[toneOf(refItem, item)]}</span> : null}
				{item || !anchor ? <span className="mono">{gitHubLabel(refItem)}</span> : null}
				{item?.author ? <span>{item.author}</span> : null}
			</div>
			{item?.head && item.base ? (
				<div className="github-item__meta">
					<span className="mono github-peek__branches">
						{item.head} → {item.base}
					</span>
					<DiffCount item={item} />
				</div>
			) : null}
			{item?.review || item?.checks?.length ? (
				<div className="github-item__meta">
					<Review item={item} showLabel />
					<Checks item={item} />
				</div>
			) : null}
			{failing ? <p className="github-item__failing">{failing}</p> : null}
			<div className="github-peek__actions">
				{anchor && current && targets.some((s) => s.id === current) && !linked(current) ? (
					<Button size="sm" variant="outline" onClick={() => link(current)}>
						Link here
					</Button>
				) : null}
				<WorkActions
					item={item ?? undefined}
					sessionId={sessionId ?? current ?? undefined}
					onDone={anchor ? undefined : close}
				/>
				<Tooltip content="Open on GitHub" delay={200}>
					<a
						aria-label="Open on GitHub"
						className="icon-btn"
						href={key}
						target="_blank"
						rel="noreferrer"
					>
						<ExternalGlyph />
					</a>
				</Tooltip>
			</div>
		</>
	);
	if (!anchor)
		return (
			<Sheet
				open
				onClose={close}
				className="github-sheet"
				title={item?.title ?? gitHubLabel(refItem)}
			>
				<div className="github-peek__body" data-state={toneOf(refItem, item ?? undefined)}>
					{body}
					<h3 className="github-peek__group">Link to</h3>
				</div>
				{targets.map((s) => (
					<SheetRow key={s.id} disabled={linked(s.id)} onClick={() => link(s.id)}>
						{sessionLabel(s)}
					</SheetRow>
				))}
			</Sheet>
		);
	return createPortal(
		<div
			className="github-peek"
			data-state={toneOf(refItem, item ?? undefined)}
			style={{
				left: Math.max(8, Math.min(anchor.left, innerWidth - 328)),
				...(anchor.bottom < innerHeight / 2
					? { top: anchor.bottom + 4 }
					: { bottom: innerHeight - anchor.top + 4 }),
			}}
			onPointerEnter={keep}
			onPointerLeave={leave}
		>
			{body}
		</div>,
		document.body,
	);
}

function DiffCount({ item }: { item?: GitHubDetails }) {
	return item?.additions || item?.deletions ? (
		<span className="mono github-diff">
			{item.additions ? <span>+{item.additions}</span> : null}
			{item.deletions ? <span className="github-diff__removed">−{item.deletions}</span> : null}
		</span>
	) : null;
}

const BUCKET_ORDER = ["fail", "pending", "cancel", "pass", "skipping"] as const;

function Checks({ item }: { item?: GitHubDetails }) {
	const checks = item?.checks;
	if (!checks?.length) return null;
	const counts = BUCKET_ORDER.map(
		(bucket) => [bucket, checks.filter((check) => check.bucket === bucket).length] as const,
	).filter(([, count]) => count > 0);
	return (
		<span
			className="github-checks"
			title={counts.map(([bucket, count]) => `${count} ${bucket}`).join(", ")}
		>
			{counts.map(([bucket, count]) => (
				<span key={bucket} data-bucket={bucket} style={{ flexGrow: count }} />
			))}
		</span>
	);
}

function Review({ item, showLabel }: { item?: GitHubDetails; showLabel?: boolean }) {
	if (!item?.review) return null;
	const { state, by, unresolved } = item.review;
	const label =
		state === "approved"
			? "Approved"
			: state === "changes_requested"
				? "Changes requested"
				: "Review pending";
	const open = unresolved ? (
		<Tooltip content={`${unresolved} unresolved comment${unresolved === 1 ? "" : "s"}`} delay={200}>
			<span className="github-review" data-review="changes_requested">
				<GitHubCommentGlyph />
				{showLabel ? `${unresolved} unresolved` : unresolved}
			</span>
		</Tooltip>
	) : null;
	const glyph = (
		<span className="github-review" data-review={state} aria-label={showLabel ? undefined : label}>
			{state === "approved" ? (
				<CheckGlyph />
			) : state === "changes_requested" ? (
				<GitHubCommentGlyph />
			) : (
				<GitHubClockGlyph />
			)}
			{showLabel ? label : null}
		</span>
	);
	return (
		<>
			{showLabel ? (
				glyph
			) : (
				<Tooltip content={by ? `${label} by ${by}` : label} delay={200}>
					{glyph}
				</Tooltip>
			)}
			{showLabel && by ? <span>{by}</span> : null}
			{open}
		</>
	);
}

function WorkActions({
	item,
	sessionId,
	onDone,
}: {
	item?: GitHubDetails;
	sessionId?: string;
	onDone?: () => void;
}) {
	const [busy, setBusy] = useState(false);
	if (!item || !sessionId || item.kind !== "pull" || !["open", "draft"].includes(item.state))
		return null;
	const run = (action: "ci" | "review") => {
		setBusy(true);
		void runGitHubAction(item, sessionId, action)
			.then(onDone)
			.catch(githubError)
			.finally(() => setBusy(false));
	};
	return (
		<>
			{ciFails(item) ? (
				<Button size="sm" variant="outline" disabled={busy} onClick={() => run("ci")}>
					<GitHubWrenchGlyph />
					Fix CI
				</Button>
			) : item.review?.state === "changes_requested" || item.review?.unresolved ? (
				<Button size="sm" variant="outline" disabled={busy} onClick={() => run("review")}>
					<GitHubCommentGlyph />
					Address
				</Button>
			) : null}
		</>
	);
}

export function GitHubSessionLinks({
	sessionId,
	open,
	onToggle,
}: {
	sessionId: string;
	open: boolean;
	onToggle: () => void;
}) {
	const links = useStore(
		(s) => s.sessions.find((session) => session.id === sessionId)?.githubLinks ?? EMPTY_LINKS,
	);
	const watches = useGitHubWatches(sessionId);
	const primary = links.find((ref) => ref.kind === "pull") ?? links[0];
	const item = useGitHubDetails((s) => primary && s.items[gitHubRefUrl(primary)]);
	const tone = primary ? toneOf(primary, item) : "unknown";
	const peek = usePeek(primary, tone, sessionId);
	const phone = usePhone();
	if (phone && !primary) return null;
	return (
		<>
			<button
				type="button"
				className="github-session__trigger"
				data-state={tone}
				aria-label="GitHub links"
				aria-expanded={open}
				{...githubDropTarget(sessionId)}
				{...peek.handlers}
				onClick={(event) => {
					if (peek.click(event)) onToggle();
				}}
			>
				{primary ? (
					<>
						<GitHubGlyph kind={primary.kind} state={item?.state} />
						{phone ? null : <span className="github-session__trigger-num">#{primary.number}</span>}
						{watches.some((w) => w.status === "pending") ? (
							<span className="status-dot status-dot--ambient" />
						) : ciFails(item) ? (
							<span className="github-failure-dot" title="CI failing" />
						) : null}
						{links.length > 1 && !phone ? (
							<span className="github-session__trigger-more">+{links.length - 1}</span>
						) : null}
					</>
				) : (
					<LinkIcon />
				)}
			</button>
			{peek.content}
		</>
	);
}

export function GitHubPane({
	sessionId,
	motion,
	onClose,
	onSelect,
}: {
	sessionId: string;
	motion?: string;
	onClose: () => void;
	onSelect: (id: string) => void;
}) {
	const phone = usePhone();
	const sessions = useStore((s) => s.sessions);
	const client = useStore((s) => s.client);
	const status = useStore((s) => s.status);
	const items = useGitHubDetails((s) => s.items);
	const refresh = useGitHubDetails((s) => s.refresh);
	const links = sessions.find((s) => s.id === sessionId)?.githubLinks ?? EMPTY_LINKS;
	const [suggestion, setSuggestion] = useState<GitHubSummary | null>(null);
	const [url, setUrl] = useState("");
	const [adding, setAdding] = useState(false);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	// biome-ignore lint/correctness/useExhaustiveDependencies: The rail refresh action also reloads the suggestion.
	useEffect(() => {
		if (!client || status !== "open") return;
		let current = true;
		void client
			.send<{ suggestion: GitHubSummary | null }>({ command: "githubSuggestion", sessionId })
			.then(({ suggestion }) => {
				if (current) setSuggestion(suggestion);
			})
			.catch(() => undefined);
		return () => {
			current = false;
		};
	}, [client, status, sessionId, refresh]);
	const update = async (ref: GitHubRef | undefined, attach: boolean) => {
		if (!ref) {
			setError("Use a GitHub.com pull request or issue URL.");
			return;
		}
		setBusy(true);
		setError("");
		try {
			await updateGitHubLink(sessionId, ref, attach);
			if (attach) {
				setUrl("");
				setAdding(false);
			}
		} catch (error) {
			setError(error instanceof Error ? error.message : String(error));
		} finally {
			setBusy(false);
		}
	};
	const other = new Map<string, typeof sessions>();
	for (const session of [...sessions].sort((a, b) => b.modifiedAt - a.modifiedAt)) {
		if (session.id === sessionId || session.experience === "chat") continue;
		for (const ref of session.githubLinks ?? EMPTY_LINKS) {
			const key = gitHubRefUrl(ref);
			if (ref.kind !== "pull" || links.some((linked) => sameRef(linked, ref))) continue;
			other.set(key, [...(other.get(key) ?? []), session]);
		}
	}
	const watches = useStore((s) => s.githubWatches[sessionId] ?? EMPTY_WATCHES);
	const row = (ref: GitHubRef, owners?: typeof sessions) => {
		const key = gitHubRefUrl(ref);
		const item = items[key];
		return (
			<li key={key} className="pane-row pane-row--item github-item" data-state={toneOf(ref, item)}>
				<GitHubGlyph kind={ref.kind} state={item?.state} />
				<div className="github-item__main">
					<a href={key} target="_blank" rel="noreferrer" className="github-item__title">
						{item?.title ?? gitHubLabel(ref)}
					</a>
					<div className="github-item__meta">
						{item ? <span className="mono">#{ref.number}</span> : null}
						<DiffCount item={item} />
						<Review item={item} />
						{owners?.map((s) => (
							<button
								key={s.id}
								type="button"
								className="text-btn github-item__session"
								onClick={() => onSelect(s.id)}
							>
								{sessionLabel(s)}
							</button>
						))}
						{!owners && watches.some((w) => w.url === key && w.status === "pending") ? (
							<span className="status-dot status-dot--ambient" title="CI watch pending" />
						) : null}
						<Checks item={item} />
					</div>
				</div>
				<div className="github-item__actions">
					<WorkActions
						item={item}
						sessionId={owners?.[0]?.id ?? sessionId}
						onDone={phone ? onClose : undefined}
					/>
					{!owners ? (
						<Tooltip content={`Unlink ${gitHubLabel(ref)}`} delay={200}>
							<button
								type="button"
								className="icon-btn github-item__unlink"
								aria-label={`Unlink ${gitHubLabel(ref)}`}
								disabled={busy}
								onClick={() => void update(ref, false)}
							>
								<DismissGlyph />
							</button>
						</Tooltip>
					) : null}
				</div>
			</li>
		);
	};
	const context = links[0] ?? suggestion;
	const suggested =
		suggestion && !links.some((ref) => sameRef(ref, suggestion)) ? suggestion : null;
	return (
		<aside
			className="chat-shell__pane github-pane"
			data-pane-motion={motion}
			aria-label="GitHub pane"
		>
			<PaneHeader
				title="GitHub"
				context={context ? `${context.owner}/${context.repo}` : undefined}
				onClose={onClose}
				actions={
					<Tooltip content="Refresh GitHub" delay={200}>
						<button
							type="button"
							className="icon-btn"
							aria-label="Refresh GitHub"
							onClick={() => useGitHubDetails.setState((s) => ({ refresh: s.refresh + 1 }))}
						>
							<RefreshGlyph />
						</button>
					</Tooltip>
				}
			/>
			<div className="github-pane__body">
				<section className="github-pane__session" {...githubDropTarget(sessionId)}>
					{links.length > 0 || suggested ? <h3 className="pane-group">This session</h3> : null}
					<ul className="github-pane__list">
						{links.map((ref) => row(ref))}
						{suggested ? (
							<li
								className="pane-row pane-row--item github-item"
								data-state={toneOf(suggested, suggested)}
							>
								<GitHubGlyph kind={suggested.kind} state={suggested.state} />
								<div className="github-item__main">
									<a
										className="github-item__title"
										href={gitHubRefUrl(suggested)}
										target="_blank"
										rel="noreferrer"
									>
										{suggested.title}
									</a>
									<div className="github-item__meta">
										<span className="mono">#{suggested.number}</span>
									</div>
								</div>
								<Button
									size="sm"
									variant="outline"
									disabled={busy}
									onClick={() => void update(suggested, true)}
								>
									Link
								</Button>
							</li>
						) : null}
					</ul>
					{adding ? (
						<form
							className="github-pane__add"
							onSubmit={(event) => {
								event.preventDefault();
								if (!busy) void update(parseGitHubRef(url.trim()), true);
							}}
						>
							<div className="field">
								<NewGlyph />
								<input
									aria-label="Link a PR or issue URL"
									placeholder="Link a PR or issue URL"
									value={url}
									autoFocus
									onChange={(event) => setUrl(event.target.value)}
									onBlur={() => {
										if (url.trim()) return;
										setAdding(false);
										setError("");
									}}
									required
								/>
							</div>
						</form>
					) : (
						<button
							type="button"
							className="pane-row github-pane__add-row"
							onClick={() => setAdding(true)}
						>
							<NewGlyph />
							Link a PR or issue URL
						</button>
					)}
					{error ? <p className="github-pane__error">{error}</p> : null}
				</section>
				{links.length === 0 && !suggestion && other.size === 0 ? (
					<PaneEmpty title="No linked pull requests or issues" />
				) : null}
				{(["CI failing", "Waiting on review", "Ready to merge", "Merged"] as const).map((group) => {
					const rows = [...other].flatMap(([key, owners]) => {
						const item = items[key];
						return item && githubGroup(item) === group ? [{ item, owners }] : [];
					});
					return rows.length ? (
						<section key={group}>
							<h3 className="pane-group">{group}</h3>
							<ul className="github-pane__list">
								{rows.map(({ item, owners }) => row(item, owners))}
							</ul>
						</section>
					) : null;
				})}
			</div>
		</aside>
	);
}

export function useGitHubWatches(sessionId?: string | null) {
	const client = useStore((state) => state.client);
	const revision = useStore((state) => state.connectionRevision);
	const status = useStore((state) => state.status);
	const watches = useStore(
		(state) => (sessionId && state.githubWatches[sessionId]) || EMPTY_WATCHES,
	);
	useEffect(() => {
		if (!client || !sessionId || status !== "open") return;
		let current = true;
		const before = useStore.getState().githubWatches[sessionId];
		void client
			.send<{ watches: GitHubWatch[] }>({ command: "githubWatches", sessionId })
			.then(({ watches }) => {
				if (current)
					useStore.setState((state) =>
						state.client === client &&
						state.connectionRevision === revision &&
						state.githubWatches[sessionId] === before
							? { githubWatches: { ...state.githubWatches, [sessionId]: watches } }
							: state,
					);
			})
			.catch(() => undefined);
		return () => {
			current = false;
		};
	}, [client, revision, status, sessionId]);
	return watches;
}
