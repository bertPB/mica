/**
 * A tool is allowed to answer with a picture.
 *
 * An MCP screenshot is the ordinary case, and every path here used to keep only the
 * text parts. A result made entirely of an image arrived as no output at all, so the
 * card showed an empty answer while the model had been handed the picture.
 *
 * Three paths carry a result to a card and all three had the same hole: the live
 * event, a history page, and a deferred result fetched when a card is opened.
 */
import { describe, expect, test } from "bun:test";
import type { ChatMessage, SessionEvent } from "@mica/protocol";
import {
	applyLoadedToolResult,
	applySessionEvent,
	emptyTimeline,
	toolsFromHistory,
} from "./timeline.ts";

const PIXEL = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

const resultMessage = (
	parts: ChatMessage["content"],
): Extract<ChatMessage, { role: "toolResult" }> => ({
	id: "msg:1",
	index: 1,
	timestamp: 0,
	role: "toolResult",
	toolCallId: "call-1",
	toolName: "mcp",
	isError: false,
	content: parts,
});

describe("a tool that answers with a picture", () => {
	test("the live event carries it to the card", () => {
		const event: SessionEvent = {
			type: "tool.end",
			toolCallId: "call-1",
			toolName: "mcp",
			isError: false,
			images: [{ type: "image", mimeType: "image/gif", data: PIXEL }],
		};
		const timeline = applySessionEvent(emptyTimeline(), event);
		expect(timeline.tools["call-1"]?.images).toEqual([
			{ type: "image", mimeType: "image/gif", data: PIXEL },
		]);
	});

	test("a history page carries it too, so a reload shows the same thing", () => {
		const tools = toolsFromHistory({}, [
			resultMessage([
				{ type: "text", text: "here it is" },
				{ type: "image", mimeType: "image/gif", data: PIXEL },
			]),
		]);
		expect(tools["call-1"]?.output).toBe("here it is");
		expect(tools["call-1"]?.images).toHaveLength(1);
	});

	test("a result fetched when the card is opened carries it", () => {
		const timeline = applyLoadedToolResult(
			emptyTimeline(),
			resultMessage([{ type: "image", mimeType: "image/png", data: PIXEL }]),
		);
		expect(timeline.tools["call-1"]?.images).toHaveLength(1);
	});

	/* A result with no picture must not grow an empty list for every tool call. */
	test("a plain text result carries no image field at all", () => {
		const tools = toolsFromHistory({}, [resultMessage([{ type: "text", text: "just words" }])]);
		expect(tools["call-1"]?.images).toBeUndefined();
	});
});
