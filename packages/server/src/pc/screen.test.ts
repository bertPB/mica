import { expect, test } from "bun:test";
import type { PcOperation } from "@mica/protocol";
import type { HostToolResult } from "../agent/runner.ts";
import type { PcRunOutcome } from "./access.ts";
import { driverKey, Screens, screenToolFor } from "./screen.ts";
import { ScreenLock } from "./screen-lock.ts";
import type { DriverNode, DriverWindow } from "./screen-view.ts";

const rect = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });

/** Some windows, and a driver that reports them and calls `react` for what it is told to do. */
class Desktop {
	emptyReads = 0;
	calls: string[][] = [];
	pictures: PcOperation[] = [];
	windows: DriverWindow[] = [];
	trees = new Map<string, DriverNode[]>();
	menu: DriverNode[] | undefined;
	/** A list that has the focus and that only Windows itself knows of. */
	popup: DriverNode[] | undefined;
	popupReads = 0;
	react: (call: string[]) => void = () => {};
	/** What the driver says instead, for a call that fails. */
	fail: (call: string[]) => { code: string; message: string } | undefined = () => undefined;
	offline: string | undefined;

	open(id: string, title: string, children: DriverNode[], pid = 1) {
		for (const window of this.windows) window.is_focused = false;
		this.windows.push({
			id,
			title,
			app_name: "app.exe",
			pid,
			is_focused: true,
			minimized: false,
			bounds: rect(100, 100, 800, 600),
		});
		this.trees.set(id, children);
	}
	close(id: string) {
		this.windows = this.windows.filter((window) => window.id !== id);
		const last = this.windows.at(-1);
		if (last) last.is_focused = true;
	}
	/** What was done, without the reading around it. */
	get actions() {
		return this.calls
			.filter(
				([first, second]) => ![first, second].some((word) => /^(list|snap)/u.test(word ?? "")),
			)
			.map((call) => call.join(" "));
	}

	run = async (operation: PcOperation, signal: AbortSignal): Promise<PcRunOutcome> => {
		await Bun.sleep(0);
		if (signal.aborted) return { status: "cancelled" };
		if (this.offline) return { status: "error", message: this.offline };
		if (operation.op === "screen-picture") {
			this.pictures.push(operation);
			const { width = 800, height = 600 } = operation.region ?? {};
			return {
				status: "ok",
				op: "screen-picture",
				mimeType: "image/png",
				data: "cGlj",
				width,
				height,
			};
		}
		if (operation.op === "screen-start") {
			this.react(["start", operation.path, ...operation.args, JSON.stringify(operation.env)]);
			return { status: "ok", op: "screen-start" };
		}
		if (operation.op === "shell") {
			this.popupReads++;
			const tree = { role: "window", bounds: rect(300, 300, 100, 60), children: this.popup };
			const output = this.popup ? JSON.stringify(tree) : "";
			return { status: "ok", op: "shell", exitCode: 0, output, truncated: false, durationMs: 1 };
		}
		if (operation.op !== "screen-driver") throw new Error(operation.op);
		const { args } = operation;
		this.calls.push(args);
		const answer = (envelope: object): PcRunOutcome => ({
			status: "ok",
			op: "screen-driver",
			output: JSON.stringify(envelope),
		});
		const error = this.fail(args);
		if (error) return answer({ ok: false, error });
		if (args[0] === "list-windows") return answer({ ok: true, data: this.windows });
		if (args[0] === "snapshot") {
			const isMenu = args.includes("menu");
			const children = isMenu ? this.menu : this.trees.get(args[2] ?? "");
			if (!children)
				return answer({ ok: false, error: { code: "WINDOW_NOT_FOUND", message: "none" } });
			if (!isMenu && this.emptyReads-- > 0)
				return answer({ ok: true, data: { complete: true, tree: { role: "window" } } });
			return answer({
				ok: true,
				data: {
					complete: true,
					tree: { role: "window", bounds: rect(100, 100, 800, 600), children },
				},
			});
		}
		this.react(args);
		return answer({ ok: true, data: {} });
	};
}

const row = (name: string, index: number, more: Partial<DriverNode> = {}): DriverNode => ({
	role: "option",
	name,
	ref_id: `@s1:${name}`,
	bounds: rect(200, 200 + index * 30, 100, 20),
	...more,
});

