/**
 * What a link in rendered Markdown means, and how it opens.
 *
 * Agents write these, so a link is untrusted: opening one only reads or navigates. The
 * server decides which files may be read.
 */
import { ArtifactIdSchema } from "@mica/protocol";
import { defaultUrlTransform } from "react-markdown";
import { create } from "zustand";
import { useStore } from "../store.ts";
import { joinPath, type LineRange, pathWithoutReadSelector } from "./file-links.ts";
import { useFilesStore } from "./files-store.ts";
import { showError } from "./notice.ts";
import { listProjectFiles } from "./project-actions.ts";
import { projectOf, threadsOf } from "./projects.ts";
import { parseSessionRoute } from "./route.ts";

export type LinkTarget =
	| { kind: "web" }
	| { kind: "artifact"; id: string; version: number; index: number }
	/** Drawn by `ArtifactLink`, which waits for the root it is read from. */
	| { kind: "local"; reference: string }
	| { kind: "session"; sessionId: string }
	| { kind: "thread"; threadId: string }
	| { kind: "path"; path: string; lines?: LineRange }
	| { kind: "unsupported" };

const UNSUPPORTED: LinkTarget = { kind: "unsupported" };

function artifactTarget(href: string): LinkTarget | null {
	try {
		const origin = globalThis.window?.location.origin;
		const base = origin && origin !== "null" ? origin : "https://mica.invalid/";
		const url = new URL(href, base);
		const explicit = /^[a-z][a-z\d+.-]*:|^[/\\]{2}/i.test(href.replace(/[\t\r\n]/g, "").trim());
		if (
			url.protocol !== "file:" &&
			url.origin !== origin &&
			(explicit || url.origin !== new URL(base).origin)
		)
			return null;
		const match = /(?:^|\/)artifacts\/([^/]+)\/v([1-9]\d*)\/(\d+)\.html$/.exec(url.pathname);
		const id = match?.[1];
		if (!id || !ArtifactIdSchema.safeParse(id).success) return null;
		const version = Number(match?.[2]);
		const index = Number(match?.[3]);
		return Number.isSafeInteger(version) && index < 8
			? { kind: "artifact", id, version, index }
			: null;
	} catch {
		return null;
	}
}

/** What follows the origin, when a web address is the app's own. */
function onOwnOrigin(href: string): string | undefined {
	if (!/^https?:/i.test(href) || !URL.canParse(href)) return undefined;
	const url = new URL(href);
	const own = [
		globalThis.window?.location.origin,
		useStore.getState().activeConnection?.serverUrl,
	].includes(url.origin);
	// The server also hands out pages of its own: the shared artifacts under /s/.
	return own && !/^\/s\/[\w-]{43}(?:\/|$)/.test(url.pathname)
		? url.pathname + url.search + url.hash
		: undefined;
}

function decode(text: string): string {
	try {
		return decodeURIComponent(text);
	} catch {
		return text;
	}
}

