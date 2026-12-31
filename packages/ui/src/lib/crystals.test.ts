import { expect, test } from "bun:test";
import { growCrystals } from "./crystals.ts";

const corners = ({ points }: { points: string }): [number, number][] =>
	points.split(" ").map((point) => point.split(",").map(Number) as [number, number]);

test("crystals are strongest beside the box and gone at the sides of the sheet", () => {
	const [width, height] = [1150, 880];
	for (let seed = 1; seed <= 12; seed += 1) {
		const crystals = growCrystals(width, height, seed, "desk");
		const near: number[] = [];
		const edge: number[] = [];
		for (const crystal of crystals) {
			if (crystal.kind < 1) continue;
			const all = corners(crystal);
			const x = all.reduce((sum, [at]) => sum + at, 0) / all.length;
			const y = all.reduce((sum, [, at]) => sum + at, 0) / all.length;
			if (Math.abs(x - width / 2) < 300 && Math.abs(y - height / 2) < 70)
				near.push(crystal.opacity);
			if (x < 30 || x > width - 30 || y < 30 || y > height - 30) edge.push(crystal.opacity);
		}
		expect(Math.min(...near)).toBeGreaterThan(0.6);
		expect(Math.max(0, ...edge)).toBeLessThan(0.1);
	}
});

test("a page grows the same crystals again at the same size", () => {
	expect(growCrystals(700, 600, 7, "phone")).toEqual(growCrystals(700, 600, 7, "phone"));
	expect(growCrystals(700, 600, 7, "phone")).not.toEqual(growCrystals(700, 600, 8, "phone"));
});