function setup(desktop = new Desktop(), screens = new Screens(new ScreenLock(Date.now, 0))) {
	const updates: string[] = [];
	const thread = (sessionId: string) => {
		const state = { entitled: true };
		const agent = {};
		const tool = screenToolFor({
			screens,
			agent: () => agent,
			user: () => ({ sessionId, title: `Thread ${sessionId}`, isEntitled: () => state.entitled }),
			machines: () => [
				{
					name: "VM",
					place: {
						target: { kind: "pc", deviceId: "vm", deviceName: "VM", cwd: "C:\\" },
						prepare: async () => "C:\\",
						run: desktop.run,
						dropCopy: () => {},
						access: () => "granted",
					},
				},
			],
		});
		const call = async (params: object, signal = new AbortController().signal) => {
			const result: HostToolResult = await tool.execute(
				params as Record<string, unknown>,
				signal,
				{} as never,
				(update) => updates.push(String(update)),
			);
			if (typeof result === "string") throw new Error(result);
			return result as Exclude<HostToolResult, string>;
		};
		return Object.assign(call, { state });
	};
	return { desktop, screens, thread, updates, a: thread("a") };
}

test("lists the windows, then one line per element of the window it names", async () => {
	const { desktop, a } = setup();
	desktop.open("w-1", "Files", [row("a.txt", 0), row("b.txt", 1)]);
	desktop.open("w-2", "Notes", [], 2);
	expect((await a({})).output).toBe('Open windows: w-1 "Files" app.exe, w-2 "Notes" app.exe');
	expect(await a({ window: "file" })).toMatchObject({
		output: [
			'w-1 "Files" app.exe 800x600',
			'e1 option "a.txt" 150,110',
			'e2 option "b.txt" 150,140',
		].join("\n"),
		isError: false,
		details: { machine: "VM", window: "Files" },
	});
	expect((await a({ find: "b.txt" })).output).toBe(
		'w-1 "Files" app.exe 800x600\ne2 option "b.txt" 150,140',
	);
	expect((await a({ find: "nope" })).output).toMatch(/Nothing contains "nope"\. It has:\ne\d+ /u);
	expect((await a({ window: "nope" })).output).toContain('No window matches "nope". Open windows:');
	expect(desktop.actions).toEqual([]);
});

test("runs a whole sequence with real input and says only what changed", async () => {
	const { desktop, a } = setup();
	const files = [row("a.txt", 0), row("b.txt", 1)];
	desktop.open("w-1", "Files", files);
	await a({ window: "Files" });
	desktop.react = (call) => {
		const did = call.join(" ");
		if (did.includes("--button right"))
			desktop.menu = [{ role: "menuitem", name: "Rename", bounds: rect(300, 300, 80, 20) }];
		if (did.includes("340,310")) {
			desktop.menu = undefined;
			files[0] = row("a.txt", 0, {
				children: [
					{
						role: "textfield",
						name: "Name",
						value: "a.txt",
						ref_id: "@s1:field",
						states: ["focused"],
						bounds: rect(200, 200, 100, 20),
					},
				],
			});
		}
		if (did.startsWith("type -- @s1:field"))
			files[0]?.children?.splice(0, 1, {
				...(files[0].children[0] as DriverNode),
				value: call.at(-1) as string,
			});
		if (did.includes("press -- return")) files.splice(0, 1, row("c.txt", 0));
	};
	const { output, isError } = await a({
		steps: [
			{ right_click: "a.txt" },
			{ click: "Rename" },
			{ type: "c.txt" },
			{ key: "enter" },
			{ wait: "c.txt" },
		],
	});
	expect(isError).toBe(false);
	expect(output).toBe(
		'w-1 "Files" app.exe 800x600\nnew e5 option "c.txt" 150,110\ngone e1 option "a.txt"',
	);
	expect(desktop.actions).toEqual([
		"--headed mouse-click --xy=250,210 --button right",
		"--headed mouse-click --xy=340,310",
		"type -- @s1:field c.txt",
		"--headed press -- return",
	]);
});

