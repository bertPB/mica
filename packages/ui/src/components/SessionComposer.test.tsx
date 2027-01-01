import { describe, expect, test } from "bun:test";
import type { ModelInfo } from "@mica/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { missingProvider } from "../lib/models.ts";
import { emptyTimeline } from "../lib/timeline.ts";
import { SessionComposer } from "./SessionComposer.tsx";

const MODEL: ModelInfo = { provider: "openai", id: "gpt", thinkingLevels: [] };

function sendMarkup(pending = false, planMode?: "none" | "plan"): string {
	return renderToStaticMarkup(
		<SessionComposer
			mode="session"
			sessionId="session-1"
			timeline={emptyTimeline()}
			pending={pending}
			queued={[]}
			onSend={() => undefined}
			onAbort={() => undefined}
			onSteer={() => undefined}
			onFollowUp={() => undefined}
			models={[MODEL]}
			modelLoadState="ready"
			modelSwitching={false}
			onLoadModels={() => undefined}
			onOpenProviders={() => undefined}
			onPickModel={() => undefined}
			{...(planMode !== undefined ? { planMode, onTogglePlanMode: () => undefined } : {})}
		/>,
	);
}

function startMarkup(modelLoadState: "loading" | "ready" = "ready"): string {
	return renderToStaticMarkup(
		<SessionComposer
			mode="new"
			onStart={() => undefined}
			folder={{ label: "project", path: "/project" }}
			branch={{ label: "main", name: "main" }}
			folderItems={[]}
			folderBrowserPath="/"
			folderPathDraft=""
			branchItems={[]}
			onFolderOpen={() => undefined}
			onBranchOpen={() => undefined}
			onFolderNavigate={() => undefined}
			onFolderPathDraftChange={() => undefined}
			onFolderPathSubmit={() => undefined}
			onFolderChoose={() => undefined}
			onBranchSelect={() => undefined}
			folderLoading={false}
			folderError={null}
			branchLoading={false}
			branchError={null}
			models={[]}
			modelLoadState={modelLoadState}
			modelSwitching={false}
			onLoadModels={() => undefined}
			onOpenProviders={() => undefined}
			onPickModel={() => undefined}
		/>,
	);
}

describe("SessionComposer without a provider", () => {
	test("leads a new session to the providers once the list is known to be empty", () => {
		expect(startMarkup("loading")).not.toContain("Add provider");
		expect(startMarkup()).toContain("Add provider");
	});

	test("misses a provider only when the server could have it signed in", () => {
		const known = [{ id: "openai" }, { id: "deepseek" }];
		expect(missingProvider([], undefined, known)).toBeNull();
		expect(missingProvider([], "deepseek", known)).toBe("deepseek");
		expect(missingProvider([MODEL], "deepseek", known)).toBe("deepseek");
		expect(missingProvider([MODEL], "openai", known)).toBeUndefined();
		expect(missingProvider([MODEL], undefined, known)).toBeUndefined();
		// Registered by a Pi extension, which the server does not load.
		expect(missingProvider([], "acme", known)).toBeUndefined();
		expect(missingProvider([MODEL], "acme", known)).toBeUndefined();
	});
});

describe("SessionComposer action icons", () => {
	test("renders send and start as labelled SVG controls without text glyphs", () => {
		const send = sendMarkup();
		const start = startMarkup();

		expect(send).toContain('aria-label="Send"');
		expect(send).toContain('class="session-composer__action"');
		expect(send).toContain("<svg");
		expect(send).not.toContain(">Send</span>");
		expect(send).not.toContain("↑");

		expect(start).toContain('aria-label="Start"');
		expect(start).toContain("<svg");
		expect(start).not.toContain(">Start</span>");
	});

	test("keeps the pending sending label on the icon control", () => {
		const html = sendMarkup(true);

		expect(html).toContain('aria-label="Sending…"');
		expect(html).toContain("<svg");
		expect(html).not.toContain(">Sending…</span>");
	});

	test("marks the box and the control while planning", () => {
		const planning = sendMarkup(false, "plan");
		expect(planning).toContain('data-plan="true"');
		expect(planning).toMatch(/aria-pressed="true" aria-label="Plan mode"/);

		const idle = sendMarkup(false, "none");
		expect(idle).toContain('data-plan="false"');
		expect(idle).toMatch(/aria-pressed="false" aria-label="Plan mode"/);
	});
});
