import { expect, test } from "bun:test";
import { screenSteps } from "./screen-output.ts";
import { callPlace, liveOutput, toolArgumentSummary } from "./tool-output.ts";

const details = { machine: "VM", window: "Files", names: { e12: "Rename" } };

test("each action is said in words, with the name behind an id", () => {
	const steps = [
		{ start: "C:\\Repos\\app.exe" },
		{ right_click: "a.txt" },
		{ click: "e12" },
		{ click: "b.txt", with: "ctrl" },
		{ type: "c.txt", into: "Name" },
		{ key: "ctrl+a" },
		{ drag: "a.txt", to: "Beta" },
		{ set: "x", on: "Search" },
		{ scroll: -3 },
		{ wait: "a.txt", gone: true },
		{ wait: "e12", state: "checked" },
		{ wait: 2 },
		{ close: true },
		{ nonsense: 1 },
	];
	expect(
		screenSteps("screen", { steps }, details).map(({ verb, target }) => `${verb}|${target ?? ""}`),
	).toEqual([
		"Start|app.exe",
		"Right-click|a.txt",
		"Click|Rename",
		"Click|b.txt with ctrl",
		"Click|Name",
		"Type|c.txt",
		"Press|ctrl+a",
		"Drag|a.txt to Beta",
		"Set|Search to x",
		"Scroll up|",
		"Wait until gone|a.txt",
		"Wait for|Rename checked",
		"Wait|2 s",
		"Close window|",
	]);
	expect(screenSteps("other", { steps })).toEqual([]);
});

test("a row says what was done, or which window was looked at", () => {
	const steps = [{ right_click: "a.txt" }, { click: "e12" }];
	expect(toolArgumentSummary("screen", { steps }, details)).toBe("Right-click a.txt, click Rename");
	expect(toolArgumentSummary("screen", { picture: true }, details)).toBe("Files");
	expect(toolArgumentSummary("screen", {})).toBeUndefined();
});

test("the machine is named although the agent did not, except at home", () => {
	expect(callPlace("screen", {}, undefined, details)).toBe("VM");
	expect(callPlace("screen", { machine: "VM" })).toBe("VM");
	expect(callPlace("screen", {}, "VM", details)).toBeUndefined();
});

test("waiting for the screen of another thread is shown while it lasts", () => {
	const text = 'Waiting for the screen of VM, which "Other" is using';
	expect(
		liveOutput({
			toolCallId: "1",
			toolName: "screen",
			status: "running",
			partialResult: { content: [{ type: "text", text }] },
		} as never),
	).toBe(text);
});
