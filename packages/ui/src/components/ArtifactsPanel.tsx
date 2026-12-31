import type { ArtifactCatalogEntry, ArtifactManifest } from "@mica/protocol";
import { useEffect, useState } from "react";
import { downloadArtifact } from "../lib/artifact-download.ts";
import {
	artifactPageUrl,
	artifactShareUrl,
	EMPTY_ARTIFACTS,
	useArtifactMissing,
	useArtifactsStore,
} from "../lib/artifacts-store.ts";
import type { ConnectionStatus } from "../lib/client.ts";
import { useFilesStore } from "../lib/files-store.ts";
import { openInBrowser, TabBlockedError } from "../lib/open-in-browser.ts";
import { projectOf } from "../lib/projects.ts";
import { formatRelativeShort, projectLabel } from "../lib/sessions.ts";
import { useStore } from "../store.ts";
import { ArtifactCard } from "./ArtifactCard.tsx";
import { DeleteArtifactDialog } from "./DeleteArtifactDialog.tsx";
import {
	ArtifactGlyph,
	CaretDownGlyph,
	CheckGlyph,
	CopyGlyph,
	DeleteGlyph,
	DismissGlyph,
	DownloadGlyph,
	ExternalGlyph,
} from "./icons.tsx";
import { PaneEmpty } from "./ui/PaneEmpty.tsx";
import { PaneHeader } from "./ui/PaneHeader.tsx";
import { SegmentedControl } from "./ui/SegmentedControl.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

const CONFIRMED_MS = 2000;
type Notice = {
	id: number;
	/** The artifact reference it is about. An answer can arrive after another one is shown. */
	about: string;
	text: string;
	confirmed?: "copy" | "download" | "link";
};

