/**
 * An extension asks whether there is a UI before it says anything at all.
 *
 * Binding nothing does not make an extension quiet, it makes it silent: `/mcp` runs,
 * gathers the status it was asked for, finds no UI to put it in, and returns as
 * though nothing happened. The whole MCP adapter is written that way — fifteen
 * `notify` calls, each behind a `hasUI` guard.
 */
import { describe, expect, test } from "bun:test";
import { createExtensionUi } from "./extension-ui.ts";

type Notice = { message: string; level: "info" | "warning" | "error" };

function ui(): { ui: ReturnType<typeof createExtensionUi>; seen: Notice[] } {
	const seen: Notice[] = [];
	return {
		ui: createExtensionUi({ notify: (message, level) => seen.push({ message, level }) }),
		seen,
	};
}

describe("the UI an extension is given", () => {
	test("passes a notice through with its level", () => {
		const { ui: context, seen } = ui();

		context.notify("MCP not initialized", "error");

		expect(seen).toEqual([{ message: "MCP not initialized", level: "error" }]);
	});

	test("a notice with no level is information", () => {
		const { ui: context, seen } = ui();

		context.notify("2 servers connected");

		expect(seen[0]?.level).toBe("info");
	});

	/*
	 * A question this client cannot ask still has to be answered. Answering "no"
	 * quietly would leave an extension reporting that the person declined something
	 * they were never shown.
	 */
	test("a question it cannot ask is declined out loud", async () => {
		const { ui: context, seen } = ui();

		expect(await context.select("Pick a server", ["a", "b"])).toBeUndefined();
		expect(await context.confirm("Remove it?", "This cannot be undone")).toBe(false);
		expect(await context.input("Paste the token")).toBeUndefined();

		expect(seen).toHaveLength(3);
		expect(seen.every((notice) => notice.level === "warning")).toBe(true);
		// The title is carried, so the reader knows what went unanswered.
		expect(seen[0]?.message).toContain("Pick a server");
		expect(seen[2]?.message).toContain("Paste the token");
	});

	test("the terminal's own furniture is accepted and ignored", () => {
		const { ui: context, seen } = ui();

		// A missing method would be a TypeError inside the agent; an extension setting
		// a footer must not be able to take a session down.
		expect(() => {
			context.setStatus("mcp", "2 servers");
			context.setTitle("mica");
			context.setWorkingMessage("thinking");
			context.setToolsExpanded(true);
			context.onTerminalInput(() => undefined)();
		}).not.toThrow();
		expect(context.getEditorText()).toBe("");
		expect(context.getAllThemes()).toEqual([]);
		expect(seen).toEqual([]);
	});

	test("a component it cannot draw is refused rather than left waiting", async () => {
		const { ui: context } = ui();

		await expect(context.custom(() => ({}) as never)).rejects.toThrow(/terminal component/);
	});
});
