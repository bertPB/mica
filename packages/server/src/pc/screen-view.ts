/**
 * What an agent reads of a window: one short line per element, and later only what changed.
 *
 * The driver numbers its elements anew on every read. Here an element keeps its id for as long as
 * it is there, so that an id from an earlier answer never means something else.
 */
import { z } from "zod";

export const RectSchema = z.object({
	x: z.number(),
	y: z.number(),
	width: z.number(),
	height: z.number(),
});
export type Rect = z.infer<typeof RectSchema>;

export const DriverWindowSchema = z.object({
	id: z.string(),
	title: z.string().default(""),
	app_name: z.string().default(""),
	pid: z.number(),
	is_focused: z.boolean().default(false),
	minimized: z.boolean().default(false),
	bounds: RectSchema,
});
export type DriverWindow = z.infer<typeof DriverWindowSchema>;

export const DriverNodeSchema = z.object({
	role: z.string().default(""),
	name: z.string().optional(),
	value: z.string().optional(),
	description: z.string().optional(),
	states: z.array(z.string()).optional(),
	ref_id: z.string().optional(),
	bounds: RectSchema.optional(),
	get children(): z.ZodOptional<z.ZodArray<typeof DriverNodeSchema>> {
		return z.array(DriverNodeSchema).optional();
	},
});
export type DriverNode = z.infer<typeof DriverNodeSchema>;

export type Element = {
	id: string;
	role: string;
	name: string;
	/** All of it, unlike the other fields, so that a change at the end of a long text is one. */
	value: string;
	/** All that it says, in lower case, for searching. */
	text: string;
	/** Not a change when it differs: apps put things like "2 min ago" here. */
	description: string;
	states: string[];
	ref?: string;
	/** The part that can be seen, on the screen. Undefined when none of it can. */
	visible?: Rect;
	/** In an open menu or an open list of choices. */
	inMenu: boolean;
};

const MAX_TEXT = 80;
/** Containers that say nothing without a name. */
const SILENT_ROLES = new Set(["window", "group", "pane", "generic", "unknown", "document"]);
const ROWS = new Set(["option", "row", "treeitem", "listitem"]);
/** Icons are letters of a font without a meaning of their own. */
const ICON = /^\p{Co}*$/u;

export function intersect(a: Rect, b: Rect | undefined): Rect | undefined {
	if (!b) return a;
	const x = Math.max(a.x, b.x);
	const y = Math.max(a.y, b.y);
	const width = Math.min(a.x + a.width, b.x + b.width) - x;
	const height = Math.min(a.y + a.height, b.y + b.height) - y;
	return width > 1 && height > 1 ? { x, y, width, height } : undefined;
}

export const oneLine = (text: string) => text.replace(/\s+/gu, " ").trim();

