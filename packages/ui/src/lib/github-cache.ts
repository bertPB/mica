import { type GitHubRef, type GitHubSummary, gitHubRefUrl } from "@mica/protocol";

export function createGitHubSummaryCache(load: (refs: GitHubRef[]) => Promise<GitHubSummary[]>) {
	const entries = new Map<string, Promise<GitHubSummary | undefined>>();
	let pending: { ref: GitHubRef; resolve: (summary: GitHubSummary | undefined) => void }[] = [];
	return (ref: GitHubRef) => {
		const key = gitHubRefUrl(ref);
		const cached = entries.get(key);
		if (cached) return cached;
		const entry = new Promise<GitHubSummary | undefined>((resolve) => {
			pending.push({ ref, resolve });
			if (pending.length !== 1) return;
			queueMicrotask(async () => {
				const batch = pending;
				pending = [];
				for (let offset = 0; offset < batch.length; offset += 20) {
					const group = batch.slice(offset, offset + 20);
					const summaries = await load(group.map(({ ref }) => ref)).catch(() => undefined);
					const byKey = new Map(summaries?.map((summary) => [gitHubRefUrl(summary), summary]));
					for (const { ref, resolve } of group) {
						const key = gitHubRefUrl(ref);
						entries.delete(key);
						resolve(byKey.get(key));
					}
				}
			});
		});
		entries.set(key, entry);
		return entry;
	};
}
