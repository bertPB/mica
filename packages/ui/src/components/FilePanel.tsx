import { MAX_UPLOAD_BYTES } from "@mica/protocol";
import {
	type DragEvent as ReactDragEvent,
	type KeyboardEvent as ReactKeyboardEvent,
	type PointerEvent as ReactPointerEvent,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { CommandError } from "../lib/client.ts";
import { useFilesStore } from "../lib/files-store.ts";
import { useFileFreshness } from "../lib/useFileFreshness.ts";
import { useFileSearch } from "../lib/useFileSearch.ts";
import { useStore } from "../store.ts";
import { FileHeader } from "./FileHeader.tsx";
import { FileTree } from "./FileTree.tsx";
import { FileViewer } from "./FileViewer.tsx";
import { RefreshGlyph } from "./icons.tsx";
import { Button } from "./ui/button.tsx";
import { Modal } from "./ui/Modal.tsx";
import { PaneHeader } from "./ui/PaneHeader.tsx";
import { PaneToolbar } from "./ui/PaneToolbar.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

type Props = {
	/** The shared Transcript / Files controls rendered in the pane strip. */
	/**
	 * Set while the shell slides the pane in or out. On the way out the shell keeps this
	 * mounted until the animation ends, so the pane is drawn once more after the store
	 * says it is closed.
	 */
	motion?: "entering" | "leaving";
	onClose?: () => void;
};

type UploadItemStatus = "uploading" | "success" | "conflict" | "failed" | "cancelled";

type UploadItem = {
	id: string;
	file: File;
	name: string;
	status: UploadItemStatus;
	message?: string;
	path?: string;
};

type UploadBatch = {
	id: number;
	sessionId: string;
	items: UploadItem[];
};

type FileSystemEntryLike = { isDirectory: boolean };
type DataTransferItemWithEntry = DataTransferItem & {
	webkitGetAsEntry?: () => FileSystemEntryLike | null;
};

const MAX_UPLOAD_BATCH_BYTES = 100 * 1024 * 1024;

function carriesFiles(dataTransfer: DataTransfer): boolean {
	return Array.from(dataTransfer.types).includes("Files");
}

function droppedDirectory(dataTransfer: DataTransfer): boolean {
	return Array.from(dataTransfer.items).some((item) => {
		if (item.kind !== "file") return false;
		const itemWithEntry = item as DataTransferItemWithEntry;
		return itemWithEntry.webkitGetAsEntry?.()?.isDirectory === true;
	});
}

function uploadErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isUploadConflict(error: unknown): boolean {
	return error instanceof CommandError && error.protocolError.code === "confirmation_required";
}

function uploadStatusLabel(item: UploadItem): string {
	switch (item.status) {
		case "uploading":
			return "Uploading";
		case "success":
			return "Uploaded";
		case "conflict":
			return "Already exists";
		case "cancelled":
			return "Kept the existing file";
		case "failed":
			return item.message ?? "Failed";
	}
}

function successfulUploads(items: readonly UploadItem[]): Array<{ path: string }> {
	return items.flatMap((item) =>
		item.status === "success" && item.path ? [{ path: item.path }] : [],
	);
}

function editedLabel(timestamp: number | undefined): string | null {
	if (timestamp === undefined) return null;
	const date = new Date(timestamp);
	if (Number.isNaN(date.getTime())) return null;
	return `edited ${date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}

function UploadConflictDialog({
	items,
	busy,
	onConfirm,
	onClose,
}: {
	items: UploadItem[];
	busy: boolean;
	onConfirm: () => void;
	onClose: () => void;
}) {
	return (
		<Modal
			width="confirm"
			onClose={onClose}
			dismissible={!busy}
			role="dialog"
			aria-modal="true"
			aria-label="Replace existing files?"
		>
			<header className="dialog__head">
				<h2 className="dialog__title">Replace existing files?</h2>
			</header>
			<div className="dialog__body">
				<ul className="file-panel__upload-conflicts">
					{items.map((item) => (
						<li key={item.id}>{item.name}</li>
					))}
				</ul>
			</div>
			<footer className="dialog__foot">
				<Button variant="dismiss" onClick={onClose} disabled={busy}>
					Keep existing
				</Button>
				<Button variant="destroy" onClick={onConfirm} disabled={busy} autoFocus>
					{busy ? "Replacing…" : "Replace files"}
				</Button>
			</footer>
		</Modal>
	);
}

function UploadStatusList({ batch }: { batch: UploadBatch }) {
	return (
		<section className="file-panel__upload-status" aria-label="Uploads">
			<p className="pane-group">Uploads</p>
			<ul className="file-panel__upload-list">
				{batch.items.map((item) => (
					<li
						key={item.id}
						className={`pane-row file-panel__upload-item file-panel__upload-item--${item.status}`}
					>
						<span className="file-panel__upload-name">{item.name}</span>
						<span
							className="file-panel__upload-state"
							title={item.status === "failed" ? item.message : undefined}
						>
							{uploadStatusLabel(item)}
						</span>
					</li>
				))}
			</ul>
		</section>
	);
}

const TREE_HEIGHT_STORAGE_KEY = "mica.file-pane.tree-height";
const DEFAULT_TREE_HEIGHT = 436;
const MIN_TREE_HEIGHT = 180;
const MAX_TREE_HEIGHT = 720;
const MIN_VIEWER_HEIGHT = 160;
const RESIZE_HANDLE_HEIGHT = 8;

function clampTreeHeight(value: number): number {
	return Math.min(MAX_TREE_HEIGHT, Math.max(MIN_TREE_HEIGHT, Math.round(value)));
}

function readTreeHeight(): number {
	try {
		const stored = localStorage.getItem(TREE_HEIGHT_STORAGE_KEY);
		const value = stored === null ? DEFAULT_TREE_HEIGHT : Number(stored);
		return Number.isFinite(value) ? clampTreeHeight(value) : DEFAULT_TREE_HEIGHT;
	} catch {
		return DEFAULT_TREE_HEIGHT;
	}
}

/**
 * The files companion pane. Its tree keeps a fixed band so opening another file never
 * moves the code surface under the user's cursor; only the code view scrolls.
 */
export function FilePanel({ motion, onClose }: Props) {
	const roots = useFilesStore((state) => state.roots);
	const activeRoot = useFilesStore((state) => state.activeRoot);
	const [filter, setFilter] = useState("");
	const searchRoot = activeRoot ?? roots[0]?.path;
	const fileSearch = useFileSearch(searchRoot, filter || null);
	const selectedPath = useFilesStore((state) =>
		activeRoot ? state.byRoot[activeRoot]?.selectedPath : null,
	);
	const content = useFilesStore((state) =>
		selectedPath ? state.content[selectedPath] : undefined,
	);
	const error = useFilesStore((state) => (selectedPath ? state.errors[selectedPath] : undefined));
	const jump = useFilesStore((state) =>
		state.jump && state.jump.path === selectedPath ? state.jump : undefined,
	);
	const rootsError = useFilesStore((state) => state.rootsError);
	const updatedAt = useFilesStore((state) =>
		selectedPath ? state.updatedAt[selectedPath] : undefined,
	);
	const refreshExpanded = useFilesStore((state) => state.refreshExpanded);
	const selectedSessionId = useStore((state) => state.selectedSessionId);
	const fileStatus = useStore((state) =>
		selectedSessionId && selectedPath
			? state.fileStatuses[selectedSessionId]?.[selectedPath]
			: undefined,
	);
	const [treeHeight, setTreeHeight] = useState(readTreeHeight);
	const [resizing, setResizing] = useState(false);
	const resizeRef = useRef<{ startY: number; startHeight: number } | null>(null);
	const bodyRef = useRef<HTMLDivElement>(null);
	const uploadFile = useFilesStore((state) => state.uploadFile);
	const openFile = useFilesStore((state) => state.openFile);
	const [dropActive, setDropActive] = useState(false);
	const [dropError, setDropError] = useState<string | null>(null);
	const [uploadBatch, setUploadBatch] = useState<UploadBatch | null>(null);
	const [replaceBusy, setReplaceBusy] = useState(false);
	const dragDepth = useRef(0);
	const uploadId = useRef(0);
	const uploadActive = useRef(false);
	const replaceActive = useRef(false);

	/*
	 * Poll the open file and the unfolded folders. The pane is only mounted while it is
	 * open, and the hook gates on the store's own flag as well, so the polls stop the
	 * moment the pane is asked to close rather than running through its exit.
	 */
	useFileFreshness();

	const maxTreeHeight = useCallback((): number => {
		const bodyHeight = bodyRef.current?.getBoundingClientRect().height;
		if (bodyHeight === undefined) return MAX_TREE_HEIGHT;
		return Math.max(
			MIN_TREE_HEIGHT,
			Math.min(MAX_TREE_HEIGHT, Math.floor(bodyHeight - RESIZE_HANDLE_HEIGHT - MIN_VIEWER_HEIGHT)),
		);
	}, []);
	const setTreeHeightClamped = (value: number): void => {
		setTreeHeight(clampTreeHeight(Math.min(value, maxTreeHeight())));
	};
	const beginResize = (event: ReactPointerEvent<HTMLDivElement>): void => {
		event.preventDefault();
		event.currentTarget.setPointerCapture(event.pointerId);
		resizeRef.current = { startY: event.clientY, startHeight: treeHeight };
		setResizing(true);
	};
	const moveResize = (event: ReactPointerEvent<HTMLDivElement>): void => {
		const resize = resizeRef.current;
		if (!resize) return;
		setTreeHeightClamped(resize.startHeight + event.clientY - resize.startY);
	};
	const endResize = (): void => {
		resizeRef.current = null;
		setResizing(false);
	};
	const resizeWithKeyboard = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
		const max = maxTreeHeight();
		let next: number | undefined;
		switch (event.key) {
			case "ArrowUp":
			case "ArrowLeft":
				next = treeHeight - 24;
				break;
			case "ArrowDown":
			case "ArrowRight":
				next = treeHeight + 24;
				break;
			case "Home":
				next = MIN_TREE_HEIGHT;
				break;
			case "End":
				next = max;
				break;
			default:
				return;
		}
		event.preventDefault();
		setTreeHeightClamped(next);
	};

	const updateUploadItem = (batchId: number, itemId: string, patch: Partial<UploadItem>): void => {
		setUploadBatch((current) => {
			if (!current || current.id !== batchId) return current;
			return {
				...current,
				items: current.items.map((item) => (item.id === itemId ? { ...item, ...patch } : item)),
			};
		});
	};

	const openUploadedFile = async (
		batch: UploadBatch,
		successful: Array<{ path: string }>,
	): Promise<void> => {
		const candidate = successful[successful.length - 1];
		if (!candidate || useStore.getState().selectedSessionId !== batch.sessionId) return;
		try {
			await openFile(candidate.path);
		} catch (error) {
			setDropError(uploadErrorMessage(error));
		}
	};

	const runUploadBatch = async (batch: UploadBatch): Promise<void> => {
		const successful: Array<{ path: string }> = [];
		const conflicts: string[] = [];

		for (const item of batch.items) {
			try {
				const result = await uploadFile(batch.sessionId, item.file, item.name);
				successful.push(result);
				updateUploadItem(batch.id, item.id, {
					status: "success",
					path: result.path,
					message: "uploaded",
				});
			} catch (error) {
				if (isUploadConflict(error)) {
					conflicts.push(item.id);
					updateUploadItem(batch.id, item.id, { status: "conflict" });
				} else {
					updateUploadItem(batch.id, item.id, {
						status: "failed",
						message: uploadErrorMessage(error),
					});
				}
			}
		}

		if (conflicts.length > 0) return;
		uploadActive.current = false;
		await openUploadedFile(batch, successful);
	};

	const confirmReplacements = async (): Promise<void> => {
		const batch = uploadBatch;
		if (!batch || replaceActive.current) return;
		const conflicts = batch.items.filter((item) => item.status === "conflict");
		if (conflicts.length === 0) return;

		replaceActive.current = true;
		setReplaceBusy(true);
		const successful = successfulUploads(batch.items);
		const outcomes = new Map<string, Partial<UploadItem>>();
		for (const item of conflicts) {
			try {
				const result = await uploadFile(batch.sessionId, item.file, item.name, true);
				successful.push(result);
				outcomes.set(item.id, {
					status: "success",
					path: result.path,
					message: "replaced",
				});
			} catch (error) {
				outcomes.set(item.id, {
					status: "failed",
					message: uploadErrorMessage(error),
				});
			}
		}

		replaceActive.current = false;
		setUploadBatch((current) => {
			if (!current || current.id !== batch.id) return current;
			return {
				...current,
				items: current.items.map((item) => {
					const outcome = outcomes.get(item.id);
					return outcome ? { ...item, ...outcome } : item;
				}),
			};
		});
		setReplaceBusy(false);
		uploadActive.current = false;
		await openUploadedFile(batch, successful);
	};

	const cancelReplacements = (): void => {
		const batch = uploadBatch;
		if (replaceActive.current || !batch) return;
		const successful = successfulUploads(batch.items);
		const batchId = batch.id;
		setUploadBatch((current) => {
			if (!current || current.id !== batchId) return current;
			return {
				...current,
				items: current.items.map((item) =>
					item.status === "conflict"
						? { ...item, status: "cancelled", message: "existing file kept" }
						: item,
				),
			};
		});
		uploadActive.current = false;
		void openUploadedFile(batch, successful);
	};

	const startUpload = (files: File[]): void => {
		if (uploadActive.current) {
			setDropError("Finish the current upload before dropping more files.");
			return;
		}
		if (!selectedSessionId) {
			setDropError("Select a session before uploading files.");
			return;
		}
		const oversized = files.find((file) => file.size > MAX_UPLOAD_BYTES);
		if (oversized) {
			setDropError(`${oversized.name} is larger than ${MAX_UPLOAD_BYTES / (1024 * 1024)} MiB.`);
			return;
		}
		const total = files.reduce((sum, file) => sum + file.size, 0);
		if (total > MAX_UPLOAD_BATCH_BYTES) {
			setDropError("The dropped files are larger than 100 MiB in total. Drop fewer files at once.");
			return;
		}

		const batch: UploadBatch = {
			id: ++uploadId.current,
			sessionId: selectedSessionId,
			items: files.map((file, index) => ({
				id: `${uploadId.current}:${index}`,
				file,
				name: file.name,
				status: "uploading",
			})),
		};
		uploadActive.current = true;
		setDropError(null);
		setUploadBatch(batch);
		void runUploadBatch(batch).catch((error) => {
			uploadActive.current = false;
			setDropError(uploadErrorMessage(error));
			setUploadBatch((current) => {
				if (!current || current.id !== batch.id) return current;
				return {
					...current,
					items: current.items.map((item) =>
						item.status === "uploading"
							? { ...item, status: "failed", message: uploadErrorMessage(error) }
							: item,
					),
				};
			});
		});
	};

	const handleDragEnter = (event: ReactDragEvent<HTMLDivElement>): void => {
		if (!carriesFiles(event.dataTransfer)) return;
		event.preventDefault();
		dragDepth.current += 1;
		setDropActive(true);
	};

	const handleDragOver = (event: ReactDragEvent<HTMLDivElement>): void => {
		if (!carriesFiles(event.dataTransfer)) return;
		event.preventDefault();
		event.dataTransfer.dropEffect = "copy";
	};

	const handleDragLeave = (event: ReactDragEvent<HTMLDivElement>): void => {
		if (!carriesFiles(event.dataTransfer)) return;
		event.preventDefault();
		dragDepth.current = Math.max(0, dragDepth.current - 1);
		if (dragDepth.current === 0) setDropActive(false);
	};

	const handleDrop = (event: ReactDragEvent<HTMLDivElement>): void => {
		event.preventDefault();
		dragDepth.current = 0;
		setDropActive(false);
		setDropError(null);
		if (droppedDirectory(event.dataTransfer)) {
			setDropError("Folders are not supported. Drop files only.");
			return;
		}
		const files = Array.from(event.dataTransfer.files);
		if (files.length === 0) {
			setDropError("No files were found in the drop.");
			return;
		}
		startUpload(files);
	};
	useEffect(() => {
		setTreeHeight((current) => clampTreeHeight(Math.min(current, maxTreeHeight())));
	}, [maxTreeHeight]);
	useEffect(() => {
		try {
			localStorage.setItem(TREE_HEIGHT_STORAGE_KEY, String(treeHeight));
		} catch {
			// Remembering the split is optional.
		}
	}, [treeHeight]);

	/* A live reload must not throw away the reader's position for that path. */
	const scrollRef = useRef<HTMLDivElement>(null);
	const scrollTops = useRef(new Map<string, number>());
	// A layout effect, so that it runs before the viewer goes to the line a link named.
	useLayoutEffect(() => {
		const element = scrollRef.current;
		if (!element) return;
		element.scrollTop = selectedPath ? (scrollTops.current.get(selectedPath) ?? 0) : 0;
	}, [selectedPath]);

	const [showUpdated, setShowUpdated] = useState(false);
	const lastAcknowledged = useRef<string | null>(null);
	useEffect(() => {
		const mark = selectedPath && updatedAt !== undefined ? `${selectedPath}:${updatedAt}` : null;
		if (mark === null || mark === lastAcknowledged.current) {
			setShowUpdated(false);
			return;
		}
		lastAcknowledged.current = mark;
		setShowUpdated(true);
		const timer = setTimeout(() => setShowUpdated(false), 3_000);
		return () => clearTimeout(timer);
	}, [updatedAt, selectedPath]);

	const conflictItems = uploadBatch?.items.filter((item) => item.status === "conflict") ?? [];
	const edited = editedLabel(updatedAt);

	return (
		<>
			<aside
				className="chat-file-panel chat-shell__pane file-panel"
				data-pane-motion={motion}
				aria-label="Files pane"
			>
				<PaneHeader
					title="Files"
					onClose={onClose}
					actions={
						<Tooltip content="Refresh all expanded folders" delay={200}>
							<button
								type="button"
								className="icon-btn"
								aria-label="Refresh all expanded folders"
								onClick={() => void refreshExpanded()}
							>
								<RefreshGlyph />
							</button>
						</Tooltip>
					}
				/>

				{rootsError ? <p className="file-panel__error">{rootsError}</p> : null}

				<div
					ref={bodyRef}
					data-has-selection={Boolean(selectedPath)}
					className="file-panel__body"
					onDragEnter={handleDragEnter}
					onDragOver={handleDragOver}
					onDragLeave={handleDragLeave}
					onDrop={handleDrop}
				>
					{uploadBatch ? <UploadStatusList batch={uploadBatch} /> : null}
					{dropError ? <p className="file-panel__upload-error">{dropError}</p> : null}
					{dropActive ? (
						<div className="file-panel__drop-overlay">Drop files to upload to the repository</div>
					) : null}
					<nav
						className="file-panel__tree"
						style={selectedPath ? { height: treeHeight, flexBasis: treeHeight } : undefined}
						aria-label="Session files"
					>
						<PaneToolbar
							input={{
								placeholder: "Filter files",
								value: filter,
								onChange: (event) => setFilter(event.target.value),
								onKeyDown: (event) => {
									if (event.key === "Escape" && filter) {
										event.preventDefault();
										setFilter("");
									}
								},
							}}
						/>
						{filter ? (
							<>
								{fileSearch.error || fileSearch.loading || fileSearch.paths.length === 0 ? (
									<p className="file-tree__empty">
										{fileSearch.error ||
											(fileSearch.loading ? "Searching files…" : "No files match")}
									</p>
								) : null}
								{fileSearch.paths.map((path) => (
									<button
										key={path}
										type="button"
										className="pane-row file-tree__row"
										onClick={() => void openFile(`${searchRoot?.replace(/\/$/u, "")}/${path}`)}
									>
										{path}
									</button>
								))}
							</>
						) : (
							roots.map((root) => <FileTree key={root.path} root={root} named={roots.length > 1} />)
						)}
					</nav>
					<div
						className="pane-split"
						data-active={resizing || undefined}
						role="separator"
						aria-label="Resize file browser"
						aria-orientation="horizontal"
						aria-valuemin={MIN_TREE_HEIGHT}
						aria-valuemax={maxTreeHeight()}
						aria-valuenow={treeHeight}
						tabIndex={0}
						onKeyDown={resizeWithKeyboard}
						onPointerDown={beginResize}
						onPointerMove={moveResize}
						onPointerUp={endResize}
						onPointerCancel={endResize}
						onLostPointerCapture={endResize}
					/>

					{selectedPath ? (
						<FileHeader
							path={selectedPath}
							label={
								activeRoot && selectedPath.startsWith(`${activeRoot}/`)
									? selectedPath.slice(activeRoot.length + 1)
									: selectedPath
							}
							content={content}
						>
							{edited ? <span className="file-panel__file-edited">{edited}</span> : null}
							{showUpdated ? <span className="file-panel__file-updated">Updated</span> : null}
						</FileHeader>
					) : null}
					<div
						ref={scrollRef}
						onScroll={(event) => {
							if (selectedPath) scrollTops.current.set(selectedPath, event.currentTarget.scrollTop);
						}}
						className="pane-well file-panel__viewer"
					>
						<FileViewer
							content={content}
							error={error}
							loading={Boolean(selectedPath) && !content}
							status={fileStatus}
							root={activeRoot}
							jump={jump}
						/>
					</div>
				</div>
			</aside>
			{conflictItems.length > 0 ? (
				<UploadConflictDialog
					items={conflictItems}
					busy={replaceBusy}
					onConfirm={() => void confirmReplacements()}
					onClose={cancelReplacements}
				/>
			) : null}
		</>
	);
}
