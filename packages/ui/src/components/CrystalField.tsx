import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { crystalColour, growCrystals } from "../lib/crystals.ts";
import { usePhone } from "../lib/phone.ts";
import type { PlaceFacet } from "../lib/places.ts";

/** Typing turns the stage: one full walk through the shades takes this many edits. */
const EDITS_PER_TURN = 42;

let lastSeed = 7;

/** The crystals behind the new session page. They turn as the reader types in its parent. */
export function CrystalField({ place }: { place?: PlaceFacet }) {
	const layout = usePhone() ? "phone" : "desk";
	const [seed] = useState(() => {
		lastSeed += 31;
		return lastSeed;
	});
	const [size, setSize] = useState({ width: 0, height: 0 });
	const [edits, setEdits] = useState(0);
	const rootRef = useRef<HTMLDivElement>(null);

	useLayoutEffect(() => {
		const root = rootRef.current;
		if (!root) return;
		const measure = (): void => {
			const width = root.clientWidth;
			const height = root.clientHeight;
			// A phone's keyboard shortens the page. The field keeps its height and moves up with
			// the box instead of growing a different set of crystals.
			setSize((held) =>
				layout === "phone" && held.width === width && held.height > height
					? held
					: { width, height },
			);
		};
		measure();
		const resize = new ResizeObserver(measure);
		resize.observe(root);
		const turn = (): void => setEdits((count) => count + 1);
		const page = root.parentElement;
		page?.addEventListener("input", turn);
		return () => {
			resize.disconnect();
			page?.removeEventListener("input", turn);
		};
	}, [layout]);

	const crystals = useMemo(
		() => (size.width > 0 ? growCrystals(size.width, size.height, seed, layout) : []),
		[size, seed, layout],
	);

	return (
		<div ref={rootRef} className="crystal-field" aria-hidden="true">
			<svg width={size.width} height={size.height}>
				{crystals.map((crystal) => (
					<polygon
						key={crystal.points}
						points={crystal.points}
						style={{
							fill: crystalColour(crystal, edits / EDITS_PER_TURN, place),
							opacity: crystal.opacity,
						}}
					/>
				))}
			</svg>
		</div>
	);
}
