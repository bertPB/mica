import type { ArtifactDocument } from "@mica/protocol";

const tidy = (text: string) =>
	text
		.replace(/[<>:"/\\|?*\p{Cc}]/gu, " ")
		.replace(/\p{Cf}/gu, "")
		.replace(/\s+/g, " ")
		.trim();

export function artifactFileName({ manifest, version, variations }: ArtifactDocument, index = 0) {
	// Windows refuses names over 255 characters.
	const title = Array.from(tidy(manifest.title)).slice(0, 80).join("").trim();
	const variation = variations.length > 1 ? tidy(variations[index]?.name ?? "") : "";
	const name = `${title || manifest.id} v${version}${variation && ` ${variation}`}.html`;
	// Windows reads `CON.anything` as the device, and Unix hides a name that starts with a dot.
	return /^(?:\.|(?:con|prn|aux|nul|com\d|lpt\d)\s*\.)/i.test(name) ? `_${name}` : name;
}

export function downloadArtifact(document: ArtifactDocument, index: number): void {
	const variation = document.variations[index];
	if (!variation) return;
	const url = URL.createObjectURL(new Blob([variation.document], { type: "text/html" }));
	const link = window.document.createElement("a");
	link.href = url;
	link.download = artifactFileName(document, index);
	link.click();
	// The browser can still be reading it, for example while it asks where to save the file.
	setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
