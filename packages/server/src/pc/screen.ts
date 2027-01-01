/**
 * The `screen` tool: an agent sees and operates Windows apps on a machine meant for agents.
 *
 * `mica-runner` only starts the driver there. What to call, when a window is quiet and what to tell
 * the agent is decided here, because a round trip takes a few milliseconds and the runner is
 * rarely rebuilt.
 */
import { type PcOperation, SCREEN_TOOL_NAME, type ScreenDetails } from "@mica/protocol";
import { z } from "zod";
import type { HostToolRegistration, HostToolResult } from "../agent/runner.ts";
import { ScreenLock, type ScreenUser } from "./screen-lock.ts";
import { popupOf, popupOperation } from "./screen-popup.ts";
import {
	capped,
	centre,
	changesBetween,
	type DriverNode,
	DriverNodeSchema,
	type DriverWindow,
	DriverWindowSchema,
	type Element,
	ElementIds,
	elementsOf,
	type Frame,
	findElement,
	hasOpenList,
	intersect,
	lineOf,
	oneLine,
	type Rect,
	RectSchema,
	reachesDesktop,
	short,
	shows,
} from "./screen-view.ts";
import { format, MACHINE_PARAMETER, type PcPlace } from "./tools.ts";

const LOOK_CHARS = 6_000;
const CHANGE_CHARS = 2_500;
/** A picture's longest side. Models shrink a larger one themselves, and then misread positions. */
const MAX_EDGE = 1_568;
const READ_GAP_MS = 40;
const SLOW_READ_MS = 1_000;
const QUIET_LIMIT_MS = 2_500;
/** How long an app that shows no reaction yet may take before "nothing changed" is the answer. */
const REACTION_MS = 900;
const APPEAR_MS = 4_000;
const START_MS = 20_000;
/** An app shows its window before what is in it. */
const FILL_MS = 600;
const FOCUS_CHANGE_MS = 3_000;
const TOOLTIP_MS = 900;
const MAX_STEPS = 40;
/** A little more than the taskbar takes. */
const TASKBAR = 60;

export type ScreenMachine = { name: string; place: PcPlace };

type Memory = {
	ids: ElementIds;
	/** What the agent was last told about each window. */
	told: Map<string, Element[]>;
	window?: { deviceId: string; id: string };
	/** The window its last mouse or keyboard action went to. */
	acted?: string;
};

/** What the server remembers about who uses which screen, and what they saw there. */
export class Screens {
	/** By the agent that saw it, so that it goes with that agent. */
	readonly #memories = new WeakMap<object, Memory>();

	constructor(readonly lock = new ScreenLock()) {}

	memory(agent: object): Memory {
		const known = this.#memories.get(agent);
		if (known) return known;
		const memory: Memory = { ids: new ElementIds(), told: new Map() };
		this.#memories.set(agent, memory);
		return memory;
	}
}

/** Something the agent has to know, in words it can use. */
class ScreenProblem extends Error {
	constructor(
		message: string,
		readonly code?: string,
	) {
		super(message);
	}
}

const text = z.string().max(8_000);
const target = z.string().trim().min(1).max(400);
const StepSchema = z
	.strictObject({
		click: target,
		double_click: target,
		right_click: target,
		hover: target,
		drag: target,
		scroll: z.number().min(-100).max(100),
		type: text.min(1),
		set: text,
		key: z.string().trim().min(1).max(200),
		check: target,
		uncheck: target,
		wait: z.union([z.string().trim().min(1).max(400), z.number().min(0).max(60)]),
		window: target,
		start: z.string().trim().min(1).max(2_048),
		close: z.literal(true),
		on: target,
		to: target,
		to_window: target,
		into: target,
		with: z.string().max(40),
		background: z.boolean(),
		gone: z.boolean(),
		state: z.string().max(40),
		seconds: z.number().min(0).max(120),
		args: z.array(z.string()).max(64),
		env: z.record(z.string(), z.string()),
		cwd: z.string(),
	})
	.partial();
type Step = z.infer<typeof StepSchema>;

const VERBS = [
	"click",
	"double_click",
	"right_click",
	"hover",
	"drag",
	"scroll",
	"type",
	"set",
	"key",
	"check",
	"uncheck",
	"wait",
	"window",
	"start",
	"close",
] as const satisfies readonly (keyof Step)[];
type Verb = (typeof VERBS)[number];

/** Which step needs which other field, so that a slip is found before anything is done. */
const NEEDS: Partial<Record<Verb, keyof Step>> = { drag: "to", set: "on" };

function verbOf(step: Step): Verb {
	const verbs = VERBS.filter((verb) => step[verb] !== undefined);
	const [verb] = verbs;
	if (!verb || verbs.length > 1)
		throw new ScreenProblem(
			`Each step has one action. This one has ${verbs.length === 0 ? "none" : verbs.join(" and ")}: ${JSON.stringify(step)}`,
		);
	const needed = NEEDS[verb];
	if (needed && step[needed] === undefined)
		throw new ScreenProblem(`${verb} also needs ${needed}: ${JSON.stringify(step)}`);
	return verb;
}

/** What works without the mouse, the keyboard or the foreground. */
const usesScreen = (step: Step, verb: Verb) =>
	!["set", "check", "uncheck", "wait", "window"].includes(verb) &&
	!(verb === "click" && step.background);

const wordsOf = (step: Step, verb: Verb) => {
	const value = step[verb];
	return `${verb} ${typeof value === "string" ? JSON.stringify(value.length > 60 ? `${value.slice(0, 59)}…` : value) : value}`;
};

