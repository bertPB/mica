/**
 * Flags for looking at states that are normally too brief to see.
 *
 * Read once from the query string, because a loading state that only exists for two
 * hundred milliseconds cannot be judged by opening the app and blinking. `?loading`
 * holds the transcript loader open. It is not reachable without typing it into the
 * address bar.
 */
const flag =
	typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("loading");

/** Hold the transcript's own loading state open. */
export const forceLoadingTranscript = flag !== null;

/**
 * `?trace` writes the transcript's structural changes to the console: page commits
 * with the ids they add and drop, resets, resyncs, load-state flips, and in the view
 * every row that mounts, unmounts or animates in. For a rewrite that lasts a second
 * and cannot be reproduced on demand elsewhere, this is what says which one it was.
 */
export const traceTranscript =
	typeof window !== "undefined" && new URLSearchParams(window.location.search).has("trace");

export function trace(event: string, fields: Record<string, unknown> = {}): void {
	if (!traceTranscript) return;
	const flat = Object.fromEntries(
		Object.entries(fields).map(([key, value]) => [
			key,
			Array.isArray(value) ? value.join(",") : value,
		]),
	);
	console.info(
		`[mica:trace] ${event} ${JSON.stringify({ t: Math.round(performance.now()), ...flat })}`,
	);
}
