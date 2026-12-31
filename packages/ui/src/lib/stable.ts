/**
 * Keeping references still when values have not changed.
 *
 * The transcript derives several structures from the message list on every render:
 * which helpers ran, which calls the agent has moved past, when each call came back,
 * the blocks to draw. Each is rebuilt as a new object on every streamed token, so
 * every message on the page re-rendered per token even though nothing about it had
 * changed. These helpers hand back the previous reference when the new value is
 * structurally the same, which is what lets a memoised row skip.
 */
import { useRef } from "react";

/** Structural equality over plain data: primitives, arrays, objects, Map and Set. */
export function plainEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
		return Number.isNaN(a as number) && Number.isNaN(b as number);
	}
	if (Array.isArray(a)) {
		if (!Array.isArray(b) || a.length !== b.length) return false;
		for (let index = 0; index < a.length; index += 1) {
			if (!plainEqual(a[index], b[index])) return false;
		}
		return true;
	}
	if (Array.isArray(b)) return false;
	if (a instanceof Set) {
		if (!(b instanceof Set) || a.size !== b.size) return false;
		for (const value of a) if (!b.has(value)) return false;
		return true;
	}
	if (b instanceof Set) return false;
	if (a instanceof Map) {
		if (!(b instanceof Map) || a.size !== b.size) return false;
		for (const [key, value] of a) {
			if (!b.has(key) || !plainEqual(value, b.get(key))) return false;
		}
		return true;
	}
	if (b instanceof Map) return false;
	const left = a as Record<string, unknown>;
	const right = b as Record<string, unknown>;
	const keys = Object.keys(left);
	if (keys.length !== Object.keys(right).length) return false;
	for (const key of keys) {
		if (!Object.hasOwn(right, key) || !plainEqual(left[key], right[key])) return false;
	}
	return true;
}

/** The previous value while the new one is equal to it, so consumers see one reference. */
export function useStable<T>(value: T, equal: (a: T, b: T) => boolean = plainEqual): T {
	const held = useRef(value);
	if (held.current !== value && !equal(held.current, value)) held.current = value;
	return held.current;
}

/**
 * A list whose unchanged elements keep their previous references.
 *
 * The list itself is new whenever any element changed, so the caller's own memo still
 * runs; but each element that is equal to the one before it in the same position, or
 * to the one that shared its key, comes back as the old object, and a memoised row
 * keyed on it does not re-render.
 */
export function stabilizeList<T>(
	previous: readonly T[] | undefined,
	next: readonly T[],
	keyOf: (item: T) => string,
	equal: (a: T, b: T) => boolean = plainEqual,
): readonly T[] {
	if (previous === undefined) return next;
	if (previous === next) return next;
	const byKey = new Map<string, T>();
	for (const item of previous) byKey.set(keyOf(item), item);
	let changed = previous.length !== next.length;
	const out = next.map((item, index) => {
		const old = byKey.get(keyOf(item));
		if (old !== undefined && (old === item || equal(old, item))) {
			if (previous[index] !== old) changed = true;
			return old;
		}
		changed = true;
		return item;
	});
	return changed ? out : previous;
}

export function useStableList<T>(
	next: readonly T[],
	keyOf: (item: T) => string,
	equal: (a: T, b: T) => boolean = plainEqual,
): readonly T[] {
	const held = useRef<readonly T[] | undefined>(undefined);
	const stable = stabilizeList(held.current, next, keyOf, equal);
	held.current = stable;
	return stable;
}
