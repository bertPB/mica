import type { SearchFilesResult } from "@mica/protocol";
import { useEffect, useState } from "react";
import { useStore } from "../store.ts";

export function useFileSearch(cwd: string | undefined, query: string | null) {
	const client = useStore((state) => state.client);
	const [result, setResult] = useState({ paths: [] as string[], error: "", loading: false });
	useEffect(() => {
		setResult({ paths: [], error: "", loading: query !== null });
		if (!cwd || query === null || !client) return;
		let active = true;
		const timer = window.setTimeout(() => {
			void client.send<SearchFilesResult>({ command: "searchFiles", cwd, query }).then(
				(value) => {
					if (active) setResult({ paths: value.paths, error: "", loading: false });
				},
				(error: unknown) => {
					if (active) {
						const message = error instanceof Error ? error.message : String(error);
						setResult({ paths: [], error: message, loading: false });
					}
				},
			);
		}, 100);
		return () => {
			active = false;
			window.clearTimeout(timer);
		};
	}, [client, cwd, query]);
	return result;
}