/** The driver's names. Its `delete` is Backspace. */
const KEYS: Record<string, string> = {
	enter: "return",
	esc: "escape",
	del: "forwarddelete",
	delete: "forwarddelete",
	backspace: "delete",
	win: "cmd",
	windows: "cmd",
	control: "ctrl",
	pgup: "pageup",
	pgdn: "pagedown",
	pagedn: "pagedown",
	spacebar: "space",
	arrowup: "up",
	arrowdown: "down",
	arrowleft: "left",
	arrowright: "right",
};
export const driverKey = (combo: string) =>
	combo
		.toLowerCase()
		.split("+")
		.map((key) => KEYS[key] ?? key)
		.join("+");

const EnvelopeSchema = z.object({
	ok: z.boolean(),
	data: z.unknown().optional(),
	error: z.object({ code: z.string().optional(), message: z.string() }).optional(),
});
const ActionSchema = z.object({ effect: z.string().optional() }).catch({});

type View = {
	window: DriverWindow;
	/** False when the app took too long to name all its elements. */
	complete: boolean;
	/** So much time went into this read that a second one, to see whether it stays so, adds nothing. */
	slow: boolean;
	/** The window as a picture of it shows it, without the invisible border Windows gives it. */
	outline: Rect;
	frame: Frame;
	elements: Element[];
	menu?: Rect;
	open?: "menu" | "list";
};

const POINT = /^(-?\d+)\s*,\s*(-?\d+)$/u;
const REGION = /^(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)$/u;
const TEXT_ROLES = /^(?:textfield|textbox|textarea|searchfield|combobox|document|edit|text)$/u;

const titled = ({ title, app_name, id }: DriverWindow) =>
	`${id} ${JSON.stringify(title)} ${app_name}`;

/** One call of the tool. */
class ScreenCall {
	readonly #place: PcPlace;
	readonly #memory: Memory;
	/** The windows that were there, so that one that opens by itself is noticed. */
	#known = new Map<string, number>();
	#windowId: string | undefined;
	#view: View | undefined;
	/** Something was done since `#view` was read. */
	#stale = true;
	/** What the last click should open. */
	#expected: View["open"];
	#isMinimized = false;
	#filledAt = 0;
	readonly notes: string[] = [];
	/** The names behind the ids that were used. */
	readonly names: Record<string, string> = {};

	constructor(
		private readonly screens: Screens,
		private readonly user: ScreenUser,
		private readonly machine: ScreenMachine,
		agent: object,
		private readonly signal: AbortSignal,
		private readonly onWait: (holder: ScreenUser) => void,
	) {
		this.#place = machine.place;
		this.#memory = screens.memory(agent);
	}

