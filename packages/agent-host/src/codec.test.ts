import { describe, expect, test } from "bun:test";
import { decodeFrame, encodeFrame, FrameCodecError, FrameDecoder } from "./codec.ts";
import { MAX_FRAME_BYTES } from "./wire.ts";

describe("agent host frame codec", () => {
	test("round trips commands, responses, and every push kind", () => {
		const frames = [
			{ id: "1", type: "host.hello", protocolVersion: 1 },
			{ type: "response", id: "1", success: true, data: { kind: "ok" } },
			{ type: "response", id: "2", success: false, code: "bad_request", error: "no" },
			{ type: "event", sessionKey: "s", seq: 0, event: { type: "session_start", sessionId: "s" } },
			{
				type: "tool.call",
				sessionKey: "s",
				callId: "c",
				name: "ask_user",
				arguments: { question: "?" },
			},
			{
				type: "approval.request",
				sessionKey: "s",
				requestId: "r",
				toolName: "write",
				input: { path: "a" },
			},
			{ type: "session.gone", sessionKey: "s", reason: "closed" },
		];
		for (const expected of frames)
			expect(decodeFrame(encodeFrame(expected).subarray(0, -1))).toEqual(expected);
	});

	test("keeps a split UTF-8 sequence and splits only on LF", () => {
		const expected = {
			type: "event",
			sessionKey: "s",
			seq: 1,
			event: { text: "🙂\u2028middle\u2029end" },
		};
		const encoded = encodeFrame(expected);
		const decoder = new FrameDecoder<typeof expected>();
		const frames: (typeof expected)[] = [];
		for (let index = 0; index < encoded.length; index++)
			frames.push(...decoder.push(encoded.subarray(index, index + 1)));
		expect(frames).toEqual([expected]);
	});

	test("rejects an oversized unterminated frame before buffering it", () => {
		const decoder = new FrameDecoder();
		expect(() => decoder.push(new Uint8Array(MAX_FRAME_BYTES + 1))).toThrow(FrameCodecError);
		expect(() => decoder.push(new Uint8Array(MAX_FRAME_BYTES + 1))).toThrow(/maximum/);
	});

	/*
	 * A frame arrives from the socket in pieces, and the decoder used to grow one
	 * buffer by copying on every piece: quadratic in the frame. A tool result of tens
	 * of megabytes cost tens of seconds on the main thread, and the server read as
	 * dead. 32 MB in 64 KB reads measured 5.5 s; linear, it is tens of milliseconds.
	 * The bound here is loose enough for a slow machine and still an order of
	 * magnitude under what the quadratic version needed.
	 */
	test("a frame in many pieces costs no more than one that arrives whole", () => {
		const text = "x".repeat(24 * 1024 * 1024);
		const encoded = encodeFrame({ type: "event", sessionKey: "s", seq: 1, event: { text } });
		const decoder = new FrameDecoder<{ event: { text: string } }>();
		const frames: { event: { text: string } }[] = [];

		const started = performance.now();
		for (let at = 0; at < encoded.length; at += 65_536) {
			frames.push(...decoder.push(encoded.subarray(at, at + 65_536)));
		}
		const elapsedMs = performance.now() - started;

		expect(frames).toHaveLength(1);
		expect(frames[0]?.event.text.length).toBe(text.length);
		expect(elapsedMs).toBeLessThan(1_500);
	});

	/*
	 * `Bun.connect` may reuse the buffer it hands to `data` once the handler returns,
	 * so a piece held across calls has to be the decoder's own copy. This writes over
	 * the source after handing it in, which would corrupt a retained view.
	 */
	test("keeps its own copy of a piece, so a reused read buffer cannot change it", () => {
		const expected = { type: "event", sessionKey: "s", seq: 2, event: { text: "kept intact" } };
		const encoded = encodeFrame(expected);
		const split = 10;
		const head = new Uint8Array(encoded.subarray(0, split));
		const rest = encoded.subarray(split);
		const decoder = new FrameDecoder<typeof expected>();

		expect(decoder.push(head)).toEqual([]);
		head.fill(0x21); // "!!!!" — what a reused socket buffer would look like
		expect(decoder.push(rest)).toEqual([expected]);
	});
});
