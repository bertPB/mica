import type { ClipboardEvent, DragEvent } from "react";
import { useCallback, useRef, useState } from "react";
import {
	type Attachment,
	imageSlotsLeft,
	isDataFile,
	isPdfFile,
	rejectReason,
} from "../../lib/composer.ts";
import { DismissGlyph, FileGlyph } from "../icons.tsx";
import { ZoomableImage } from "../ZoomableImage.tsx";
import type { PickerTarget } from "./types.ts";

function readWithProgress(
	file: File,
	as: "dataUrl" | "text",
	onProgress: (fraction: number) => void,
): Promise<string> {
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const reader = new FileReader();
	reader.onprogress = (event) => {
		if (event.lengthComputable && event.total > 0) onProgress(event.loaded / event.total);
	};
	reader.onerror = () => reject(reader.error ?? new Error("Could not read that file."));
	reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
	if (as === "text") reader.readAsText(file);
	else reader.readAsDataURL(file);
	return promise;
}

function newId(): string {
	return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
}

type AttachmentHandlingOptions = {
	openPicker: PickerTarget | null;
};

export function useAttachmentHandling({ openPicker }: AttachmentHandlingOptions) {
	const [attachments, setAttachments] = useState<Attachment[]>([]);
	const [incoming, setIncoming] = useState(0);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const dragDepth = useRef(0);
	const attachEpoch = useRef(0);
	const attachmentRevision = useRef(0);
	const markAttachmentChange = useCallback((): void => {
		attachmentRevision.current += 1;
	}, []);

	const patchAttachment = useCallback(
		(id: string, changes: Partial<Attachment>): void => {
			markAttachmentChange();
			setAttachments((held) =>
				held.map((entry) => (entry.id === id ? { ...entry, ...changes } : entry)),
			);
		},
		[markAttachmentChange],
	);

	const addFiles = useCallback(
		(files: readonly File[]): void => {
			if (files.length === 0) return;
			const epoch = attachEpoch.current;
			let slots = imageSlotsLeft(attachments);
			const added: Attachment[] = [];
			const reads: (() => void)[] = [];
			for (const file of files) {
				const id = newId();
				const name = file.name || "attachment";
				const type = file.type.toLowerCase();
				const reason = rejectReason(file, slots);
				const kind = type.startsWith("image/") ? "image" : "file";
				if (reason !== undefined) {
					added.push({ id, kind, name, error: reason });
					continue;
				}
				added.push({ id, kind, name, progress: 0 });
				if (kind === "image") {
					slots -= 1;
					reads.push(() => {
						void readWithProgress(file, "dataUrl", (fraction) => {
							if (epoch === attachEpoch.current) patchAttachment(id, { progress: fraction });
						})
							.then((url) => {
								if (epoch !== attachEpoch.current) return;
								const comma = url.indexOf(",");
								patchAttachment(id, {
									progress: undefined,
									thumb: url,
									image: {
										type: "image",
										mimeType: file.type.toLowerCase(),
										data: comma < 0 ? "" : url.slice(comma + 1),
									},
								});
							})
							.catch(() => {
								if (epoch === attachEpoch.current)
									patchAttachment(id, { progress: undefined, error: "unreadable" });
							});
					});
					continue;
				}
				if (isPdfFile(name, file.type) || isDataFile(name)) {
					const mimeType = isPdfFile(name, file.type) ? "application/pdf" : "text/plain";
					reads.push(() => {
						void readWithProgress(file, "dataUrl", (fraction) => {
							if (epoch === attachEpoch.current) patchAttachment(id, { progress: fraction });
						})
							.then((url) => {
								if (epoch !== attachEpoch.current) return;
								const comma = url.indexOf(",");
								patchAttachment(id, {
									progress: undefined,
									file: {
										name,
										mimeType,
										data: comma < 0 ? "" : url.slice(comma + 1),
									},
								});
							})
							.catch(() => {
								if (epoch === attachEpoch.current)
									patchAttachment(id, { progress: undefined, error: "unreadable" });
							});
					});
					continue;
				}
				reads.push(() => {
					void readWithProgress(file, "text", (fraction) => {
						if (epoch === attachEpoch.current) patchAttachment(id, { progress: fraction });
					})
						.then((text) => {
							if (epoch !== attachEpoch.current) return;
							patchAttachment(id, { progress: undefined, text });
						})
						.catch(() => {
							if (epoch === attachEpoch.current)
								patchAttachment(id, { progress: undefined, error: "unreadable" });
						});
				});
			}
			markAttachmentChange();
			setAttachments((held) => [...held, ...added]);
			for (const read of reads) read();
		},
		[attachments, markAttachmentChange, patchAttachment],
	);

	const handlePaste = useCallback(
		(event: ClipboardEvent<HTMLTextAreaElement>): void => {
			if (openPicker !== null) return;
			const files = Array.from(event.clipboardData.items)
				.filter((item) => item.kind === "file")
				.map((item) => item.getAsFile())
				.filter((file): file is File => file !== null);
			if (files.length > 0) {
				event.preventDefault();
				addFiles(files);
			}
		},
		[addFiles, openPicker],
	);

	const handleDragEnter = useCallback((event: DragEvent<HTMLDivElement>): void => {
		if (!Array.from(event.dataTransfer.types).includes("Files")) return;
		event.preventDefault();
		dragDepth.current += 1;
		const count = Array.from(event.dataTransfer.items).filter(
			(item) => item.kind === "file",
		).length;
		setIncoming(count > 0 ? count : 1);
	}, []);
	const handleDragLeave = useCallback((): void => {
		dragDepth.current = Math.max(0, dragDepth.current - 1);
		if (dragDepth.current === 0) setIncoming(0);
	}, []);
	const handleDrop = useCallback(
		(event: DragEvent<HTMLDivElement>): void => {
			if (!Array.from(event.dataTransfer.types).includes("Files")) return;
			event.preventDefault();
			dragDepth.current = 0;
			setIncoming(0);
			addFiles(Array.from(event.dataTransfer.files));
		},
		[addFiles],
	);

	const removeAttachment = useCallback(
		(id: string): void => {
			markAttachmentChange();
			setAttachments((held) => held.filter((other) => other.id !== id));
		},
		[markAttachmentChange],
	);
	const clearAttachments = useCallback((): void => {
		markAttachmentChange();
		setAttachments([]);
	}, [markAttachmentChange]);
	const restoreAttachments = useCallback(
		(snapshot: readonly Attachment[], expectedRevision?: number): boolean => {
			if (expectedRevision !== undefined && attachmentRevision.current !== expectedRevision)
				return false;
			attachmentRevision.current += 1;
			setAttachments([...snapshot]);
			return true;
		},
		[],
	);
	const getAttachmentRevision = useCallback((): number => attachmentRevision.current, []);
	const bumpEpoch = useCallback((): void => {
		attachEpoch.current += 1;
	}, []);

	return {
		attachments,
		incoming,
		fileInputRef,
		addFiles,
		handlePaste,
		handleDragEnter,
		handleDragLeave,
		handleDrop,
		removeAttachment,
		clearAttachments,
		getAttachmentRevision,
		restoreAttachments,
		bumpEpoch,
	};
}

