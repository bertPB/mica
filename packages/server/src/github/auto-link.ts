import { type GitHubRef, parseGitHubRef, type SessionEvent } from "@mica/protocol";

const OPENS_PULL_REQUEST = /\bgh\s+pr\s+create\b/;
const PULL_REQUEST_URL = /https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/pull\/[1-9][0-9]*/;

/**
 * Link the pull request a session's agent opens.
 *
 * Read off `gh pr create`, whose output is the new pull request's URL, rather than
 * off the chat: an agent mentions plenty of pull requests it did not open. A failed
 * create still links, because the one failure that prints a URL is "a pull request
 * for this branch already exists", and that one is this session's work too.
 */
export function pullRequestLinker(
	link: (sessionId: string, ref: GitHubRef) => Promise<unknown>,
): (sessionId: string, event: SessionEvent) => void {
	const creating = new Set<string>();
	return (sessionId, event) => {
		if (event.type === "tool.start") {
			const command = event.arguments.command;
			if (
				event.toolName === "bash" &&
				typeof command === "string" &&
				OPENS_PULL_REQUEST.test(command)
			)
				creating.add(`${sessionId}\0${event.toolCallId}`);
			return;
		}
		if (event.type !== "tool.end" || !creating.delete(`${sessionId}\0${event.toolCallId}`)) return;
		const url = event.output?.match(PULL_REQUEST_URL)?.[0];
		const ref = url ? parseGitHubRef(url) : undefined;
		// A Chat session or a full link list refuses; neither is worth surfacing here.
		if (ref) void link(sessionId, ref).catch(() => undefined);
	};
}
