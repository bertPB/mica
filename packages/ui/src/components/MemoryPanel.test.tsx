import { beforeEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { EMPTY_SESSION_MEMORY, useMemoryStore } from "../lib/memory-store.ts";
import { MemoryPanel } from "./MemoryPanel.tsx";

const SESSION = "memory-panel-session";

beforeEach(() => {
	useMemoryStore.setState({ bySession: {} });
});

function render(): string {
	// Zustand's server snapshot is the store's initial state, not its current state.
	const initialState = useMemoryStore.getInitialState();
	const initialBySession = initialState.bySession;
	initialState.bySession = useMemoryStore.getState().bySession;
	try {
		return renderToStaticMarkup(<MemoryPanel sessionId={SESSION} connectionStatus="open" />);
	} finally {
		initialState.bySession = initialBySession;
	}
}

describe("MemoryPanel loading", () => {
	test("offers browsing and search without turn gating", () => {
		const html = render();
		expect(html).toContain("Search by words or memory ID");
		expect(html).not.toContain("record memory");
		expect(html).not.toContain("waiting");
		expect(html).not.toContain('disabled=""');
	});

	test("says at the end of an incomplete list that older memories are left out", () => {
		useMemoryStore.setState({
			bySession: {
				[SESSION]: {
					...EMPTY_SESSION_MEMORY,
					result: {
						found: true,
						lookupMode: "list",
						resourceType: "memory",
						anchored: false,
						hits: [
							{
								id: "a",
								content: "Prefers bun",
								kind: "user",
								status: "current",
								match: "view",
								resourceType: "memory",
								sanitized: false,
							},
						],
						diagnostics: { truncated: true, limit: 10_000 },
					},
				},
			},
		});
		const html = render();
		expect(html).toContain("Older memories are not listed.");
		expect(html).not.toContain("Showing");
		expect(html.indexOf("Prefers bun")).toBeLessThan(html.indexOf("Older memories"));
	});
});