test("a list that the driver leaves out is read from Windows, only while it is open", async () => {
	const { desktop, a } = setup();
	const box = (name: string) => row(name, 0, { role: "combobox", states: ["collapsed"] });
	const children = [box("Stable"), row("Nightly", 4, { role: "button" })];
	desktop.open("w-1", "Files", children);
	const [window] = desktop.windows;
	if (!window) throw new Error();
	await a({ window: "Files" });
	await a({ steps: [{ click: "button:Nightly" }] });
	expect(desktop.popupReads).toBe(0);
	desktop.react = (call) => {
		if (call.includes("--xy=250,210")) {
			window.is_focused = false;
			desktop.popup = ["Stable", "Nightly"].flatMap((name, index) =>
				["listitem", "text"].map((role) => ({
					role,
					name,
					bounds: rect(300, 300 + index * 30, 100, 30),
				})),
			);
		}
		if (call.includes("--xy=350,345")) {
			window.is_focused = true;
			desktop.popup = undefined;
			children[0] = box("Nightly");
		}
	};
	expect((await a({ steps: [{ click: "combobox:Stable" }] })).output).toBe(
		[
			'w-1 "Files" app.exe 800x600, a list is open',
			'new e3 option "Stable" 250,215',
			'new e4 option "Nightly" 250,245',
		].join("\n"),
	);
	desktop.calls = [];
	const { output } = await a({ steps: [{ click: "Nightly" }] });
	expect(desktop.actions).toEqual(["--headed mouse-click --xy=350,345"]);
	expect(output).toBe(
		'w-1 "Files" app.exe 800x600\nchanged e1 combobox "Nightly" 150,110 collapsed\nThe menu or list closed.',
	);
});

test("stops at the step that fails and says what was done", async () => {
	const { desktop, a } = setup();
	desktop.open("w-1", "Files", [row("a.txt", 0)]);
	const refused = await a({ window: "Files", steps: [{ clik: "a.txt" }] });
	expect(refused.output).toContain("Nothing was done.");
	for (const step of [{ click: "a.txt", key: "x" }, { drag: "a.txt" }, {}])
		expect((await a({ steps: [{ click: "a.txt" }, step] })).isError).toBe(true);
	expect(desktop.actions).toEqual([]);

	const result = await a({
		steps: [{ click: "a.txt" }, { wait: "done", seconds: 0 }, { key: "delete" }, { key: "delete" }],
	});
	expect(result).toMatchObject({ isError: true });
	expect(result.output).toStartWith(
		'Step 2 of 4 failed: wait "done": "done" did not appear after 0 s. Step 1 was done. The last 2 were not run.',
	);
	expect(desktop.actions).toEqual(["--headed mouse-click --xy=250,210"]);
});

test("a window that opens by itself stops the keys meant for the one under it", async () => {
	const { desktop, a } = setup();
	desktop.open("w-1", "Files", [row("a.txt", 0)]);
	await a({ window: "Files" });
	desktop.react = (call) => {
		if (call.includes("forwarddelete"))
			desktop.open("w-9", "Delete for good?", [row("Yes", 0, { role: "button" })]);
	};
	const { output, isError } = await a({ steps: [{ key: "delete" }, { key: "enter" }] });
	expect(isError).toBe(true);
	expect(output).toContain('Another window opened: w-9 "Delete for good?"');
	expect(output).toContain('button "Yes"');
	expect(desktop.actions).toEqual(["--headed press -- forwarddelete"]);

	// The dialog is what the next call is about, and its window again once it closed.
	desktop.react = () => desktop.close("w-9");
	const answered = await a({ steps: [{ click: "Yes" }] });
	expect(answered).toMatchObject({ isError: false, details: { window: "Files" } });
});

test("says clearly that nothing changed", async () => {
	const { desktop, a } = setup();
	desktop.open("w-1", "Files", [row("a.txt", 0)]);
	await a({ window: "Files" });
	expect(await a({ steps: [{ click: "a.txt" }] })).toMatchObject({
		output: expect.stringContaining("Nothing changed in its elements."),
		isError: false,
	});
});

test("keeps an answer within its limit and says how much is left", async () => {
	const { desktop, a } = setup();
	desktop.open(
		"w-1",
		"Files",
		Array.from({ length: 400 }, (_, index) => row(`file number ${index}`, index % 15)),
	);
	const { output } = await a({ window: "Files" });
	expect(output.length).toBeLessThan(6_200);
	expect(output).toMatch(/… \d+ more\. Narrow it down with find\.$/u);
});

test("a picture comes with the result, whole or of an element, in the positions of the list", async () => {
	const { desktop, a } = setup();
	desktop.open("w-1", "Files", [row("a.txt", 0)]);
	const whole = await a({ window: "Files", picture: true });
	expect(whole.images).toEqual([{ type: "image", mimeType: "image/png", data: "cGlj" }]);
	expect(whole.output).toEndWith("Picture: 800x600.");
	const part = await a({ picture: "a.txt" });
	expect(part.output).toEndWith("Picture: 124x44. Its corner is 88,88 in the window.");
	expect(desktop.pictures).toMatchObject([
		{ windowId: "w-1", region: rect(0, 0, 800, 600) },
		{ windowId: "w-1", region: rect(88, 88, 124, 44) },
	]);
	// With the screen in hand it is what is really there, menus and tooltips too.
	await a({ steps: [{ hover: "a.txt" }], picture: "0,0,400,300" });
	expect(desktop.pictures.at(-1)).toMatchObject({ region: rect(100, 100, 400, 300) });
	expect(desktop.pictures.at(-1)).not.toHaveProperty("windowId");
});

