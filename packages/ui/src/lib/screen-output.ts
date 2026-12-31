import { SCREEN_TOOL_NAME, type ScreenDetails, ScreenDetailsSchema } from "@mica/protocol";

export function asScreenDetails(toolName: string, details: unknown): ScreenDetails | undefined {
	return toolName === SCREEN_TOOL_NAME ? ScreenDetailsSchema.safeParse(details).data : undefined;
}

/** One action in words. Some, such as closing a window, have nothing they are aimed at. */
export type ScreenStep = { verb: string; target?: string };

const VERBS: Record<string, string> = {
	click: "Click",
	double_click: "Double-click",
	right_click: "Right-click",
	hover: "Hover over",
	type: "Type",
	key: "Press",
	check: "Check",
	uncheck: "Uncheck",
	window: "Go to window",
	start: "Start",
};

function stepOf(value: unknown, names: Record<string, string> = {}): ScreenStep[] {
	if (typeof value !== "object" || value === null) return [];
	const step = value as Record<string, unknown>;
	const text = (key: string): string => {
		const given = step[key];
		return typeof given === "string" ? (names[given] ?? given) : String(given ?? "");
	};
	if ("drag" in step) return [{ verb: "Drag", target: `${text("drag")} to ${text("to")}` }];
	if ("set" in step) return [{ verb: "Set", target: `${text("on")} to ${text("set")}` }];
	if ("scroll" in step)
		return [{ verb: Number(step.scroll) < 0 ? "Scroll up" : "Scroll down", target: text("on") }];
	if ("wait" in step) {
		if (typeof step.wait === "number") return [{ verb: "Wait", target: `${step.wait} s` }];
		const state = step.state ? ` ${text("state")}` : "";
		return [
			{ verb: step.gone ? "Wait until gone" : "Wait for", target: `${text("wait")}${state}` },
		];
	}
	if ("close" in step) return [{ verb: "Close window" }];
	const key = Object.keys(VERBS).find((key) => key in step);
	if (!key) return [];
	const target = key === "start" ? text(key).split(/[\\/]/u).at(-1) : text(key);
	return [
		...(step.into ? [{ verb: "Click", target: text("into") }] : []),
		{
			verb: VERBS[key] as string,
			target: step.with ? `${text(key)} with ${text("with")}` : target,
		},
	];
}

/** What an agent did on a screen, in order. */
export function screenSteps(
	toolName: string,
	args: Record<string, unknown>,
	details?: unknown,
): ScreenStep[] {
	if (toolName !== SCREEN_TOOL_NAME || !Array.isArray(args.steps)) return [];
	const names = asScreenDetails(toolName, details)?.names;
	return args.steps.flatMap((step) => stepOf(step, names));
}

/** The same in one line, or the window that it only looked at. */
export function screenSummary(
	args: Record<string, unknown>,
	details: ScreenDetails | undefined,
): string | undefined {
	const steps = screenSteps(SCREEN_TOOL_NAME, args, details).map(({ verb, target }, index) =>
		[index === 0 ? verb : verb.toLowerCase(), target].filter(Boolean).join(" "),
	);
	if (steps.length > 0) return steps.join(", ");
	return details?.window ?? (typeof args.window === "string" ? args.window : undefined);
}
