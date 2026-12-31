import { useStore } from "../store.ts";

/** Shown as a toast. A project's page has no session, so what goes wrong there is held under "". */
export function showError(message: string): void {
	const id = useStore.getState().selectedSessionId ?? "";
	useStore.setState((state) => ({
		extensionNotices: {
			...state.extensionNotices,
			[id]: [
				...(state.extensionNotices[id] ?? []),
				{ id: crypto.randomUUID(), message, level: "error", at: Date.now() },
			],
		},
	}));
}
