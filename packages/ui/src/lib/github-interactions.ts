import { type GitHubDetails, type GitHubRef, gitHubRefUrl, parseGitHubRef } from "@mica/protocol";
import type { DragEvent } from "react";
import { useEffect } from "react";
import { create } from "zustand";
import { useStore } from "../store";
import { showError } from "./notice.ts";
import { pollWhileVisible } from "./useFileFreshness.ts";

/** Nothing tells us when a pull request changes on GitHub, so ask while someone is looking. */
const GITHUB_POLL_MS = 60_000;

export const useGitHubDetails = create<{
	items: Record<string, GitHubDetails>;
	drag: string | null;
	refresh: number;
}>(() => ({ items: {}, drag: null, refresh: 0 }));
export const ciFails = (item?: GitHubDetails) =>
	item?.checks?.some((check) => check.bucket === "fail") ?? false;
export function githubGroup(item: GitHubDetails) {
	if (item.kind !== "pull") return;
	if (item.state === "merged") return "Merged";
	if (item.state === "closed") return;
	if (ciFails(item)) return "CI failing";
	if (
		item.state === "open" &&
		item.review?.state === "approved" &&
		!item.review.unresolved &&
		!item.checks?.some(({ bucket }) => bucket === "pending" || bucket === "cancel")
	)
		return "Ready to merge";
	return "Waiting on review";
}

export function useLoadGitHubDetails() {
	const client = useStore((state) => state.client);
	const status = useStore((state) => state.status);
	const sessions = useStore((state) => state.sessions);
	const connectionRevision = useStore((state) => state.connectionRevision);
	const refresh = useGitHubDetails((state) => state.refresh);
	const key = JSON.stringify(
		[
			...new Set(
				sessions
					.filter((s) => s.experience !== "chat")
					.flatMap((s) => (s.githubLinks ?? []).map(gitHubRefUrl)),
			),
		].sort(),
	);
	// biome-ignore lint/correctness/useExhaustiveDependencies: another server has other pull requests.
	useEffect(() => {
		useGitHubDetails.setState({ items: {} });
	}, [client]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a reconnect and `refresh` ask again.
	useEffect(() => {
		if (!client || status !== "open") return;
		let current = true;
		const urls: string[] = JSON.parse(key);
		const refs = urls.map((url) => parseGitHubRef(url)!);
		useGitHubDetails.setState(({ items }) => ({
			items: Object.fromEntries(Object.entries(items).filter(([url]) => urls.includes(url))),
		}));
		const load = () => {
			for (let start = 0; start < refs.length; start += 30)
				void client
					.send<{ details: (GitHubDetails | null)[] }>({
						command: "githubDetails",
						refs: refs.slice(start, start + 30),
					})
					.then(({ details }) => {
						if (!current) return;
						// One that could not be read now keeps what it showed before.
						const loaded = details.flatMap((item) => (item ? [[gitHubRefUrl(item), item]] : []));
						useGitHubDetails.setState(({ items }) => ({
							items: { ...items, ...Object.fromEntries(loaded) },
						}));
					})
					.catch(() => undefined);
		};
		load();
		const stop = pollWhileVisible(load, GITHUB_POLL_MS);
		return () => {
			current = false;
			stop();
		};
	}, [client, connectionRevision, status, refresh, key]);
}

export function actionPrompt(ref: GitHubRef, action: "ci" | "review") {
	const label = `${ref.owner}/${ref.repo}#${ref.number}`;
	return action === "ci"
		? `CI is failing on ${label}. Read the failed logs with github_pr, fix the cause and push.`
		: `Address the review on ${label}: read the reviews and unresolved review threads with github_pr, make the requested changes and push.`;
}

export function githubError(error: unknown) {
	showError(error instanceof Error ? error.message : String(error));
}

export async function runGitHubAction(ref: GitHubRef, sessionId: string, action: "ci" | "review") {
	const { client, pending, activity, timelines, githubWatches, followUp, sendPrompt } =
		useStore.getState();
	if (!client) return;
	const text = actionPrompt(ref, action);
	if (pending[sessionId] || activity[sessionId] || timelines[sessionId]?.streaming)
		await followUp(text, [], [], sessionId);
	else await sendPrompt(text, [], sessionId);
	const url = gitHubRefUrl(ref);
	if (!githubWatches[sessionId]?.some((watch) => watch.url === url && watch.status === "pending")) {
		const before = useStore.getState().githubWatches[sessionId];
		const { watches } = await client.send<{ watches: NonNullable<typeof before> }>({
			command: "githubStartWatch",
			sessionId,
			url,
		});
		useStore.setState((state) =>
			state.client === client && state.githubWatches[sessionId] === before
				? { githubWatches: { ...state.githubWatches, [sessionId]: watches } }
				: state,
		);
	}
}

export async function updateGitHubLink(sessionId: string, ref: GitHubRef, attach: boolean) {
	const { client, connectionRevision, sessions } = useStore.getState();
	if (!client) throw new Error("Not connected");
	const before = sessions.find((s) => s.id === sessionId)?.githubLinks;
	const { links } = await client.send<{ links: GitHubRef[] }>(
		attach
			? { command: "githubAttach", sessionId, url: gitHubRefUrl(ref) }
			: { command: "githubDetach", sessionId, ref },
	);
	const current = useStore.getState();
	if (current.client !== client || current.connectionRevision !== connectionRevision) return;
	if (current.sessions.find((s) => s.id === sessionId)?.githubLinks === before)
		current.setGitHubLinks(sessionId, links);
}

const DRAG_TYPE = "application/x-mica-github-ref";
export function parseGitHubDrop(data: Pick<DataTransfer, "getData">) {
	for (const type of [DRAG_TYPE, "text/uri-list", "text/plain"]) {
		for (const line of data.getData(type).split(/\r?\n/)) {
			const ref = parseGitHubRef(line.trim());
			if (ref) return ref;
		}
	}
}
export function startGitHubDrag(event: DragEvent, ref: GitHubRef, tone: string) {
	event.dataTransfer.setData(DRAG_TYPE, gitHubRefUrl(ref));
	event.dataTransfer.setData("text/uri-list", gitHubRefUrl(ref));
	event.dataTransfer.effectAllowed = "link";
	useGitHubDetails.setState({ drag: tone });
}
export function githubDropTarget(sessionId: string) {
	return {
		"data-github-drop": true,
		onDragOver(event: DragEvent<HTMLElement>) {
			if (
				![DRAG_TYPE, "text/uri-list", "text/plain"].some((type) =>
					event.dataTransfer.types.includes(type),
				)
			)
				return;
			event.preventDefault();
			event.dataTransfer.dropEffect = "link";
			event.currentTarget.dataset.githubOver = "true";
		},
		onDragLeave(event: DragEvent<HTMLElement>) {
			if (!event.currentTarget.contains(event.relatedTarget as Node | null))
				delete event.currentTarget.dataset.githubOver;
		},
		onDrop(event: DragEvent<HTMLElement>) {
			delete event.currentTarget.dataset.githubOver;
			useGitHubDetails.setState({ drag: null });
			const ref = parseGitHubDrop(event.dataTransfer);
			if (!ref) return;
			event.preventDefault();
			event.stopPropagation();
			void updateGitHubLink(sessionId, ref, true).catch(githubError);
		},
	};
}
