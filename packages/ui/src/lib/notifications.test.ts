import { describe, expect, test } from "bun:test";
import type { SessionNotice } from "@mica/protocol";
import { GUI_SETTING_DEFAULTS, type GuiSettings } from "./gui-settings.ts";
import { noticeIsWorthRaising, noticeWording, unreadFavicon } from "./notifications.ts";

const settings = (over: Partial<GuiSettings> = {}): GuiSettings => ({
	...GUI_SETTING_DEFAULTS,
	...over,
});

const notice = (kind: SessionNotice["kind"], detail?: string): SessionNotice => ({
	type: "session.notice",
	sessionId: "s1",
	kind,
	...(detail !== undefined ? { detail } : {}),
});

describe("deciding whether a notice is worth raising", () => {
	test("raises a notice about a session that is not on screen", () => {
		expect(
			noticeIsWorthRaising(notice("turn.finished"), settings(), {
				selected: false,
				watched: true,
			}),
		).toBe(true);
	});

	test("says nothing about the session you are reading right now", () => {
		expect(
			noticeIsWorthRaising(notice("turn.finished"), settings(), {
				selected: true,
				watched: true,
			}),
		).toBe(false);
	});

	/*
	 * Both halves matter. A selected session in a background tab is a session you cannot
	 * see, so it is worth a mark.
	 */
	test("raises a notice about the selected session when the page is not on screen", () => {
		expect(
			noticeIsWorthRaising(notice("turn.finished"), settings(), {
				selected: true,
				watched: false,
			}),
		).toBe(true);
	});

	test("a switch that is off silences its own kind", () => {
		const off = settings({ notifyOnTurnEnd: false });
		const audience = { selected: false, watched: false };
		expect(noticeIsWorthRaising(notice("turn.finished"), off, audience)).toBe(false);
		expect(noticeIsWorthRaising(notice("turn.failed"), off, audience)).toBe(true);
		expect(noticeIsWorthRaising(notice("decision.waiting"), off, audience)).toBe(true);
	});

	test("a question reads its own switch", () => {
		const audience = { selected: false, watched: false };
		expect(
			noticeIsWorthRaising(
				notice("question.asked"),
				settings({ notifyOnQuestion: false }),
				audience,
			),
		).toBe(false);
		expect(noticeIsWorthRaising(notice("question.asked"), settings(), audience)).toBe(true);
	});

	test("each kind reads its own switch", () => {
		const audience = { selected: false, watched: false };
		expect(
			noticeIsWorthRaising(notice("turn.failed"), settings({ notifyOnFailure: false }), audience),
		).toBe(false);
		expect(
			noticeIsWorthRaising(
				notice("decision.waiting"),
				settings({ notifyOnDecision: false }),
				audience,
			),
		).toBe(false);
	});
});

describe("what a notice says", () => {
	test("names the session and says the agent finished", () => {
		expect(noticeWording(notice("turn.finished"), "Fix the parser")).toEqual({
			title: "Fix the parser",
			body: "The agent finished.",
		});
	});

	test("gives the error itself when there is one", () => {
		expect(noticeWording(notice("turn.failed", "the provider refused"), "Fix the parser")).toEqual({
			title: "Fix the parser",
			body: "the provider refused",
		});
	});

	test("falls back to a sentence when a failure says nothing", () => {
		expect(noticeWording(notice("turn.failed"), "Fix the parser").body).toBe(
			"The agent stopped with an error.",
		);
	});

	test("names what a decision is about", () => {
		expect(noticeWording(notice("decision.waiting", "bash"), "Fix the parser").body).toBe(
			"The agent is waiting for your answer about bash.",
		);
	});

	test("quotes the question the agent asked", () => {
		expect(
			noticeWording(notice("question.asked", "Which storage backend?"), "Fix the parser").body,
		).toBe("The agent asks: Which storage backend?");
	});

	test("still says a question is waiting when it cannot quote one", () => {
		expect(noticeWording(notice("question.asked"), "Fix the parser").body).toBe(
			"The agent has asked you a question.",
		);
	});

	test("still asks for an answer when it cannot say what about", () => {
		expect(noticeWording(notice("decision.waiting"), "Fix the parser").body).toBe(
			"The agent is waiting for your answer.",
		);
	});

	test("cuts a very long detail short", () => {
		const long = "x".repeat(400);
		const body = noticeWording(notice("turn.failed", long), "Fix the parser").body;
		expect(body.length).toBe(140);
		expect(body.endsWith("…")).toBe(true);
	});

	test("treats a detail of only spaces as no detail", () => {
		expect(noticeWording(notice("turn.failed", "   "), "Fix the parser").body).toBe(
			"The agent stopped with an error.",
		);
	});
});

test("unread favicon preserves the mark and adds a flux dot", () => {
	const svg = '<svg viewBox="0 0 128 128"><path d="M0 0"/></svg>';
	const url = unreadFavicon(svg);
	expect(url).toStartWith("data:image/svg+xml,");
	const dotted = decodeURIComponent(url.split(",")[1] ?? "");
	expect(dotted).toContain('<path d="M0 0"/>');
	expect(dotted).toContain('<circle cx="104" cy="24" r="22" fill="#ecdba6"/>');
	expect(dotted).toEndWith("</svg>");
});