test("starts an app with its environment and goes on in its window", async () => {
	const { desktop, a } = setup();
	desktop.open("w-1", "Files", []);
	desktop.react = ([verb, ...rest]) => {
		if (verb !== "start") return;
		expect(rest).toEqual(["C:\\app.exe", "one two", '{"A":"1"}']);
		desktop.open("w-2", "App", [row("Hello", 0)], 2);
	};
	const { output } = await a({
		steps: [{ start: "C:\\app.exe", args: ["one two"], env: { A: "1" } }, { wait: "Hello" }],
	});
	expect(output).toStartWith('w-2 "App" app.exe 800x600\ne1 option "Hello"');
});

test("typed text that arrives in part is a failure, and without a field it is pasted", async () => {
	const { desktop, a } = setup();
	const field = (value: string): DriverNode => ({
		role: "textfield",
		name: "Name",
		value,
		ref_id: "@s1:f",
		states: ["focused"],
		bounds: rect(200, 200, 100, 20),
	});
	const children = [field("")];
	desktop.open("w-1", "Files", children);
	desktop.fail = ([first]) =>
		first === "type" ? { code: "ACTION_NOT_SUPPORTED", message: "no" } : undefined;
	desktop.react = (call) => {
		if (call.includes("type")) children[0] = field(call.at(-1)?.slice(0, 4) ?? "");
	};
	const { output, isError } = await a({ window: "Files", steps: [{ type: "half of it" }] });
	expect(isError).toBe(true);
	expect(output).toContain('the field shows "half"');

	children.length = 0;
	desktop.calls = [];
	expect((await a({ steps: [{ type: "x\ny" }] })).output).toContain("The text was pasted");
	expect(desktop.actions).toEqual(["--headed clipboard-set -- x\ny", "--headed press ctrl+v"]);
});

test("one thread has the screen until its turn ends, and others can still read and set", async () => {
	const { desktop, a, thread, screens, updates } = setup();
	const b = thread("b");
	const box = row("Dark", 1, { role: "checkbox" });
	const children = [row("a.txt", 0), box];
	desktop.open("w-1", "Files", children);
	desktop.react = (call) => {
		if (call[0] === "check") children[1] = { ...box, states: ["checked"] };
	};
	await a({ window: "Files", steps: [{ click: "a.txt" }] });
	desktop.calls = [];
	const refused = await b({ window: "Files", steps: [{ click: "a.txt" }] });
	expect(refused).toMatchObject({ isError: true });
	expect(refused.output).toContain('"Thread a" is using the screen of VM');
	expect(updates).toEqual([]);
	expect(desktop.actions).toEqual([]);
	expect(await b({ window: "Files", steps: [{ check: "Dark" }], picture: true })).toMatchObject({
		isError: false,
		output: expect.stringContaining('checkbox "Dark" 150,140 checked'),
	});
	expect(desktop.actions).toEqual(["check @s1:Dark"]);
	expect(desktop.pictures.at(-1)).toHaveProperty("windowId", "w-1");

	screens.lock.release("a");
	expect((await b({ steps: [{ click: "a.txt" }] })).isError).toBe(false);
	expect((await a({ steps: [{ click: "a.txt" }] })).output).toContain('"Thread b" is using');
	b.state.entitled = false;
	expect((await a({ steps: [{ click: "a.txt" }] })).isError).toBe(false);
});

test("a stopped call and a lost machine end the steps and leave the screen free", async () => {
	const { desktop, a, thread } = setup();
	const b = thread("b");
	desktop.open("w-1", "Files", [row("a.txt", 0)]);
	const controller = new AbortController();
	const running = a(
		{ window: "Files", steps: [{ click: "a.txt" }, { wait: 60 }, { key: "enter" }] },
		controller.signal,
	);
	await Bun.sleep(150);
	controller.abort();
	expect(await running).toEqual({ output: "Cancelled.", isError: true });
	expect(desktop.actions).toEqual(["--headed mouse-click --xy=250,210"]);
	a.state.entitled = false;
	expect((await b({ window: "Files", steps: [{ click: "a.txt" }] })).isError).toBe(false);

	desktop.offline = "VM disconnected while this ran.";
	expect(await b({ steps: [{ key: "enter" }] })).toEqual({
		output: "VM disconnected while this ran.",
		isError: true,
	});
});