export const short = (text: string, max = MAX_TEXT) => {
	const line = oneLine(text);
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

const NOWHERE: Rect = { x: 0, y: 0, width: 0, height: 0 };

export const centre = ({ x, y, width, height }: Rect) => ({
	x: Math.round(x + width / 2),
	y: Math.round(y + height / 2),
});

/** The columns of a row in a list, which are said with the row. Not one that is being edited. */
function columnsOf({ role, name, children = [] }: DriverNode): DriverNode[] {
	if (!ROWS.has(role)) return [];
	return children.filter(
		(child) =>
			child.role === "textfield" &&
			!child.states?.includes("focused") &&
			(child.states?.includes("readonly") || child.value === name),
	);
}

type Seen = Omit<Element, "id"> & { path: string };

/** Their name says what they are set to, so it changes while they stay the same thing. */
const NAMED_BY_STATE = new Set(["switch", "checkbox", "combobox"]);
const isSamePlace = (a: Seen, b: Seen) =>
	a.visible !== undefined && JSON.stringify(a.visible) === JSON.stringify(b.visible);

/** Gives out ids that no other element of the conversation has or had. */
export class ElementIds {
	#last = 0;
	readonly #before = new Map<string, (Seen & { id: string })[]>();

	/** An element that comes back gets a new id. */
	assign(scope: string, present: readonly Seen[]): Element[] {
		const before = this.#before.get(scope) ?? [];
		const ids = new Map<Seen, string>();
		const match = (now: Seen[], then: (Seen & { id: string })[]) => {
			// As many of one name as there were are the same ones, also after scrolling. Otherwise only
			// those that did not move are sure to be.
			const isWhole = now.length === then.length;
			for (const [index, element] of now.entries()) {
				const old = isWhole ? then[index] : then.find((entry) => isSamePlace(entry, element));
				if (old) ids.set(element, old.id);
			}
		};
		const then = Map.groupBy(before, ({ path }) => path);
		for (const [path, now] of Map.groupBy(present, ({ path }) => path))
			match(now, then.get(path) ?? []);
		const used = new Set(ids.values());
		for (const element of present)
			if (!ids.has(element) && NAMED_BY_STATE.has(element.role)) {
				const old = before.find(
					(entry) =>
						!used.has(entry.id) && entry.role === element.role && isSamePlace(entry, element),
				);
				if (old) {
					ids.set(element, old.id);
					used.add(old.id);
				}
			}
		const named = present.map((element) => ({
			...element,
			id: ids.get(element) ?? `e${++this.#last}`,
		}));
		this.#before.set(scope, named);
		return named;
	}
}

const LISTS = new Set(["listbox", "list"]);
const isInside = (inner: Rect | undefined, outer: Rect | undefined) =>
	inner !== undefined && JSON.stringify(intersect(inner, outer)) === JSON.stringify(inner);

/** A combobox with its choices out. An old Windows one does not say so, and has them only then. */
const isOpenList = ({ role, states, children = [] }: DriverNode) =>
	role === "combobox" &&
	!states?.includes("collapsed") &&
	children.some((child) => child.role === "option" || LISTS.has(child.role));

export const hasOpenList = (node: DriverNode): boolean =>
	isOpenList(node) || (node.children ?? []).some(hasOpenList);

/** Behind the list of an old Windows combobox the driver goes on with the whole desktop. */
const isDesktop = ({ role }: DriverNode, { states, children = [] }: DriverNode) =>
	SILENT_ROLES.has(role) &&
	!states?.includes("expanded") &&
	children.some((sibling) => LISTS.has(sibling.role));

export const reachesDesktop = (node: DriverNode): boolean =>
	(node.children ?? []).some(
		(child) => (isOpenList(node) && isDesktop(child, node)) || reachesDesktop(child),
	);

/** What is in an open combobox: its choices, which hang out of it, and the rest. */
function partsOf(combobox: DriverNode): { node: DriverNode; isChoice: boolean }[] {
	return (combobox.children ?? [])
		.filter((child) => !isDesktop(child, combobox))
		.map((child) => {
			if (!LISTS.has(child.role)) return { node: child, isChoice: child.role === "option" };
			// A browser gives the list the place of the closed box.
			const { bounds: place, ...unplaced } = child;
			return { node: isInside(place, combobox.bounds) ? unplaced : child, isChoice: true };
		});
}

/** The elements worth naming, in the order of the tree. Those of an open menu come first. */
export function elementsOf(
	windowId: string,
	window: DriverNode,
	menu: DriverNode | undefined,
	ids: ElementIds,
): Element[] {
	const found: Seen[] = [];
	const walk = (
		node: DriverNode,
		path: string,
		clip: Rect | undefined,
		inMenu: boolean,
		depth: number,
		parent = "",
	) => {
		const name = short(node.name ?? "");
		const value = oneLine(node.value ?? "");
		const columns = columnsOf(node);
		const about = oneLine(
			[node.description, ...columns.map(({ value }) => (value === node.name ? "" : value))].join(
				" ",
			),
		);
		const description = short(about);
		// A row that scrolled out of its list still reports a place, which is that of something else.
		const visible =
			node.bounds && !node.states?.includes("offscreen") ? intersect(node.bounds, clip) : undefined;
		const says = !ICON.test(name) || value || description;
		const isRoot = depth === 0;
		const own = `${path}/${node.role}:${name}`;
		const repeats = node.role === "statictext" && parent !== "" && name === parent;
		if (!isRoot && !repeats && (says || (node.ref_id && !SILENT_ROLES.has(node.role)))) {
			found.push({
				path: own,
				role: node.role,
				name,
				value: value === oneLine(node.name ?? "") ? "" : value,
				description: [name, short(value)].includes(description) ? "" : description,
				states: (node.states ?? []).filter(
					(state) => state !== "offscreen" && (state !== "readonly" || node.role === "textfield"),
				),
				...(node.ref_id && { ref: node.ref_id }),
				...(visible && { visible }),
				inMenu,
				text: oneLine([node.name, node.value, about].join(" ")).toLowerCase(),
			});
		}
		// Some containers have no size of their own, and those say nothing about what is in them.
		const clips = node.bounds && node.bounds.width > 1 && node.bounds.height > 1;
		const inside = clips ? (intersect(node.bounds as Rect, clip) ?? NOWHERE) : clip;
		// Its arrows and thumb say nothing that the position of the bar does not.
		if (node.role === "scrollbar") return;
		// Without the title of the window, which changes with what it shows.
		const next = isRoot ? path : name ? own : path;
		if (isOpenList(node))
			for (const { node: child, isChoice } of partsOf(node))
				walk(child, next, isChoice ? undefined : inside, inMenu || isChoice, depth + 1, name);
		else
			for (const child of node.children ?? [])
				if (!columns.includes(child)) walk(child, next, inside, inMenu, depth + 1, name);
	};
	if (menu) walk(menu, "menu", undefined, true, 0);
	walk(window, "", undefined, false, 0);
	return ids.assign(windowId, found);
}

/** Where a point is for the agent: from the window's corner, in the size of a whole picture. */
export type Frame = { x: number; y: number; scale: number };

export function lineOf(element: Element, frame: Frame): string {
	const { id, role, name, value, description, states, visible } = element;
	const at = visible && centre(visible);
	return [
		id,
		role,
		...(name ? [JSON.stringify(name)] : []),
		at
			? `${Math.round((at.x - frame.x) * frame.scale)},${Math.round((at.y - frame.y) * frame.scale)}`
			: "(scrolled away)",
		...states,
		...(value ? [`= ${JSON.stringify(short(value))}`] : []),
		...(description ? [`(${description})`] : []),
	].join(" ");
}

/** As many lines as fit, and how many did not. */
export function capped(lines: readonly string[], max: number, hint: string): string {
	let used = 0;
	const kept = lines.filter((line, index) => {
		used += line.length + 1;
		return used <= max || index === 0;
	});
	const left = lines.length - kept.length;
	return [...kept, ...(left > 0 ? [`… ${left} more. ${hint}`] : [])].join("\n");
}

const appearance = ({ name, value, states }: Element) => JSON.stringify([name, value, states]);

export type Changes = {
	added: Element[];
	gone: Element[];
	changed: Element[];
	moved: boolean;
	/** From the first to the last one that has another place among the others, as after sorting. */
	reordered: Element[];
};

export function changesBetween(before: readonly Element[], after: readonly Element[]): Changes {
	const old = new Map(before.map((element) => [element.id, element]));
	const present = new Set(after.map(({ id }) => id));
	const order = before.filter(({ id }) => present.has(id));
	const stayed = after.filter(({ id }) => old.has(id));
	const isElsewhere = ({ id }: Element, index: number) => order[index]?.id !== id;
	return {
		added: after.filter(({ id }) => !old.has(id)),
		gone: before.filter(({ id }) => !present.has(id)),
		changed: after.filter((element) => {
			const previous = old.get(element.id);
			return (
				previous !== undefined &&
				(appearance(previous) !== appearance(element) || (element.inMenu && !previous.inMenu))
			);
		}),
		moved: after.some((element) => {
			const previous = old.get(element.id);
			return (
				previous !== undefined &&
				JSON.stringify(previous.visible) !== JSON.stringify(element.visible)
			);
		}),
		reordered: stayed.slice(
			Math.max(0, stayed.findIndex(isElsewhere)),
			stayed.findLastIndex(isElsewhere) + 1,
		),
	};
}

export type Lookup = { element: Element } | { problem: string; mayAppear: boolean };

/** Splits `role:name`, but only for a role the window has: `Error: no file` is a name. */
function candidates(elements: readonly Element[], wanted: string) {
	const [, role, name] = /^([a-z]+):(.+)$/su.exec(wanted) ?? [];
	const pool = elements.filter((element) => element.role === role);
	return pool.length > 0 && name !== undefined
		? { pool, name: name.trim().toLowerCase() }
		: { pool: elements, name: wanted.trim().toLowerCase() };
}

/** The element an agent means: its id, its name, or `role:name`. */
export function findElement(elements: readonly Element[], wanted: string): Lookup {
	if (/^e\d+$/u.test(wanted)) {
		const element = elements.find(({ id }) => id === wanted);
		return element ? { element } : { problem: `${wanted} is not there any more`, mayAppear: false };
	}
	const { pool, name } = candidates(elements, wanted);
	const matches = (test: (name: string) => boolean) =>
		pool.filter((element) => test(element.name.toLowerCase()));
	// "&Save" is how Windows notes the letter that Alt works with.
	const plain = (text: string) => text.replaceAll("&", "");
	const exact = matches((own) => plain(own) === plain(name));
	// An open menu or list covers what is under it, and what cannot be seen is rarely meant.
	const preferred =
		[
			exact.filter(({ inMenu, visible }) => inMenu && visible),
			exact.filter(({ visible }) => visible),
			exact,
		].find((group) => group.length > 0) ?? [];
	const [only, ...others] = preferred;
	if (!only) {
		// Never taken by itself: the real one may still be on its way, as in a menu that opens.
		const similar = matches((own) => name.length > 2 && own.includes(name)).slice(0, 4);
		const hint = similar.map(({ id, name }) => `${id} ${JSON.stringify(name)}`).join(", ");
		return {
			problem: `nothing is called ${JSON.stringify(wanted)}${hint && `, but there is ${hint}`}`,
			mayAppear: true,
		};
	}
	if (others.length === 0) return { element: only };
	const listed = preferred
		.slice(0, 6)
		.map(({ id, role }) => `${id} ${role}`)
		.join(", ");
	return {
		problem: `${preferred.length} elements are called ${JSON.stringify(wanted)}: ${listed}. Use an id`,
		mayAppear: false,
	};
}

/** Whether a window shows a text anywhere, or has the element an agent means. */
export function shows(elements: readonly Element[], wanted: string): boolean {
	const { pool, name } = candidates(elements, wanted);
	return pool.some(({ id, text }) => id === wanted || text.includes(oneLine(name)));
}
