import type { CSSProperties } from "react";
import { placeFacet, placeKind } from "../lib/places.ts";
import { useStore } from "../store.ts";
import { FolderMarkGlyph, PcMarkGlyph, ProjectMarkGlyph } from "./icons.tsx";

const GLYPHS = { project: ProjectMarkGlyph, folder: FolderMarkGlyph, pc: PcMarkGlyph };

/** The project, repository or PC something belongs to: its shape says which, its colour which one. */
export function PlaceMark({ placeKey, title }: { placeKey: string; title?: string }) {
	const facet = useStore((state) => placeFacet(state, placeKey));
	const Glyph = GLYPHS[placeKind(placeKey)];
	return (
		<span
			className="place-mark"
			title={title}
			style={{ "--place": `var(--facet-${facet})` } as CSSProperties}
		>
			<Glyph />
		</span>
	);
}
