/**
 * How a file is described to the model.
 *
 * `read` and `glob` both list files, and a size or an age that reads one way in a
 * directory listing and another in a search result would be a small, constant
 * irritation. They are written once here instead.
 */

/** Rounded and relative, because the model needs to know how stale a file is, not when it was written. */
export function relativeAge(modifiedAt: number, now: number): string {
	const seconds = Math.max(0, Math.round((now - modifiedAt) / 1000));
	if (seconds < 90) return `${seconds}s ago`;
	const minutes = Math.round(seconds / 60);
	if (minutes < 90) return `${minutes}m ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 36) return `${hours}h ago`;
	return `${Math.round(hours / 24)}d ago`;
}

export function humanSize(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
	return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}