type AttachmentStripProps = {
	attachments: readonly Attachment[];
	incoming: number;
	onRemove: (id: string) => void;
};

export function AttachmentStrip({ attachments, incoming, onRemove }: AttachmentStripProps) {
	if (attachments.length === 0 && incoming === 0) return null;
	return (
		<ul className="session-composer__strip" aria-label="Attachments">
			{attachments.map((entry) => (
				<li
					key={entry.id}
					className="session-composer__chip"
					data-state={
						entry.error !== undefined
							? "rejected"
							: entry.progress !== undefined
								? "reading"
								: "ready"
					}
					data-thumb={entry.thumb !== undefined}
				>
					{entry.thumb !== undefined ? (
						<ZoomableImage src={entry.thumb} alt={entry.name}>
							<img className="session-composer__chip-thumb" src={entry.thumb} alt="" />
							<span className="session-composer__chip-name">{entry.name}</span>
						</ZoomableImage>
					) : (
						<>
							<span className="session-composer__chip-icon">
								<FileGlyph />
							</span>
							<span className="session-composer__chip-name">{entry.name}</span>
						</>
					)}
					{entry.error !== undefined ? (
						<span className="session-composer__chip-reason">{entry.error}</span>
					) : null}
					<button
						type="button"
						className="session-composer__chip-remove"
						onClick={() => onRemove(entry.id)}
						aria-label={`Remove ${entry.name}`}
					>
						<DismissGlyph />
					</button>
					{entry.progress !== undefined ? (
						<span
							className="session-composer__chip-progress"
							style={{ transform: `scaleX(${Math.min(1, Math.max(0, entry.progress))})` }}
							aria-hidden="true"
						/>
					) : null}
				</li>
			))}
			{incoming > 0 ? (
				<li className="session-composer__chip session-composer__chip--incoming">
					{incoming} file{incoming === 1 ? "" : "s"}
				</li>
			) : null}
		</ul>
	);
}