	get #deviceId(): string {
		return this.#place.target.deviceId;
	}

	/** A name for the thread's folder there. */
	get #thread(): string {
		return this.user.sessionId.replace(/[^\w-]/gu, "-").slice(0, 128);
	}

	async #pause(ms: number): Promise<void> {
		const until = Date.now() + ms;
		do {
			this.signal.throwIfAborted();
			await Bun.sleep(Math.min(200, Math.max(0, until - Date.now())));
		} while (Date.now() < until);
	}

	async #ask(operation: PcOperation, signal = this.signal) {
		const result = await this.#place.run(operation, signal);
		this.signal.throwIfAborted();
		if (result.status === "ok") return result;
		const failed = format(result);
		throw new ScreenProblem(typeof failed === "string" ? failed : failed.output);
	}

	/** What the agent wrote goes after `--`, or a text that looks like an option would be one. */
	async #drive(...args: string[]): Promise<unknown> {
		return this.#driveUntil(this.signal, ...args);
	}

	async #driveUntil(signal: AbortSignal, ...args: string[]): Promise<unknown> {
		const result = await this.#ask({ op: "screen-driver", thread: this.#thread, args }, signal);
		if (result.op !== "screen-driver") throw new ScreenProblem("The screen driver did not answer.");
		let envelope: z.infer<typeof EnvelopeSchema>;
		try {
			envelope = EnvelopeSchema.parse(JSON.parse(result.output));
		} catch {
			throw new ScreenProblem("The screen driver answered with something unreadable.");
		}
		if (envelope.ok) return envelope.data;
		throw new ScreenProblem(
			envelope.error?.message ?? "The screen driver failed.",
			envelope.error?.code,
		);
	}

	async windows(): Promise<DriverWindow[]> {
		return z.array(DriverWindowSchema).parse(await this.#drive("list-windows"));
	}

	/** Everything there is to know about the window now. */
	async #read(id = this.#window()): Promise<View> {
		const started = Date.now();
		const snapshot = async (signal = this.signal, ...more: string[]) =>
			z.object({ tree: DriverNodeSchema, complete: z.boolean().default(true) }).parse(
				await this.#driveUntil(
					signal,
					"snapshot",
					"--window-id",
					id,
					"--include-bounds",
					"--max-depth",
					"40",
					// A folder of thousands of files takes longer than the driver's own 3 s.
					"--timeout-ms",
					"10000",
					...more,
				),
			);
		const noMenu = new AbortController();
		const whole = async () => {
			for (let attempt = 1; ; attempt++) {
				const read = await snapshot();
				// With an old Windows list open, the driver looks for a menu on the whole desktop for seconds.
				if (reachesDesktop(read.tree)) noMenu.abort();
				// An app that is busy changing pages sometimes answers with nothing, not even its own place.
				if (read.tree.bounds || attempt === 3) return read;
				await this.#pause(READ_GAP_MS * 5);
			}
		};
		const [windows, { tree, complete }, menu] = await Promise.all([
			this.windows(),
			whole(),
			// Most of the time there is none, which the driver reports as an error.
			snapshot(AbortSignal.any([this.signal, noMenu.signal]), "--surface", "menu").then(
				({ tree }) => tree,
				(error): DriverNode | undefined => {
					if (error instanceof ScreenProblem && (error.code || noMenu.signal.aborted))
						return undefined;
					throw error;
				},
			),
		]);
		const window = windows.find((window) => window.id === id);
		if (!window) throw new ScreenProblem("The window is closed.", "WINDOW_NOT_FOUND");
		const slow = Date.now() - started > SLOW_READ_MS;
		const list =
			!menu &&
			!hasOpenList(tree) &&
			this.#expected !== "menu" &&
			this.#memory.acted === id &&
			!windows.some((window) => window.is_focused)
				? await this.#popup(window.pid, windows)
				: undefined;
		const popup = menu ?? list;
		const elements = elementsOf(`${this.#deviceId} ${id}`, tree, popup, this.#memory.ids);
		const open = menu ? "menu" : elements.some(({ inMenu }) => inMenu) ? "list" : undefined;
		const outline = tree.bounds ?? window.bounds;
		const scale = Math.min(1, MAX_EDGE / Math.max(outline.width, outline.height, 1));
		return {
			window,
			complete,
			slow: slow || list !== undefined,
			outline,
			frame: { x: outline.x, y: outline.y, scale },
			elements,
			...(popup?.bounds && { menu: popup.bounds }),
			...(open && { open }),
		};
	}

	/** The list the app has in front, when the driver knows of no window there. */
	async #popup(pid: number, known: readonly DriverWindow[]): Promise<DriverNode | undefined> {
		const result = await this.#place.run(popupOperation(pid, known), this.signal);
		this.signal.throwIfAborted();
		return result.status === "ok" && result.op === "shell" ? popupOf(result.output) : undefined;
	}

	#window(): string {
		if (this.#windowId) return this.#windowId;
		throw new ScreenProblem("Say which window with window, or start an app first.");
	}

	async #current(): Promise<View> {
		if (!this.#view || this.#stale) {
			this.#view = await this.#read();
			this.#stale = false;
		}
		return this.#view;
	}

	/** Its elements have no place until it is back on the screen. */
	async #restore(): Promise<void> {
		await this.#drive("--headed", "focus-window", "--window-id", this.#window());
		await this.#pause(FILL_MS);
		this.#isMinimized = false;
		this.#view = undefined;
	}

	#use({ id, pid, minimized }: DriverWindow): void {
		this.#isMinimized = minimized;
		if (id !== this.#windowId) this.#view = undefined;
		this.#windowId = id;
		this.#known.set(id, pid);
		this.#memory.window = { deviceId: this.#deviceId, id };
	}

	#matching(windows: readonly DriverWindow[], wanted: string): DriverWindow | undefined {
		const name = wanted.toLowerCase();
		const byId = windows.find(({ id }) => id === name);
		if (byId) return byId;
		const matches = [
			windows.filter(({ title }) => title.toLowerCase() === name),
			windows.filter(({ title }) => title.toLowerCase().includes(name)),
			windows.filter(({ app_name }) => app_name.toLowerCase().includes(name)),
		].find((group) => group.length > 0);
		if (!matches || matches.length === 1) return matches?.[0];
		const focused = matches.find((window) => window.is_focused);
		if (focused) return focused;
		throw new ScreenProblem(
			`${matches.length} windows match ${JSON.stringify(wanted)}. Use an id: ${matches.map(titled).join(", ")}`,
		);
	}

	/** The window the call is about: the named one, else the one of the last call. */
	async open(wanted: string | undefined, startsElsewhere: boolean): Promise<DriverWindow[]> {
		const windows = await this.windows();
		this.#known = new Map(windows.map(({ id, pid }) => [id, pid]));
		if (wanted) {
			const window = this.#matching(windows, wanted);
			if (!window)
				throw new ScreenProblem(
					`No window matches ${JSON.stringify(wanted)}. Open windows: ${windows.map(titled).join(", ") || "none"}`,
				);
			this.#use(window);
		} else if (!startsElsewhere) {
			const last = this.#memory.window;
			const only = windows.length === 1 ? windows[0] : undefined;
			const window =
				windows.find(({ id }) => last?.deviceId === this.#deviceId && last.id === id) ?? only;
			if (window) this.#use(window);
		}
		return windows;
	}

	/** Brings the window to the front, unless something the agent did not ask for is there. */
	async #front(): Promise<void> {
		const id = this.#window();
		const windows = await this.windows();
		if (!windows.some((window) => window.id === id))
			throw new ScreenProblem("The window is closed.", "WINDOW_NOT_FOUND");
		const focused = windows.find((window) => window.is_focused);
		if (focused?.id === id) return;
		if (focused && !this.#known.has(focused.id))
			throw new ScreenProblem(
				`Another window opened: ${titled(focused)}. Use a window step to go on in it`,
			);
		// An open menu or list has the focus without being in the list, and closes when its window gets it.
		if (!focused && this.#memory.acted === id) return;
		await this.#drive("--headed", "focus-window", "--window-id", id);
	}

	/** Something can only be dropped on what is not covered, so windows that overlap go side by side. */
	async #showBoth(from: string, to: string): Promise<boolean> {
		await this.#drive("--headed", "focus-window", "--window-id", to);
		const windows = await this.windows();
		const [one, other] = [from, to].map((id) => windows.find((window) => window.id === id)?.bounds);
		if (!one || !other || !intersect(one, other)) return false;
		const [display] = z
			.array(z.object({ bounds: RectSchema }))
			.parse(await this.#drive("list-displays"));
		if (!display) return false;
		const width = Math.floor(display.bounds.width / 2);
		// Already side by side, and one of them does not get narrower.
		if (one.x === display.bounds.x && other.x === display.bounds.x + width) return false;
		const height = display.bounds.height - TASKBAR;
		for (const [index, id] of [from, to].entries()) {
			const x = display.bounds.x + index * width;
			await this.#drive("move-window", "--window-id", id, `--x=${x}`, `--y=${display.bounds.y}`);
			await this.#drive(
				"resize-window",
				"--window-id",
				id,
				`--width=${width}`,
				`--height=${height}`,
			);
		}
		this.#view = undefined;
		return true;
	}

	/** Takes the mouse and the keyboard, for this call and the ones after it. */
	async #act(...args: string[]): Promise<void> {
		this.#expected = undefined;
		await this.#front();
		await this.#drive("--headed", ...args);
		this.#memory.acted = this.#window();
		this.#stale = true;
	}

	/** Where an element or a position is on the screen. Waits for an element that is on its way. */
	async #locate(
		wanted: string,
		windowId = this.#window(),
	): Promise<{ x: number; y: number; role?: string }> {
		const elsewhere = windowId !== this.#windowId;
		const read = () => (elsewhere ? this.#read(windowId) : this.#current());
		const [, x, y] = POINT.exec(wanted) ?? [];
		if (x !== undefined && y !== undefined) {
			const { frame } = elsewhere ? await read() : (this.#view ?? (await read()));
			return {
				x: Math.round(frame.x + Number(x) / frame.scale),
				y: Math.round(frame.y + Number(y) / frame.scale),
			};
		}
		const { visible, role } = await this.#element(wanted, read, true);
		return { ...centre(visible as Rect), role };
	}

	/** The element, once it stays in one place. With `mustShow`, only one that can be clicked. */
	async #element(
		wanted: string,
		read: () => Promise<View> = () => this.#current(),
		mustShow = false,
	): Promise<Element> {
		const until = Date.now() + APPEAR_MS;
		let settled = !this.#stale;
		let previous: Element | undefined;
		let scrolled = false;
		for (;;) {
			const view = await read();
			// It is still opening, and the window may have a button of the same name.
			const isMissing = this.#expected && !view.open && Date.now() < until - APPEAR_MS + 1_000;
			const found = isMissing ? undefined : findElement(view.elements, wanted);
			if (found && "element" in found) {
				const { element } = found;
				if (element.id === wanted && element.name) this.names[wanted] = element.name;
				const still =
					settled ||
					view.slow ||
					(previous?.id === element.id &&
						JSON.stringify(previous.visible) === JSON.stringify(element.visible));
				previous = element;
				if (still && (element.visible || !mustShow)) {
					this.#expected = undefined;
					return element;
				}
				if (still && !scrolled && element.ref) {
					scrolled = true;
					settled = false;
					await this.#drive("scroll-to", element.ref).catch(() => undefined);
				} else if (still) throw new ScreenProblem(`${wanted} is scrolled away. Scroll to it first`);
			} else if (found && (!found.mayAppear || Date.now() >= until))
				throw new ScreenProblem(
					found.mayAppear ? `${found.problem} after ${APPEAR_MS / 1_000} s` : found.problem,
				);
			settled = false;
			this.#stale = true;
			await this.#pause(READ_GAP_MS);
		}
	}

	async #refOf(wanted: string): Promise<string> {
		const { ref } = await this.#element(wanted);
		if (!ref) throw new ScreenProblem(`${wanted} can only be used with the mouse`);
		return ref;
	}

	/** Through the app itself, without the mouse or the foreground. */
	async #background(...args: string[]): Promise<void> {
		const { effect } = ActionSchema.parse(await this.#drive(...args));
		if (effect === "not_observed")
			this.notes.push(`${args[0]} was accepted, but the app shows no effect of it.`);
		this.#stale = true;
	}

	async #waitFor(step: Step): Promise<void> {
		if (typeof step.wait === "number") {
			await this.#pause(step.wait * 1_000);
			this.#stale = true;
			return;
		}
		const wanted = step.wait as string;
		const seconds = step.seconds ?? 10;
		const until = Date.now() + seconds * 1_000;
		for (;;) {
			const { elements, window } = await this.#current();
			const found = step.state === undefined ? undefined : findElement(elements, wanted);
			const isSo =
				step.state === undefined
					? shows(elements, wanted) || window.title.toLowerCase().includes(wanted.toLowerCase())
					: found !== undefined &&
						"element" in found &&
						found.element.states.includes(step.state.toLowerCase());
			if (isSo !== (step.gone ?? false)) {
				// What just appeared can still move, as a renamed file does when its list sorts again.
				this.#stale = true;
				return;
			}
			if (Date.now() >= until) {
				const what = step.state === undefined ? wanted : `${wanted} ${step.state}`;
				throw new ScreenProblem(
					`${JSON.stringify(what)} ${step.gone ? "is still there" : "did not appear"} after ${seconds} s`,
				);
			}
			this.#stale = true;
			await this.#pause(READ_GAP_MS * 2);
		}
	}

	async #start(step: Step): Promise<void> {
		const before = await this.windows();
		const known = new Set(before.map(({ id }) => id));
		const focused = before.find((window) => window.is_focused)?.id;
		await this.#ask({
			op: "screen-start",
			path: step.start as string,
			args: step.args ?? [],
			env: step.env ?? {},
			...(step.cwd && { cwd: step.cwd }),
		});
		const started = Date.now();
		while (Date.now() - started < START_MS) {
			await this.#pause(READ_GAP_MS * 2);
			const windows = await this.windows();
			const opened = windows.filter(({ id }) => !known.has(id));
			const front = windows.find((window) => window.is_focused);
			// An app that runs already may show the window it has.
			const window =
				opened.find((window) => window.is_focused) ??
				opened[0] ??
				(Date.now() - started > FOCUS_CHANGE_MS && front?.id !== focused ? front : undefined);
			if (!window) continue;
			for (const { id, pid } of opened) this.#known.set(id, pid);
			this.#use(window);
			this.#memory.acted = undefined;
			this.#stale = true;
			this.#filledAt = Date.now() + FILL_MS;
			return;
		}
		throw new ScreenProblem(`it was started, but no window opened within ${START_MS / 1_000} s`);
	}

	async #openWindow(wanted: string, seconds = 10): Promise<void> {
		const until = Date.now() + seconds * 1_000;
		for (;;) {
			const window = this.#matching(await this.windows(), wanted);
			if (window) {
				if (window.id === wanted) this.names[wanted] = window.title;
				return this.#use(window);
			}
			if (Date.now() >= until)
				throw new ScreenProblem(`no window ${JSON.stringify(wanted)} opened within ${seconds} s`);
			await this.#pause(READ_GAP_MS * 2);
		}
	}

	async #close(): Promise<void> {
		const id = this.#window();
		await this.#act("press", "alt+f4", "--force");
		const until = Date.now() + APPEAR_MS;
		while (Date.now() < until) {
			await this.#pause(READ_GAP_MS * 2);
			if (!(await this.windows()).some((window) => window.id === id)) {
				this.#windowId = undefined;
				this.#view = undefined;
				this.#memory.window = undefined;
				return;
			}
		}
		throw new ScreenProblem("the window is still open. It may be asking something");
	}

	/** Puts text where the cursor is. */
	async #type(typed: string): Promise<void> {
		this.#expected = undefined;
		// The field may be opening, as when a file is renamed.
		const until = Date.now() + 700;
		let field: Element | undefined;
		do {
			this.#stale = true;
			const { elements } = await this.#current();
			field = elements.find(
				({ ref, role, states }) => ref && states.includes("focused") && TEXT_ROLES.test(role),
			);
		} while (!field && Date.now() < until);
		if (field?.ref) {
			await this.#front();
			// Through the app itself where that works: keystrokes can get lost when they come this fast.
			const inserted = await this.#drive("type", "--", field.ref, typed).then(
				() => true,
				(error) => {
					if (error instanceof ScreenProblem && error.code) return false;
					throw error;
				},
			);
			this.#stale = true;
			if (inserted) return this.#checkTyped(field.id, typed);
			if (!/[\r\n]/u.test(typed)) {
				await this.#act("type", "--", field.ref, typed);
				return this.#checkTyped(field.id, typed);
			}
		}
		await this.#drive("--headed", "clipboard-set", "--", typed);
		await this.#act("press", "ctrl+v");
		this.notes.push("The text was pasted, so the clipboard now holds it.");
	}

	/** Not for a field that keeps its text to itself, such as one for a password. */
	async #checkTyped(id: string, typed: string): Promise<void> {
		const wanted = oneLine(typed).toLowerCase();
		const until = Date.now() + 1_000;
		for (;;) {
			const field = (await this.#current()).elements.find((element) => element.id === id);
			if (!field?.value || field.value.toLowerCase().includes(wanted)) return;
			if (Date.now() >= until)
				throw new ScreenProblem(`the field shows ${JSON.stringify(short(field.value))}`);
			this.#stale = true;
			await this.#pause(READ_GAP_MS);
		}
	}

	async #perform(step: Step, verb: Verb): Promise<void> {
		const at = async (wanted: string) => {
			const { x, y } = await this.#locate(wanted);
			return `--xy=${x},${y}`;
		};
		const held = (step.with ?? "")
			.split("+")
			.filter(Boolean)
			.flatMap((key) => ["--modifiers", driverKey(key.trim())]);
		switch (verb) {
			case "click": {
				if (step.background) return this.#background("click", await this.#refOf(step.click ?? ""));
				const { x, y, role } = await this.#locate(step.click ?? "");
				const opens = role === "combobox" && !this.#view?.open;
				await this.#act("mouse-click", `--xy=${x},${y}`, ...held);
				if (opens) this.#expected = "list";
				return;
			}
			case "double_click":
				return this.#act("mouse-click", await at(step.double_click ?? ""), "--count", "2", ...held);
			case "right_click":
				await this.#act("mouse-click", await at(step.right_click ?? ""), "--button", "right");
				this.#expected = "menu";
				return;
			case "hover":
				await this.#act("hover", await at(step.hover ?? ""));
				return this.#pause(TOOLTIP_MS);
			case "drag": {
				const target = step.to_window && this.#matching(await this.windows(), step.to_window);
				if (step.to_window && !target)
					throw new ScreenProblem(`no window matches ${JSON.stringify(step.to_window)}`);
				const moved = target && (await this.#showBoth(this.#window(), target.id));
				if (moved && [step.drag, step.to].some((place) => POINT.test(place ?? "")))
					throw new ScreenProblem(
						"the windows overlapped and are side by side now, so look again before you use positions",
					);
				const from = await this.#locate(step.drag ?? "");
				const to = await this.#locate(step.to ?? "", target ? target.id : undefined);
				return this.#act(
					"drag",
					`--from-xy=${from.x},${from.y}`,
					`--to-xy=${to.x},${to.y}`,
					"--timeout-ms",
					"8000",
				);
			}
			case "scroll": {
				const { outline } = await this.#current();
				const { x, y } = step.on ? await this.#locate(step.on) : centre(outline);
				return this.#act(
					"mouse-wheel",
					`--x=${x}`,
					`--y=${y}`,
					`--dy=${-(step.scroll ?? 0)}`,
					...held,
				);
			}
			case "type":
				if (step.into) await this.#act("mouse-click", await at(step.into));
				return this.#type(step.type ?? "");
			case "set":
				return this.#background(
					"set-value",
					"--",
					await this.#refOf(step.on ?? ""),
					step.set ?? "",
				);
			case "key":
				for (const combo of (step.key ?? "").split(/\s+/u))
					await this.#act("press", "--", driverKey(combo));
				return;
			case "check":
			case "uncheck":
				return this.#background(verb, await this.#refOf(step[verb] ?? ""));
			case "wait":
				return this.#waitFor(step);
			case "window":
				return this.#openWindow(step.window ?? "", step.seconds);
			case "start":
				return this.#start(step);
			case "close":
				return this.#close();
		}
	}

	async #takeScreen(): Promise<void> {
		const taken = await this.screens.lock.take(this.#deviceId, this.user, this.signal, this.onWait);
		if ("isNew" in taken) {
			// What was open belongs to whoever had the screen in between.
			if (taken.isNew) this.#memory.acted = undefined;
			return;
		}
		throw new ScreenProblem(
			`${JSON.stringify(taken.holder.title)} is using the screen of ${this.machine.name} and keeps it until its turn ends. Looking, pictures, set, check, uncheck and click with background: true work meanwhile. Otherwise do something else first and try again later`,
		);
	}

	/** Runs the steps up to the first that fails. Returns what went wrong. */
	async perform(steps: readonly { step: Step; verb: Verb }[]): Promise<string | undefined> {
		let at = 0;
		try {
			for (const { step, verb } of steps) {
				if (usesScreen(step, verb)) {
					await this.#takeScreen();
					if (this.#isMinimized && verb !== "start") await this.#restore();
				}
				await this.#perform(step, verb);
				at++;
			}
			return undefined;
		} catch (error) {
			if (!(error instanceof ScreenProblem)) throw error;
			const failed = steps[at] as { step: Step; verb: Verb };
			const rest = steps.length - at - 1;
			return [
				`Step ${at + 1} of ${steps.length} failed: ${wordsOf(failed.step, failed.verb)}: ${error.message.replace(/\.$/u, "")}.`,
				at === 0 ? "" : at === 1 ? " Step 1 was done." : ` Steps 1 to ${at} were done.`,
				rest === 0 ? "" : ` ${rest === 1 ? "The last one was" : `The last ${rest} were`} not run.`,
			].join("");
		}
	}

	/**
	 * Goes on in what the app has in front now: a dialog that it opened, or the window under one that
	 * closed.
	 */
	async #follow(): Promise<void> {
		const windows = await this.windows();
		const front = windows.find((window) => window.is_focused);
		if (front?.pid !== this.#known.get(this.#window())) return;
		const isClosed = !windows.some(({ id }) => id === this.#windowId);
		if (front && (isClosed || !this.#known.has(front.id))) this.#use(front);
	}

	/** Waits until two reads in a row are the same. */
	async settle(acted: boolean): Promise<boolean> {
		if (!this.#windowId) return true;
		if (!acted) return this.#quiet(false);
		const id = this.#windowId;
		let isQuiet = true;
		try {
			isQuiet = await this.#quiet(true);
		} catch (error) {
			if (!(error instanceof ScreenProblem) || error.code !== "WINDOW_NOT_FOUND") throw error;
			// The window under it needs a moment to come to the front.
			await this.#pause(READ_GAP_MS * 3);
			await this.#follow();
			if (this.#windowId === id) throw error;
			return this.#quiet(true);
		}
		await this.#follow();
		return this.#windowId === id ? isQuiet : this.#quiet(true);
	}

	async #quiet(acted: boolean): Promise<boolean> {
		const started = Date.now();
		const told = this.#memory.told.get(this.#windowKey(this.#window()));
		const face = ({ window, elements }: View) =>
			JSON.stringify([
				window.title,
				window.bounds,
				elements.map(({ id, value, states, visible }) => [id, value, states, visible]),
			]);
		let last: string | undefined;
		for (;;) {
			const now = Date.now() - started;
			const view = await this.#current();
			const next = face(view);
			if ((next === last || view.slow) && Date.now() >= this.#filledAt) {
				const reacted = !told || !acted || this.#differs(told, view.elements);
				if (reacted || now >= REACTION_MS) return true;
			}
			last = next;
			if (now >= QUIET_LIMIT_MS) return false;
			await this.#pause(READ_GAP_MS);
			this.#stale = true;
		}
	}

	#differs(before: Element[], after: Element[]): boolean {
		const { added, gone, changed, moved } = changesBetween(before, after);
		return added.length + gone.length + changed.length > 0 || moved;
	}

	#windowKey(id: string): string {
		return `${this.#deviceId} ${id}`;
	}

	/** What there is to tell about the window, all of it or since the agent was last told. */
	async report(
		whole: boolean,
		find: string | undefined,
	): Promise<{ text: string; window?: string }> {
		const windows = await this.windows();
		const opened = windows.filter(({ id }) => !this.#known.has(id));
		const lines: string[] = [];
		if (!this.#windowId) {
			lines.push(`Open windows: ${windows.map(titled).join(", ") || "none"}`);
			return { text: lines.join("\n") };
		}
		const view = await this.#current();
		const { window, complete, elements, frame, outline, open } = view;
		const openFirst = (some: Element[]) =>
			some.toSorted((a, b) => Number(b.inMenu) - Number(a.inMenu));
		const key = this.#windowKey(window.id);
		const told = this.#memory.told.get(key);
		this.#memory.told.set(key, elements);
		const size = (length: number) => Math.round(length * frame.scale);
		lines.push(
			`${titled(window)} ${size(outline.width)}x${size(outline.height)}${window.minimized ? " minimized" : ""}${open ? `, a ${open} is open` : ""}`,
		);
		if (opened.length > 0) lines.push(`Also opened: ${opened.map(titled).join(", ")}`);
		if (!complete) lines.push("Only a part of it could be read. A picture shows the rest.");
		const line = (element: Element) => lineOf(element, frame);
		if (whole || !told) {
			const wanted = find?.toLowerCase() ?? "";
			const all = openFirst(elements).map(line);
			const found = openFirst(elements)
				.filter(
					(element) =>
						element.text.includes(wanted) || line(element).toLowerCase().includes(wanted),
				)
				.map(line);
			if (elements.length === 0)
				lines.push("The app names no elements. Use a picture and positions.");
			// What there is instead is always the next question.
			else if (found.length === 0) lines.push(`Nothing contains ${JSON.stringify(find)}. It has:`);
			lines.push(capped(found.length > 0 ? found : all, LOOK_CHARS, "Narrow it down with find."));
			return { text: lines.join("\n"), window: window.title };
		}
		const { added, gone, changed, moved, reordered } = changesBetween(told, elements);
		const left = gone.filter(({ inMenu }) => !inMenu);
		const changes = [
			...openFirst(changed).map((element) => `changed ${line(element)}`),
			...openFirst(added).map((element) => `new ${line(element)}`),
			...(gone.length > left.length && !open ? ["The menu or list closed."] : []),
			...(left.length > 8
				? [`gone ${left.length} elements`]
				: left.map(({ id, role, name }) => `gone ${id} ${role} ${JSON.stringify(name)}`)),
			...(reordered.length > 0
				? [
						`new order: ${reordered.map(({ id, name }) => `${id} ${JSON.stringify(name)}`).join(", ")}`,
					]
				: []),
			...(moved && added.length + gone.length + changed.length + reordered.length === 0
				? ["Elements moved, nothing else changed. Their ids still work."]
				: []),
		];
		lines.push(
			changes.length > 0
				? capped(changes, CHANGE_CHARS, "Look at the window for all of them.")
				: "Nothing changed in its elements. Only a picture shows what they leave out.",
		);
		return { text: lines.join("\n"), window: window.title };
	}

	/** The window as it is on the screen while the agent has that, and else drawn by itself. */
	async picture(part: string | true) {
		const { window, outline, frame, elements, menu } = await this.#current();
		const hasScreen = this.screens.lock.holder(this.#deviceId)?.sessionId === this.user.sessionId;
		const isOnScreen =
			hasScreen && !window.minimized && (window.is_focused || this.#memory.acted === window.id);
		const whole = {
			...outline,
			// A menu may hang out of the window. Its left and top stay, because positions count from there.
			width: Math.max(outline.width, menu && isOnScreen ? menu.x + menu.width - outline.x : 0),
			height: Math.max(outline.height, menu && isOnScreen ? menu.y + menu.height - outline.y : 0),
		};
		let region: Rect = whole;
		let edge = Math.round(Math.max(whole.width, whole.height) * frame.scale);
		let where = "";
		const [, ...sides] = REGION.exec(part === true ? "" : part) ?? [];
		if (sides.length === 4) {
			const [x = 0, y = 0, width = 0, height = 0] = sides.map((side) => Number(side) / frame.scale);
			region = { x: frame.x + x, y: frame.y + y, width, height };
			where = ` Its corner is ${sides[0]},${sides[1]} in the window.`;
			edge = MAX_EDGE;
		} else if (part !== true) {
			const found = findElement(elements, part);
			if (!("element" in found)) throw new ScreenProblem(`No picture: ${found.problem}.`);
			const { visible } = found.element;
			if (!visible) throw new ScreenProblem(`No picture: ${part} is scrolled away.`);
			const margin = 12;
			region = {
				x: visible.x - margin,
				y: visible.y - margin,
				width: visible.width + 2 * margin,
				height: visible.height + 2 * margin,
			};
			where = ` Its corner is ${Math.round((region.x - frame.x) * frame.scale)},${Math.round((region.y - frame.y) * frame.scale)} in the window.`;
			edge = MAX_EDGE;
		}
		const origin = isOnScreen ? { x: 0, y: 0 } : outline;
		const taken = await this.#ask({
			op: "screen-picture",
			thread: this.#thread,
			...(isOnScreen ? {} : { windowId: window.id }),
			region: {
				x: Math.round(region.x - origin.x),
				y: Math.round(region.y - origin.y),
				width: Math.max(1, Math.round(region.width)),
				height: Math.max(1, Math.round(region.height)),
			},
			maxEdge: Math.max(1, edge),
		});
		if (taken.op !== "screen-picture") throw new ScreenProblem("The picture did not arrive.");
		return {
			image: { type: "image" as const, mimeType: taken.mimeType, data: taken.data },
			text: `Picture: ${taken.width}x${taken.height}.${where}`,
		};
	}
}

const DESCRIPTION = `See and operate Windows apps on a machine of agents, with real mouse and keyboard. Without steps it lists the open windows, or the elements of window: id, role, name, centre x,y in the window, state.

With steps it runs them in order, waits until the window is quiet, and returns only what changed. Put everything you already know into one call, up to a wait that proves the result, for example [{"right_click":"a.txt"},{"click":"Rename"},{"type":"b"},{"key":"enter"},{"wait":"b.txt"}]. Elements are waited for by themselves, so add no pauses. It stops at the first step that fails or when another window opens, and says what was done.

Ids stay valid while the element exists. Take a picture only for what elements do not say: colours, drawings, tooltips, unnamed controls, or when nothing seems to change.`;

const PARAMETERS = {
	type: "object",
	properties: {
		machine: {
			...MACHINE_PARAMETER,
			description: "Needed only when the project has more than one such machine.",
		},
		window: {
			type: "string",
			description:
				"Id or part of the title. Default for steps, find and picture: the last one used.",
		},
		find: { type: "string", description: "List only elements that contain this text." },
		steps: {
			type: "array",
			maxItems: MAX_STEPS,
			items: {
				type: "object",
				additionalProperties: false,
				description:
					"One action, with the fields that belong to it. An element is an id, its exact name (items of an open menu or list too), role:name, or x,y.",
				properties: {
					click: { type: "string" },
					double_click: { type: "string" },
					right_click: { type: "string" },
					hover: { type: "string" },
					with: { type: "string", description: "Keys held during a click, such as ctrl." },
					background: {
						type: "boolean",
						description:
							"Click a button through the app, without the mouse, while another thread has the screen.",
					},
					drag: { type: "string" },
					to: { type: "string" },
					to_window: { type: "string", description: "When to is in another window." },
					scroll: { type: "number", description: "Lines down, negative for up. on: where." },
					on: { type: "string", description: "The element for scroll and set." },
					type: {
						type: "string",
						description:
							"Text at the cursor. into: click that first. What is there stays; set replaces it.",
					},
					into: { type: "string" },
					set: { type: "string", description: "Replaces all text of the element in on." },
					key: {
						type: "string",
						description: "Such as ctrl+shift+n, or several: down down enter.",
					},
					check: { type: "string" },
					uncheck: { type: "string" },
					wait: {
						type: ["string", "number"],
						description:
							"Text to appear, or to go with gone. With state (checked, selected, disabled…) an element to have it. A number is a pause in seconds.",
					},
					gone: { type: "boolean" },
					state: { type: "string" },
					seconds: { type: "number", description: "Limit for wait and window. Default 10." },
					window: { type: "string", description: "Go on in this window, once it is open." },
					start: {
						type: "string",
						description: "Program, document or ms-settings: page. Goes on in its window.",
					},
					args: { type: "array", items: { type: "string" } },
					env: { type: "object", additionalProperties: { type: "string" } },
					cwd: { type: "string" },
					close: { type: "boolean", enum: [true], description: "Close the window." },
				},
			},
		},
		picture: {
			type: ["boolean", "string"],
			description:
				"Also return a picture of the window as it is in the end: true, or only a part: an element or x,y,width,height.",
		},
	},
	additionalProperties: false,
};

const InputSchema = z.object({
	machine: z.string().optional(),
	window: target.optional(),
	find: z.string().trim().min(1).optional(),
	steps: z.array(StepSchema).max(MAX_STEPS).optional(),
	picture: z.union([z.boolean(), target]).optional(),
});

/** `machines` are those whose screen this conversation may use now, with its home first. */
export function screenToolFor(options: {
	screens: Screens;
	user(machine: ScreenMachine): ScreenUser;
	/** What stays the same for as long as the agent remembers what it saw. */
	agent(): object;
	machines(): ScreenMachine[];
}): HostToolRegistration {
	const pick = (name: string | undefined): ScreenMachine => {
		const machines = options.machines();
		const wanted = name?.trim().toLowerCase();
		const machine = wanted
			? machines.find((entry) => entry.name.toLowerCase() === wanted)
			: machines.length === 1
				? machines[0]
				: undefined;
		if (machine) return machine;
		if (machines.length === 0)
			throw new ScreenProblem(
				"No machine here offers its screen. It has to be connected, and set up for agents with Setup-MicaVm.ps1.",
			);
		throw new ScreenProblem(
			`Name one of these machines: ${machines.map((entry) => entry.name).join(", ")}.`,
		);
	};
	return {
		name: SCREEN_TOOL_NAME,
		label: "Screen",
		description: DESCRIPTION,
		// Two calls at once would mix their steps on one keyboard.
		sequential: true,
		parameters: PARAMETERS,
		execute: async (params, signal, _context, update): Promise<HostToolResult> => {
			try {
				const input = InputSchema.safeParse(params);
				if (!input.success)
					throw new ScreenProblem(
						`These parameters are not right: ${z.prettifyError(input.error)}. Nothing was done.`,
					);
				const { machine: name, window, find, steps: given = [], picture } = input.data;
				const steps = given.map((step) => ({ step, verb: verbOf(step) }));
				const machine = pick(name);
				const call = new ScreenCall(
					options.screens,
					options.user(machine),
					machine,
					options.agent(),
					signal,
					(holder) =>
						update?.(`Waiting for the screen of ${machine.name}, which "${holder.title}" is using`),
				);
				const first = steps[0]?.verb;
				const onlyLists = steps.length === 0 && !find && !picture;
				await call.open(window, onlyLists || first === "start" || first === "window");
				const failure = await call.perform(steps);
				const parts: string[] = [];
				if (failure) parts.push(failure);
				parts.push(...call.notes);
				let title: string | undefined;
				let image: Awaited<ReturnType<ScreenCall["picture"]>>["image"] | undefined;
				try {
					const acted = steps.some(({ step, verb }) => usesScreen(step, verb) || verb === "set");
					if (steps.length > 0 && !(await call.settle(acted)))
						parts.push("The window keeps changing, so this is how it was just now.");
					const report = await call.report(steps.length === 0 || find !== undefined, find);
					parts.push(report.text);
					title = report.window;
					if (picture) {
						const taken = await call.picture(picture);
						image = taken.image;
						parts.push(taken.text);
					}
				} catch (error) {
					if (!(error instanceof ScreenProblem)) throw error;
					parts.push(
						error.code === "WINDOW_NOT_FOUND"
							? `The window is closed now. Open windows: ${(await call.windows()).map(titled).join(", ") || "none"}`
							: error.message,
					);
				}
				const details: ScreenDetails = {
					machine: machine.name,
					...(title ? { window: title } : {}),
					...(Object.keys(call.names).length > 0 ? { names: call.names } : {}),
				};
				return {
					output: parts.join("\n"),
					isError: failure !== undefined,
					details,
					...(image ? { images: [image] } : {}),
				};
			} catch (error) {
				if (signal.aborted) return { output: "Cancelled.", isError: true };
				if (error instanceof ScreenProblem) return { output: error.message, isError: true };
				throw error;
			}
		},
	};
}
