import type { FileContent, FileStat } from "@mica/protocol";
import { useEffect, useState } from "react";
import { useStore } from "../store.ts";
import { FILE_POLL_MS, hasChanged } from "./file-freshness.ts";
import { fileFailure } from "./files-store.ts";
import { pollWhileVisible } from "./useFileFreshness.ts";

/**
 * One file kept up to date while it is on screen, apart from what the Files pane has open.
 *
 * Polled, because `project.changed` says nothing when the coordinator writes a file or when
 * a thread writes one in the middle of a turn. Mount it per path, with a `key`.
 */
export function useFileContent(
	sessionId: string,
	path: string,
): { content?: FileContent; error?: string } {
	const client = useStore((state) => state.client);
	const connected = useStore((state) => state.status === "open");
	const [read, setRead] = useState<{ content?: FileContent; error?: string }>({});
	useEffect(() => {
		if (!client || !connected) return;
		let current = true;
		let busy = false;
		let held: FileContent | undefined;
		const refresh = async (): Promise<void> => {
			if (busy) return;
			busy = true;
			try {
				if (held) {
					const latest = await client.send<FileStat>({ command: "statFile", sessionId, path });
					if (!hasChanged(held, latest)) return;
				}
				held = await client.send<FileContent>({ command: "readFile", sessionId, path });
				if (current) setRead({ content: held });
			} catch (cause) {
				held = undefined;
				if (current) setRead({ error: fileFailure(cause) });
			} finally {
				busy = false;
			}
		};
		void refresh();
		const stop = pollWhileVisible(() => void refresh(), FILE_POLL_MS);
		return () => {
			current = false;
			stop();
		};
	}, [client, connected, sessionId, path]);
	return read;
}