function pathTarget(href: string): LinkTarget {
	const [address = "", ...rest] = href.split("#");
	const written = decode(address);
	const path = pathWithoutReadSelector(written);
	if (!/[^/.]/.test(path)) return UNSUPPORTED;
	const match =
		/^L?(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i.exec(rest.join("#")) ??
		/^:(\d+)(?:-(\d+))?/.exec(written.slice(path.length));
	if (!match) return { kind: "path", path };
	const start = Number(match[1]);
	return { kind: "path", path, lines: { start, end: Math.max(start, Number(match[2] ?? start)) } };
}

export function parseLink(href: string): LinkTarget {
	const address = onOwnOrigin(href) ?? href;
	const artifact = artifactTarget(address);
	if (artifact) return artifact;
	const route = /^\/?(#\/s\/.+)$/.exec(address)?.[1];
	const sessionId = route && parseSessionRoute(route);
	if (sessionId) return { kind: "session", sessionId };
	const threadId = /^(?:\.?\/)?threads\/([\w-]+)$/.exec(address)?.[1];
	if (threadId) return { kind: "thread", threadId };
	if (/^local:\/\//i.test(address)) return { kind: "local", reference: decode(address) };
	if (/^file:\/\/\//i.test(address)) return pathTarget(address.slice("file://".length));
	// `C:\notes.md` and `notes.md:12` only look as if they had a scheme.
	const scheme =
		/^[a-z][a-z\d+.-]*:/i.test(address) &&
		!/^[a-z]:(?:[\\/]|%5C)/i.test(address) &&
		!/^[^:/]+:\d[\d:,+-]*$/.test(address);
	if (scheme || /^[\\/]{2}/.test(address))
		return defaultUrlTransform(address) ? { kind: "web" } : UNSUPPORTED;
	return pathTarget(address);
}

/** Waiting for the shell or the Project panel to act on. A new object is a new request. */
export const useLinkRequests = create<{
	session: { id: string } | null;
	projectFile: { path: string; name: string; lines?: LineRange } | null;
	artifact: Extract<LinkTarget, { kind: "artifact" }> | null;
}>(() => ({ session: null, projectFile: null, artifact: null }));

function openSession(id: string | undefined, missing: string): void {
	if (id && useStore.getState().sessions.some((session) => session.id === id))
		useLinkRequests.setState({ session: { id } });
	else showError(missing);
}

function openThread(threadId: string): void {
	const { projects } = useStore.getState();
	const thread = projects.flatMap(threadsOf).find(({ id }) => id === threadId);
	const archived = projects.flatMap((project) =>
		project.experience === "chat" ? [] : (project.archivedThreads?.[threadId] ?? []),
	)[0];
	openSession(
		// `list_threads` gives agents both ids, so the session's own is taken too.
		thread ? thread.sessionId : (archived ?? threadId),
		thread && !thread.sessionId
			? "This thread has not started yet."
			: "This thread no longer exists.",
	);
}

/**
 * The conversation a checkout belongs to: the newest, and an archived one only when all are.
 * A main checkout with several belongs to none of them in particular.
 */
function sessionInFolder(path: string): string | undefined {
	const { sessions, archivedSessionIds } = useStore.getState();
	const inFolder = sessions.filter(({ cwd, target }) => !target && cwd === path);
	if (inFolder.length > 1 && inFolder.some(({ repoRoot }) => repoRoot === path)) return undefined;
	const newest = inFolder.sort((a, b) => b.modifiedAt - a.modifiedAt);
	return (newest.find(({ id }) => !archivedSessionIds.includes(id)) ?? newest[0])?.id;
}

async function openPath(path: string, lines?: LineRange, folder?: string): Promise<void> {
	const { projects, sessions, selectedSessionId } = useStore.getState();
	const session = sessions.find(({ id }) => id === selectedSessionId);
	const project = projectOf(projects, selectedSessionId)?.project;
	const absolute = path.startsWith("/");

	if (!absolute && !folder && project && /^(?:\.\/)?(?:files|results)\//.test(path)) {
		// A repository can have a folder of that name too, so only a file that is there counts.
		const files = await listProjectFiles(project.id).catch(() => undefined);
		if (useStore.getState().selectedSessionId !== selectedSessionId) return;
		const [kind, ...rest] = path.replace(/^\.\//, "").split("/");
		const file = files?.[kind === "files" ? "uploads" : "results"].find(
			({ name }) => name === rest.join("/"),
		);
		if (file) {
			useLinkRequests.setState({ projectFile: { path: file.path, name: file.name, lines } });
			return;
		}
	}

	const base = folder ?? session?.cwd;
	const full = absolute || !base ? path : joinPath(base, path);
	const owner = lines ? undefined : sessionInFolder(full.replace(/\/+$/, ""));
	const held = /\/projects\/([^/]+)\/(?:files|results)\/(.+)$/.exec(full);
	// Without a session it is the project's own page that is open.
	if (owner) useLinkRequests.setState({ session: { id: owner } });
	else if (held?.[1] && held[2] && (!selectedSessionId || project?.id === held[1]))
		useLinkRequests.setState({ projectFile: { path: full, name: held[2], lines } });
	else if (session?.target)
		showError(`This file is on ${session.target.deviceName}, so it cannot be opened here.`);
	else if (!session || session.experience === "chat")
		showError("This file can only be opened from a Code conversation.");
	else await useFilesStore.getState().openFile(full, lines);
}

/** `folder` is where relative paths start, when that is not the conversation's checkout. */
export function openLink(
	target: Exclude<LinkTarget, { kind: "web" | "local" }>,
	folder?: string,
): void {
	switch (target.kind) {
		case "artifact":
			useLinkRequests.setState({ artifact: { ...target } });
			return;
		case "session":
			openSession(target.sessionId, "This conversation no longer exists.");
			return;
		case "thread":
			openThread(target.threadId);
			return;
		case "path":
			void openPath(target.path, target.lines, folder);
			return;
		case "unsupported":
			showError("Mica cannot open this link.");
	}
}