test("keys have the names people use", () => {
	expect(["Delete", "Backspace", "Ctrl+Shift+Esc", "win+pgdn"].map(driverKey)).toEqual([
		"forwarddelete",
		"delete",
		"ctrl+shift+escape",
		"cmd+pagedown",
	]);
});

test("an app that answers with nothing for a moment is read again", async () => {
	const { desktop, a } = setup();
	desktop.open("w-1", "Files", [row("a.txt", 0)]);
	desktop.emptyReads = 1;
	expect((await a({ window: "Files" })).output).toContain("a.txt");
});

test("a long text that arrived is no failure, and what the agent writes is never an option", async () => {
	const { desktop, a } = setup();
	const field = (value: string): DriverNode => ({
		role: "textfield",
		name: "Name",
		value,
		ref_id: "@s1:f",
		states: ["focused"],
		bounds: rect(200, 200, 100, 20),
	});
	const children = [field("x".repeat(100))];
	desktop.open("w-1", "Files", children);
	desktop.react = (call) => {
		if (call[0] === "type") children[0] = field(children[0]?.value + (call.at(-1) ?? ""));
	};
	const text = `--trace=C:\\x ${"long ".repeat(20)}end`;
	const { output, isError } = await a({
		window: "Files",
		steps: [{ type: text }, { wait: "long end" }],
	});
	expect(isError).toBe(false);
	expect(desktop.actions).toEqual([`type -- @s1:f ${text}`]);
	expect(output.length).toBeLessThan(300);
});

test("a position is not used in windows that had to be moved", async () => {
	const desktop = new Desktop();
	desktop.open("w-1", "Files", [row("a.txt", 0)]);
	desktop.open("w-2", "Other", [row("Beta", 0)], 2);
	const run = desktop.run;
	desktop.run = async (operation, signal) =>
		operation.op === "screen-driver" && operation.args[0] === "list-displays"
			? {
					status: "ok",
					op: "screen-driver",
					output: JSON.stringify({ ok: true, data: [{ bounds: rect(0, 0, 1920, 1080) }] }),
				}
			: run(operation, signal);
	const { output } = await setup(desktop).a({
		window: "Files",
		steps: [{ drag: "150,110", to: "Beta", to_window: "Other" }],
	});
	expect(output).toContain("look again before you use positions");
	expect(desktop.actions.some((action) => action.includes("drag"))).toBe(false);
});

test("what another thread left open does not get the clicks of the one before it", async () => {
	const { desktop, a, thread, screens } = setup();
	const b = thread("b");
	desktop.open("w-1", "Files", [row("a.txt", 0)]);
	desktop.open("w-2", "Other", [row("b.txt", 0)], 2);
	await a({ window: "Files", steps: [{ click: "a.txt" }] });
	screens.lock.release("a");
	await b({ window: "Other", steps: [{ click: "b.txt" }] });
	screens.lock.release("b");
	for (const window of desktop.windows) window.is_focused = false;
	desktop.calls = [];
	await a({ steps: [{ click: "a.txt" }] });
	expect(desktop.actions[0]).toBe("--headed focus-window --window-id w-1");
});

test("a dialog that the last step opens is what the answer is about", async () => {
	const { desktop, a } = setup();
	desktop.open("w-1", "Files", [row("Save", 0)]);
	desktop.react = (call) => {
		if (call.includes("mouse-click")) desktop.open("w-2", "Error", [row("Disk full", 0)]);
	};
	const result = await a({ window: "Files", steps: [{ click: "Save" }] });
	expect(result.output).toContain("Disk full");
});

test("a minimized window is back on the screen before its elements are used", async () => {
	const { desktop, a } = setup();
	desktop.open("w-1", "Files", [row("a.txt", 0)]);
	for (const window of desktop.windows) window.minimized = true;
	desktop.react = (call) => {
		if (call.includes("focus-window"))
			for (const window of desktop.windows) window.minimized = false;
	};
	await a({ window: "Files", steps: [{ click: "a.txt" }] });
	expect(desktop.actions).toEqual([
		"--headed focus-window --window-id w-1",
		"--headed mouse-click --xy=250,210",
	]);
});