export function ArtifactsPanel({
	sessionId,
	connectionStatus,
	motion,
	onClose,
	onOpen,
}: {
	sessionId: string | null;
	connectionStatus: ConnectionStatus;
	motion?: "entering" | "leaving";
	onClose?: () => void;
	onOpen?: (entry: ArtifactCatalogEntry) => void;
}) {
	const owner = sessionId ?? "";
	const state = useArtifactsStore(
		(store) => (sessionId ? store.bySession[sessionId] : null) ?? EMPTY_ARTIFACTS,
	);
	const catalog = useArtifactsStore((store) => store.catalog);
	const catalogView = useArtifactsStore((store) => store.view === "catalog");
	const catalogLoading = useArtifactsStore((store) => store.catalogLoading);
	const catalogError = useArtifactsStore((store) => store.catalogError);
	const catalogSelection = useArtifactsStore((store) => store.catalogSelection);
	const [comment, setComment] = useState("");
	const [notice, setNotice] = useState<Notice | null>(null);
	const [drawer, setDrawer] = useState<"comment" | "share" | null>(null);
	/** Its own copy, so the question stays about this artifact when another one is shown. */
	const [deleting, setDeleting] = useState<ArtifactManifest | null>(null);
	const missing = useArtifactMissing(owner, state.selected?.artifactId);
	const store = useArtifactsStore.getState();
	const visible = motion !== "leaving";
	useEffect(() => {
		if (connectionStatus !== "open" || !visible) return;
		const current = useArtifactsStore.getState();
		const selected = sessionId ? current.bySession[sessionId]?.selected : null;
		if (sessionId && selected && current.view !== "catalog")
			void current.select(sessionId, selected.artifactId, selected.version);
		else if (!current.catalogLoading || !current.catalogSelection) {
			useArtifactsStore.setState({ view: "catalog" });
			void current.loadAll();
		}
	}, [sessionId, connectionStatus, visible]);
	useEffect(() => {
		if (!notice?.confirmed) return;
		const timer = setTimeout(() => setNotice(null), CONFIRMED_MS);
		return () => clearTimeout(timer);
	}, [notice]);
	const doc = catalogView ? null : state.document;
	const newest = useStore(
		(app) =>
			projectOf(app.projects, sessionId)?.project.artifacts.find(
				({ id }) => id === doc?.manifest.id,
			)?.versions.length,
	);
	// Not with a drawer open: a comment being written is about the version on screen.
	const follows = visible && !drawer && state.selected?.version === undefined;
	// Another conversation of the project can write a version while this one shows the latest.
	useEffect(() => {
		if (follows && doc && newest !== undefined && newest > doc.version)
			void useArtifactsStore.getState().select(owner, doc.manifest.id);
	}, [follows, doc, newest, owner]);
	const index = state.selected?.variationIndex ?? 0;
	const variation = doc?.variations[index];
	const reference =
		doc && variation ? `artifact:${doc.manifest.id}@v${doc.version}#${variation.name}` : "";
	// biome-ignore lint/correctness/useExhaustiveDependencies: Feedback belongs to one exact artifact reference.
	useEffect(() => {
		setComment("");
		setNotice(null);
	}, [reference]);
	const shown = doc ? `${owner}:${doc.manifest.id}@${doc.version}` : null;
	// biome-ignore lint/correctness/useExhaustiveDependencies: A variation change keeps the drawer; a new document closes it.
	useEffect(() => setDrawer(null), [shown]);
	const say = (text: string, confirmed?: Notice["confirmed"]) =>
		setNotice((previous) => ({ id: (previous?.id ?? 0) + 1, about: reference, text, confirmed }));
	const shownNotice = notice?.about === reference ? notice : null;
	/** Drawn anew each time, so a second click visibly confirms again. */
	const check = (action: Notice["confirmed"]) =>
		shownNotice?.confirmed === action ? (
			<CheckGlyph key={shownNotice?.id} className="artifacts-panel__check" />
		) : null;
	const copy = async (text: string, action: "copy" | "link") => {
		try {
			await navigator.clipboard.writeText(text);
			say("Copied.", action);
		} catch {
			say("Could not copy. Try again.");
		}
	};
	const open = async () => {
		if (!doc) return;
		setNotice(null);
		try {
			await openInBrowser(() => artifactPageUrl(owner, doc, index));
		} catch (error) {
			say(
				error instanceof TabBlockedError
					? "The browser blocked the tab."
					: "Could not open. Try again.",
			);
		}
	};
	const toggleDrawer = (next: "comment" | "share") => {
		if (drawer === next) return setDrawer(null);
		setDrawer(next);
		if (next === "share") void store.listShares(owner);
	};
	return (
		<aside className="chat-shell__pane artifacts-panel" data-pane-motion={motion}>
			<PaneHeader
				title={doc?.manifest.title ?? "Artifacts"}
				context={
					doc
						? doc.manifest.type === "html"
							? undefined
							: doc.manifest.type
						: "Across all sessions"
				}
				onClose={onClose}
				actions={
					<>
						{doc ? (
							<span className="artifacts-panel__version">
								<select
									aria-label="Version"
									value={state.selected?.version ?? "latest"}
									onChange={(event) =>
										void store.select(
											owner,
											doc.manifest.id,
											event.target.value === "latest" ? undefined : Number(event.target.value),
										)
									}
								>
									<option value="latest">Latest</option>
									{doc.manifest.versions.toReversed().map((item) => (
										<option key={item.version} value={item.version}>
											v{item.version}
										</option>
									))}
								</select>
								<CaretDownGlyph />
							</span>
						) : null}
						{!catalogView ? (
							<Tooltip content="All artifacts" delay={200}>
								<button
									type="button"
									className="icon-btn"
									aria-label="All artifacts"
									onClick={() => store.openCatalog()}
								>
									<ArtifactGlyph />
								</button>
							</Tooltip>
						) : null}
					</>
				}
			/>
			{(catalogView ? catalogError : state.error) ? (
				<p className="artifacts-panel__error">
					{catalogView ? catalogError : state.error}{" "}
					<button
						type="button"
						className="text-btn"
						onClick={() =>
							catalogView
								? store.retryCatalog()
								: state.selected
									? void store.select(owner, state.selected.artifactId, state.selected.version)
									: void store.loadAll()
						}
					>
						Retry
					</button>
				</p>
			) : null}
			{(catalogView ? catalogLoading : state.loading) ? (
				<p className="artifacts-panel__notice">Loading artifacts.</p>
			) : null}
			{doc && variation ? (
				<>
					{doc.variations.length > 1 ? (
						<div className="artifacts-panel__variations">
							<SegmentedControl
								options={doc.variations.map((item, index) => ({ value: index, label: item.name }))}
								value={index}
								onChange={(next) => store.variation(owner, next)}
							/>
							<button
								type="button"
								className="btn"
								data-variant="outline"
								data-size="sm"
								onClick={() =>
									useFilesStore.getState().insertReference(`${reference} (Use this variation)`)
								}
							>
								Use this variation
							</button>
						</div>
					) : null}
					<iframe
						className="artifacts-panel__preview"
						title={variation.name}
						sandbox="allow-scripts allow-popups allow-forms allow-modals"
						srcDoc={variation.document}
					/>
					{drawer === "share" ? (
						<section className="artifacts-panel__drawer">
							<p>Public links freeze this version. Anyone with the link can view it.</p>
							<button
								type="button"
								className="btn"
								data-variant="outline"
								data-size="sm"
								disabled={state.loading}
								onClick={async () => {
									const url = await store.share(owner);
									if (url) await copy(url, "link");
								}}
							>
								Create and copy public link
							</button>
							{state.shares
								.filter((share) => share.artifactId === doc.manifest.id)
								.map((share) => (
									<div className="artifacts-panel__share" key={share.token}>
										<span className="artifacts-panel__share-version">v{share.version}</span>
										<span className="artifacts-panel__share-age">
											{formatRelativeShort(share.createdAt)}
										</span>
										<Tooltip content="Copy link" delay={200}>
											<button
												type="button"
												className="icon-btn icon-btn--row"
												aria-label="Copy link"
												onClick={() => void copy(artifactShareUrl(share.token), "link")}
											>
												<CopyGlyph />
											</button>
										</Tooltip>
										<Tooltip content="Revoke" delay={200}>
											<button
												type="button"
												className="icon-btn icon-btn--row"
												aria-label="Revoke"
												onClick={() => void store.revoke(owner, share.token)}
											>
												<DismissGlyph />
											</button>
										</Tooltip>
									</div>
								))}
						</section>
					) : drawer === "comment" ? (
						<form
							className="artifacts-panel__drawer"
							onSubmit={(event) => {
								event.preventDefault();
								useFilesStore.getState().insertReference(`${reference} ${comment.trim()}`);
								setComment("");
							}}
						>
							<span className="field field--area">
								<textarea
									autoFocus
									value={comment}
									onChange={(event) => setComment(event.target.value)}
									placeholder="Feedback on this variation"
								/>
							</span>
							<button
								type="submit"
								className="btn"
								data-variant="outline"
								data-size="sm"
								disabled={!comment.trim()}
							>
								Add to message
							</button>
						</form>
					) : null}
					<div className="artifacts-panel__toolbar">
						<p className="artifacts-panel__toolbar-notice">{shownNotice?.text}</p>
						<div className="artifacts-panel__toolbar-actions">
							<button
								type="button"
								className="btn"
								data-size="sm"
								aria-expanded={drawer === "comment"}
								onClick={() => toggleDrawer("comment")}
							>
								Comment
							</button>
							<button
								type="button"
								className="btn"
								data-size="sm"
								aria-expanded={drawer === "share"}
								onClick={() => toggleDrawer("share")}
							>
								Share
							</button>
							<span className="artifacts-panel__toolbar-rule" />
							<Tooltip content="Open in browser" delay={200}>
								<button
									type="button"
									className="icon-btn"
									aria-label="Open in browser"
									onClick={() => void open()}
								>
									<ExternalGlyph />
								</button>
							</Tooltip>
							<Tooltip content="Copy source" delay={200}>
								<button
									type="button"
									className="icon-btn"
									aria-label="Copy source"
									onClick={() => void copy(variation.source, "copy")}
								>
									{check("copy") ?? <CopyGlyph />}
								</button>
							</Tooltip>
							<Tooltip content="Download HTML" delay={200}>
								<button
									type="button"
									className="icon-btn"
									aria-label="Download HTML"
									onClick={() => {
										downloadArtifact(doc, index);
										say("Download started.", "download");
									}}
								>
									{check("download") ?? <DownloadGlyph />}
								</button>
							</Tooltip>
							<Tooltip content="Delete" delay={200}>
								<button
									type="button"
									className="icon-btn"
									aria-label="Delete"
									onClick={() => setDeleting(doc.manifest)}
								>
									<DeleteGlyph />
								</button>
							</Tooltip>
						</div>
					</div>
				</>
			) : catalogView ? (
				catalog.length ? (
					<div className="artifacts-catalog">
						{catalog.map((entry) => (
							<ArtifactCard
								key={`${entry.sessionId}:${entry.artifact.id}`}
								sessionId={entry.sessionId}
								artifact={entry.artifact}
								source={entry.sessionName || projectLabel(entry.cwd)}
								pending={
									catalogSelection?.sessionId === entry.sessionId &&
									catalogSelection.artifact.id === entry.artifact.id
								}
								onOpen={() => {
									onOpen?.(entry);
									void store.selectCatalog(entry);
								}}
							/>
						))}
					</div>
				) : !catalogLoading ? (
					<PaneEmpty title="No artifacts yet" />
				) : null
			) : missing && !state.loading ? (
				<PaneEmpty title="This artifact is no longer available" />
			) : null}
			{deleting ? (
				<DeleteArtifactDialog
					sessionId={owner}
					artifact={deleting}
					onClose={() => setDeleting(null)}
				/>
			) : null}
		</aside>
	);
}
