import { describe, expect, test } from "bun:test";
import type { ServerFrame } from "@mica/protocol";
import { ClientHub, JOURNAL_IDLE_MS, LOSSY_HIGH_WATER_BYTES } from "./hub.ts";

function fakeSocket(buffered = 0) {
	const sent: ServerFrame[] = [];
	return {
		sent,
		socket: {
			send: (data: string) => {
				sent.push(JSON.parse(data) as ServerFrame);
			},
			bufferedAmount: () => buffered,
		},
	};
}

describe("journals nobody is watching", () => {
	test("are dropped once quiet for long enough, and kept while watched or fresh", () => {
		let now = 0;
		const hub = new ClientHub({ now: () => now });
		const watcher = fakeSocket();
		hub.add(watcher.socket);

		// Paged only: a journal minted by reading a position.
		hub.position("paged");
		// Written to, then left.
		hub.broadcastSessionEvent("written", { type: "agent.start" });
		// Watched.
		hub.acquireSubscription(watcher.socket, "watched");
		expect(hub.journalCount).toBe(3);

		now = JOURNAL_IDLE_MS - 1;
		expect(hub.sweepIdleJournals()).toBe(0);

		now = JOURNAL_IDLE_MS + 1;
		expect(hub.sweepIdleJournals()).toBe(2);
		expect(hub.journalCount).toBe(1);

		// The watched one goes once its watcher does and the time has passed.
		hub.unsubscribe(watcher.socket, "watched");
		expect(hub.sweepIdleJournals()).toBe(1);
		expect(hub.journalCount).toBe(0);
	});

	test("a frame arriving keeps a journal young", () => {
		let now = 0;
		const hub = new ClientHub({ now: () => now });
		hub.broadcastSessionEvent("busy", { type: "agent.start" });
		now = JOURNAL_IDLE_MS - 1;
		hub.broadcastSessionEvent("busy", { type: "agent.end" });
		now = JOURNAL_IDLE_MS + 1;
		expect(hub.sweepIdleJournals()).toBe(0);
	});
});

describe("a passive follower", () => {
	test("receives events and pins the journal, but is not a watcher", () => {
		let now = 0;
		const hub = new ClientHub({ now: () => now });
		const follower = fakeSocket();
		hub.add(follower.socket);
		hub.acquireSubscription(follower.socket, "bg", undefined, { passive: true });

		hub.broadcastSessionEvent("bg", { type: "agent.start" });
		expect(follower.sent.some((frame) => frame.kind === "session-event")).toBe(true);
		expect(hub.subscriberCount("bg")).toBe(0);

		now = JOURNAL_IDLE_MS + 1;
		expect(hub.sweepIdleJournals()).toBe(0);

		// Upgrading to a watcher replaces the subscription in place.
		hub.acquireSubscription(follower.socket, "bg", undefined);
		expect(hub.subscriberCount("bg")).toBe(1);
	});
});

describe("a socket that has fallen behind", () => {
	test("misses a picture but never a message", () => {
		const hub = new ClientHub();
		const slow = fakeSocket(LOSSY_HIGH_WATER_BYTES + 1);
		const quick = fakeSocket(0);
		hub.add(slow.socket);
		hub.add(quick.socket);
		const picture: ServerFrame = {
			kind: "browser-event",
			tabId: "tab",
			event: { type: "browser.frame", data: "…", width: 1, height: 1 },
		};
		hub.sendTo(slow.socket, picture);
		hub.sendTo(quick.socket, picture);
		expect(slow.sent).toHaveLength(0);
		expect(quick.sent).toHaveLength(1);
		expect(hub.droppedLossyFrames).toBe(1);

		hub.broadcastGlobalEvent({ type: "models.updated", sessionIds: [] });
		expect(slow.sent.map((frame) => frame.kind)).toEqual(["global-event"]);
	});
});
