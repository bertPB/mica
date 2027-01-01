import { expect, test } from "bun:test";
import {
	changesBetween,
	type DriverNode,
	ElementIds,
	elementsOf,
	findElement,
	lineOf,
	reachesDesktop,
	shows,
} from "./screen-view.ts";

const at = (x: number, y: number, width = 20, height = 20) => ({ x, y, width, height });
const node = (role: string, name: string, more: Partial<DriverNode> = {}): DriverNode => ({
	role,
	name,
	ref_id: `@s:${role}`,
	bounds: at(0, 0),
	...more,
});
const windowOf = (...children: DriverNode[]) =>
	node("window", "App", { bounds: at(100, 100, 1000, 1000), children });
const frame = { x: 100, y: 100, scale: 0.5 };

function reader() {
	const ids = new ElementIds();
	return (window: DriverNode, menu?: DriverNode) => elementsOf("w-1", window, menu, ids);
}

test("a line has role, name, scaled centre, states, value and description", () => {
	const elements = reader()(
		windowOf(
			node("option", "a.txt", {
				bounds: at(300, 200),
				states: ["selected", "readonly"],
				description: "Text, 1 KB",
			}),
			node("textfield", "Name", { value: "b\nc", bounds: at(500, 500) }),
			node("group", "", { children: [node("button", "In a group")] }),
		),
	);
	expect(elements.map((element) => lineOf(element, frame))).toEqual([
		'e1 option "a.txt" 105,55 selected (Text, 1 KB)',
		'e2 textfield "Name" 205,205 = "b c"',
		'e3 button "In a group" (scrolled away)',
	]);
});

test("what scrolled out of its list cannot be clicked, although Windows still reports a place", () => {
	const list = node("listbox", "Files", {
		bounds: at(100, 100, 400, 100),
		children: [
			node("option", "seen", { bounds: at(100, 110, 400, 20) }),
			node("option", "below", { bounds: at(100, 400, 400, 20) }),
		],
	});
	const [, seen, below] = reader()(windowOf(list));
	expect(seen?.visible).toEqual(at(100, 110, 400, 20));
	expect(below?.visible).toBeUndefined();
});

test("a row of a list says its columns, except for the one that is being edited", () => {
	const row = (states: string[]) =>
		windowOf(
			node("option", "a.txt", {
				bounds: at(200, 200),
				children: [
					node("textfield", "Name", { value: "a.txt", states }),
					node("textfield", "Size", { value: "1 KB", states: ["readonly"] }),
				],
			}),
		);
	const read = reader();
	expect(read(row([])).map(({ role, description }) => [role, description])).toEqual([
		["option", "1 KB"],
	]);
	expect(read(row(["focused"])).map(({ role }) => role)).toEqual(["option", "textfield"]);
});

test("an id stays with its element, and never goes to another one", () => {
	const read = reader();
	const file = (name: string, y: number) => node("option", name, { bounds: at(200, y) });
	const [a, b] = read(windowOf(file("a", 200), file("b", 230)));
	// "a" goes and "b" moves up into its place.
	expect(read(windowOf(file("b", 200))).map(({ id }) => id)).toEqual([b?.id as string]);
	const back = read(windowOf(file("a", 200), file("b", 230)));
	expect(back[0]?.id).not.toBe(a?.id);
	expect(back[1]?.id).toBe(b?.id as string);
});

test("of switches that are all called by their state, each keeps its own id", () => {
	const read = reader();
	const toggle = (name: string, y: number) => node("switch", name, { bounds: at(200, y) });
	const before = read(windowOf(toggle("Off", 200), toggle("Off", 300)));
	const after = read(windowOf(toggle("On", 200), toggle("Off", 300)));
	expect(after.map(({ id }) => id)).toEqual(before.map(({ id }) => id));
	const { added, gone, changed } = changesBetween(before, after);
	expect([added, gone, changed.map(({ name }) => name)]).toEqual([[], [], ["On"]]);
	const scrolled = read(windowOf(toggle("On", 150), toggle("Off", 250)));
	expect(scrolled.map(({ id }) => id)).toEqual(before.map(({ id }) => id));
});

test("a time that moved on is not a change, and scrolling is", () => {
	const read = reader();
	const file = (description: string, y: number) =>
		windowOf(node("option", "a", { description, bounds: at(200, y) }));
	const before = read(file("1 min ago", 200));
	expect(changesBetween(before, read(file("2 min ago", 200)))).toEqual({
		added: [],
		gone: [],
		changed: [],
		moved: false,
		reordered: [],
	});
	expect(changesBetween(before, read(file("2 min ago", 260))).moved).toBe(true);
});

