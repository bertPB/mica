import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";

export function attachedImagesExtension(): InlineExtension {
	return {
		name: "mica-attached-images",
		hidden: true,
		factory(pi) {
			pi.on("context", async (event, ctx) => {
				const sessionFile = ctx.sessionManager.getSessionFile();
				if (!sessionFile) return;
				const directory = join(sessionFile.replace(/\.jsonl$/, ""), "local", "attachments");
				let changed = false;
				const messages = [...event.messages];
				for (const [index, message] of event.messages.entries()) {
					if (message.role !== "user" || !Array.isArray(message.content)) continue;
					const content: typeof message.content = [];
					let added = false;
					for (const part of message.content) {
						content.push(part);
						if (part.type !== "image") continue;
						const extension = {
							"image/avif": "avif",
							"image/png": "png",
							"image/jpeg": "jpg",
							"image/jpg": "jpg",
							"image/gif": "gif",
							"image/webp": "webp",
						}[part.mimeType];
						if (!extension) continue;
						try {
							const bytes = Buffer.from(part.data, "base64");
							const path = join(
								directory,
								`${createHash("sha256").update(bytes).digest("hex")}.${extension}`,
							);
							await mkdir(directory, { recursive: true, mode: 0o700 });
							try {
								await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
							} catch (error) {
								if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
							}
							content.push({ type: "text", text: `Attached image saved at: ${path}` });
							added = true;
						} catch {
							// Saving is best-effort; the original image still reaches the model.
						}
					}
					if (!added) continue;
					changed = true;
					messages[index] = { ...message, content };
				}
				return changed ? { messages } : undefined;
			});
		},
	};
}
