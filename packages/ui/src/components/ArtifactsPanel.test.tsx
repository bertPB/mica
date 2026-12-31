import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { EMPTY_ARTIFACTS, useArtifactsStore } from "../lib/artifacts-store.ts";
import { ArtifactResult } from "./ArtifactResult.tsx";
import { ArtifactsPanel } from "./ArtifactsPanel.tsx";

const manifest = {
	id: "mockup",
	title: "Mockup",
	type: "html" as const,
	versions: [{ version: 1, createdAt: 1, variations: [{ name: "A" }, { name: "B" }] }],
};
function renderPane(): string {
	const initial = useArtifactsStore.getInitialState();
	const saved = initial.bySession;
	initial.bySession = useArtifactsStore.getState().bySession;
	try {
		return renderToStaticMarkup(<ArtifactsPanel sessionId="root" connectionStatus="open" />);
	} finally {
		initial.bySession = saved;
	}
}
test("card stays compact and rendering history does not open a pane", () => {
	const token = useArtifactsStore.getState().openToken;
	const html = renderToStaticMarkup(
		<ArtifactResult
			details={{
				artifactId: "mockup",
				title: "Mockup",
				type: "html",
				version: 1,
				created: true,
				variations: [{ name: "A" }],
			}}
		/>,
	);
	expect(html).toContain("Mockup");
	expect(html).toContain("Version 1");
	expect(useArtifactsStore.getState().openToken).toBe(token);
});
test("pane renders selected variation in an isolated document and versions", () => {
	useArtifactsStore.setState({
		bySession: {
			root: {
				...EMPTY_ARTIFACTS,
				selected: { artifactId: "mockup", version: 1, variationIndex: 1 },
				document: {
					manifest,
					version: 1,
					variations: [
						{ name: "A", source: "first", document: "<p>first</p>" },
						{ name: "B", source: "second", document: "<p>second</p>" },
					],
				},
			},
		},
	});
	const html = renderPane();
	expect(html).toContain("&lt;p&gt;second&lt;/p&gt;");
	expect(html).not.toContain("allow-same-origin");
	expect(html).toContain("Latest");
	expect(html).toContain("Share");
	expect(html).toContain("Use this variation");
});
test("pane exposes load errors inline", () => {
	useArtifactsStore.setState({
		bySession: { root: { ...EMPTY_ARTIFACTS, error: "Artifact unavailable" } },
	});
	const html = renderPane();
	expect(html).toContain("Artifact unavailable");
	expect(html).toContain("Retry");
});