test("a name finds the item of the open menu before the button under it", () => {
	const button = node("button", "Rename", { bounds: at(200, 200) });
	const menu = node("menu", "", {
		bounds: at(300, 300, 200, 200),
		children: [node("menuitem", "&Rename", { bounds: at(300, 300) })],
	});
	const read = reader();
	const role = (wanted: string, open: boolean) => {
		const found = findElement(read(windowOf(button), open ? menu : undefined), wanted);
		return "element" in found ? found.element.role : found.problem;
	};
	expect(role("rename", false)).toBe("button");
	expect(role("rename", true)).toBe("menuitem");
	expect(role("button:Rename", true)).toBe("button");
});

test("the choices of an open list can be clicked, wherever an app puts them in its tree", () => {
	const box = at(200, 200, 100, 20);
	const options = [
		node("option", "Light", { bounds: at(200, 200, 100, 20) }),
		node("option", "Dark", { bounds: at(200, 230, 100, 20) }),
	];
	const list = (bounds: DriverNode["bounds"]) =>
		node("listbox", "", bounds ? { bounds, children: options } : { children: options });
	const taskbar = node("group", "Taskbar", { children: [node("button", "Start")] });
	const apps: Record<string, Partial<DriverNode>> = {
		winui: { states: ["expanded"], children: options },
		browser: { states: ["expanded"], children: [list(at(200, 200, 100, 10))] },
		win32: { children: [list(at(200, 200, 100, 60)), taskbar] },
	};
	const button = node("button", "Dark", { bounds: at(200, 230) });
	for (const [app, more] of Object.entries(apps)) {
		const window = windowOf(button, node("combobox", "Mode", { bounds: box, ...more }));
		const elements = reader()(window);
		expect(findElement(elements, "Dark"), app).toMatchObject({
			element: { role: "option", inMenu: true, visible: at(200, 230, 100, 20) },
		});
		expect(findElement(elements, "Start"), app).toHaveProperty("problem");
		expect(reachesDesktop(window), app).toBe(app === "win32");
	}
});

test("what a web page has next to its open list stays", () => {
	const search = node("group", "", {
		bounds: at(200, 200),
		children: [node("textfield", "Search", { bounds: at(200, 200) })],
	});
	const window = windowOf(
		node("combobox", "Mode", {
			bounds: at(200, 200),
			states: ["expanded"],
			children: [search, node("listbox", "", { children: [node("option", "Dark")] })],
		}),
	);
	expect(reachesDesktop(window)).toBe(false);
	expect(findElement(reader()(window), "Search")).toHaveProperty("element");
});

test("a closed list hides its choices, and those are news once it opens", () => {
	const read = reader();
	const combobox = (state: string) =>
		read(
			windowOf(
				node("combobox", "Mode", {
					bounds: at(200, 200),
					states: [state],
					children: [node("option", "Dark", { bounds: at(200, 230) })],
				}),
			),
		);
	const closed = combobox("collapsed");
	expect(closed[1]).toMatchObject({ name: "Dark", inMenu: false });
	expect(closed[1]?.visible).toBeUndefined();
	expect(changesBetween(closed, combobox("expanded")).changed.map(({ name }) => name)).toEqual([
		"Mode",
		"Dark",
	]);
});

test("a similar or a double name is never chosen, but named", () => {
	const elements = reader()(
		windowOf(
			node("button", "Delete all", { bounds: at(200, 200) }),
			node("button", "Off", { bounds: at(200, 300) }),
			node("button", "Off", { bounds: at(200, 400) }),
		),
	);
	expect(findElement(elements, "Delete")).toEqual({
		problem: 'nothing is called "Delete", but there is e1 "Delete all"',
		mayAppear: true,
	});
	expect(findElement(elements, "Off")).toEqual({
		problem: '2 elements are called "Off": e2 button, e3 button. Use an id',
		mayAppear: false,
	});
	expect(findElement(elements, "e9")).toMatchObject({ mayAppear: false });
});

test("a wait names an element like every other step does", () => {
	const elements = reader()(
		windowOf(
			node("listitem", "a.txt", { bounds: at(200, 200) }),
			node("textfield", "Rename", { bounds: at(200, 300) }),
		),
	);
	const role = elements[0]?.role;
	expect(shows(elements, `${role}:a.txt`)).toBe(true);
	expect(shows(elements, `${role}:Rename`)).toBe(false);
	expect(shows(elements, "e2")).toBe(true);
	expect(shows(elements, "e9")).toBe(false);
});

test("sorting a list is a new order, and other changes are not", () => {
	const read = reader();
	const list = (...names: string[]) =>
		read(
			windowOf(...names.map((name, i) => node("option", name, { bounds: at(200, 200 + i * 30) }))),
		);
	const names = (before: ReturnType<typeof list>, after: ReturnType<typeof list>) =>
		changesBetween(before, after).reordered.map(({ name }) => name);
	const sorted = list("a", "b", "c", "d");
	expect(names(sorted, list("a", "c", "b", "d"))).toEqual(["c", "b"]);
	expect(names(sorted, list("a", "new", "b", "d"))).toEqual([]);
	expect(names(sorted, sorted)).toEqual([]);
});
