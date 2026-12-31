import type { PlaceFacet } from "./places.ts";

/*
 * The field behind a new session: a slice of rock seen through a microscope. The stretched
 * cells come from a jittered grid cut into Voronoi polygons, tilted so they lie along one
 * seam, and they fade out in every direction from the box the user writes in.
 */

type Point = readonly [number, number];

export type Crystal = {
	/** An SVG `points` list. */
	points: string;
	opacity: number;
	/** Picks the mineral, 0 to 1. At 1 it is the plain ground between the coloured ones. */
	kind: number;
	/** Where in its mineral's shades the crystal starts, 0 to 1. */
	shade: number;
};

type Layout = {
	/** Grid step in pixels. */
	grain: number;
	/** Where the writing box and the coloured seam are centred, as a share of the height. */
	centre: number;
	seam: number;
	/** The half size of the area around the centre where nothing fades yet. */
	core: { x: number; above: number; below: number };
	/** How far beyond the core a crystal can lie before it is gone. */
	reach: (width: number, height: number) => { x: number; above: number; below: number };
	fade: { mineral: number; ground: number };
};

const LAYOUTS = {
	desk: {
		grain: 46,
		centre: 0.5,
		seam: 0.5,
		core: { x: 330, above: 70, below: 70 },
		reach: (width, height) => ({
			x: Math.max(60, width / 2 - 385),
			above: height / 2 - 125,
			below: height / 2 - 125,
		}),
		fade: { mineral: 2.8, ground: 1.5 },
	},
	phone: {
		grain: 38,
		centre: 0.86,
		seam: 0.6,
		core: { x: 80, above: 90, below: 20 },
		reach: (width) => ({ x: width / 2 - 130, above: 430, below: 45 }),
		fade: { mineral: 2.4, ground: 1.3 },
	},
} satisfies Record<string, Layout>;

export type CrystalLayout = keyof typeof LAYOUTS;

const STRETCH = 1.75;
const SQUEEZE = 0.85;
const TILT = -0.5;
const COS = Math.cos(TILT);
const SIN = Math.sin(TILT);

const tilted = ([u, v]: Point): Point => [
	COS * u * STRETCH - SIN * v * SQUEEZE,
	SIN * u * STRETCH + COS * v * SQUEEZE,
];
const untilted = ([x, y]: Point): Point => [
	(COS * x + SIN * y) / STRETCH,
	(COS * y - SIN * x) / SQUEEZE,
];

/** The same seed always grows the same field. */
function randomFrom(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
	};
}

function sites(width: number, height: number, grain: number, random: () => number): Point[] {
	const corners = [
		untilted([0, 0]),
		untilted([width, 0]),
		untilted([0, height]),
		untilted([width, height]),
	];
	const us = corners.map(([u]) => u);
	const vs = corners.map(([, v]) => v);
	const margin = grain * 2;
	const found: Point[] = [];
	for (let u = Math.min(...us) - margin; u < Math.max(...us) + margin; u += grain) {
		for (let v = Math.min(...vs) - margin; v < Math.max(...vs) + margin; v += grain) {
			// Leaving sites out is what makes some crystals much larger than others.
			if (random() <= 0.3) continue;
			found.push([u + (random() - 0.5) * grain * 1.1, v + (random() - 0.5) * grain * 1.1]);
		}
	}
	return found;
}

/** The part of the plane closer to `site` than to any other site. */
function cell(site: Point, all: readonly Point[], grain: number): Point[] {
	const [x, y] = site;
	const reach = grain * 3;
	let shape: Point[] = [
		[x - reach, y - reach],
		[x + reach, y - reach],
		[x + reach, y + reach],
		[x - reach, y + reach],
	];
	for (const other of all) {
		const dx = other[0] - x;
		const dy = other[1] - y;
		if (other === site || dx * dx + dy * dy > grain * grain * 20) continue;
		const middle = (dx * (x + other[0]) + dy * (y + other[1])) / 2;
		const beyond = ([px, py]: Point) => px * dx + py * dy - middle;
		const kept: Point[] = [];
		shape.forEach((corner, index) => {
			const next = shape[(index + 1) % shape.length] ?? corner;
			const here = beyond(corner);
			const there = beyond(next);
			if (here <= 0) kept.push(corner);
			if (here * there < 0) {
				const cut = here / (here - there);
				kept.push([
					corner[0] + (next[0] - corner[0]) * cut,
					corner[1] + (next[1] - corner[1]) * cut,
				]);
			}
		});
		shape = kept;
	}
	return shape;
}

export function growCrystals(
	width: number,
	height: number,
	seed: number,
	name: CrystalLayout,
): Crystal[] {
	const layout: Layout = LAYOUTS[name];
	const random = randomFrom(seed);
	const reach = layout.reach(width, height);
	const all = sites(width, height, layout.grain, random);
	const crystals: Crystal[] = [];
	for (const site of all) {
		const corners = cell(site, all, layout.grain).map(tilted);
		const middleX = corners.reduce((sum, [x]) => sum + x, 0) / corners.length;
		const middleY = corners.reduce((sum, [, y]) => sum + y, 0) / corners.length;
		const x = Math.abs(middleX - width / 2);
		const y = middleY - height * layout.centre;
		const seam =
			Math.abs((middleX - width / 2) * 0.48 + (middleY - height * layout.seam) * 0.88) / height;
		const strength =
			1 -
			Math.hypot(
				Math.max(0, x - layout.core.x) / reach.x,
				y < 0
					? Math.max(0, -y - layout.core.above) / reach.above
					: Math.max(0, y - layout.core.below) / reach.below,
			);
		const kind = random() / (seam < 0.12 ? 0.36 : seam < 0.26 ? 0.15 : 0.04);
		const shade = random();
		if (strength <= 0) continue;
		const opacity =
			kind < 1 ? strength ** layout.fade.mineral * 0.58 : strength ** layout.fade.ground * 0.72;
		const inside = corners.some(
			([cx, cy]) => cx > -9 && cx < width + 9 && cy > -9 && cy < height + 9,
		);
		if (opacity <= 0.02 || !inside) continue;
		crystals.push({
			points: corners.map(([cx, cy]) => `${cx.toFixed(1)},${cy.toFixed(1)}`).join(" "),
			opacity: Number(opacity.toFixed(2)),
			kind,
			shade,
		});
	}
	return crystals;
}

const OTHER_MINERALS = ["rose", "teal", "indigo", "straw"] as const;
/** Four shades, walked up and back down, so turning never jumps from light to dark. */
const SHADES = [1, 2, 3, 4, 3, 2] as const;

/**
 * The colour of one crystal, as a token from `crystals.css`.
 *
 * `turn` rotates the stage: every crystal moves through its own shades at its own moment.
 * `place` is the colour of the chosen project, which then takes most of the coloured ones.
 */
export function crystalColour({ kind, shade }: Crystal, turn: number, place?: PlaceFacet): string {
	const mineral =
		kind >= 1
			? "ground"
			: place && kind > 0.42
				? place
				: kind < 0.07
					? "graphite"
					: kind < (place ? 0.42 : 0.6)
						? "copper"
						: OTHER_MINERALS[Math.min(3, Math.floor((kind - 0.6) / 0.1))];
	const step = SHADES[Math.floor(((shade + turn) % 1) * SHADES.length)];
	return `var(--crystal-${mineral}-${step})`;
}
