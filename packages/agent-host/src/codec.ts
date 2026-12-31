import { FRAME_DELIMITER, MAX_FRAME_BYTES } from "./wire.ts";

const encoder = new TextEncoder();
const fatalDecoder = new TextDecoder("utf-8", { fatal: true });

export class FrameCodecError extends Error {
	readonly code:
		| "frame_too_large"
		| "invalid_utf8"
		| "invalid_json"
		| "incomplete_frame"
		| "invalid_frame";

	constructor(code: FrameCodecError["code"], message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "FrameCodecError";
		this.code = code;
	}
}

function frameBytes(value: unknown): Uint8Array {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new FrameCodecError("invalid_frame", "A frame must be a JSON object");
	}
	let json: string;
	try {
		const encoded = JSON.stringify(value);
		if (encoded === undefined) {
			throw new FrameCodecError("invalid_frame", "A frame must be JSON-serializable as an object");
		}
		json = encoded;
	} catch (error) {
		if (error instanceof FrameCodecError) throw error;
		throw new FrameCodecError("invalid_frame", "Could not encode frame as JSON", { cause: error });
	}

	const bytes = encoder.encode(json);
	if (bytes.byteLength > MAX_FRAME_BYTES) {
		throw new FrameCodecError(
			"frame_too_large",
			`Frame is ${bytes.byteLength} bytes, exceeding the ${MAX_FRAME_BYTES}-byte maximum`,
		);
	}
	return bytes;
}

/** Encode one protocol object, including its LF frame delimiter. */
export function encodeFrame(value: unknown): Uint8Array {
	const bytes = frameBytes(value);
	const frame = new Uint8Array(bytes.byteLength + FRAME_DELIMITER.length);
	frame.set(bytes);
	frame[bytes.byteLength] = 0x0a;
	return frame;
}

/** The part of a Bun socket a writer needs. `write` returns bytes accepted. */
export type FrameSink = {
	write(data: Uint8Array): number;
};

/**
 * Writes whole frames, even when the socket will not take them in one go.
 *
 * `Socket.write` returns the number of bytes it accepted, which for a large
 * frame is less than the whole thing. Ignoring that number truncates the frame
 * on the wire, and the peer then reads a partial line and reports invalid JSON.
 * It looks like a corrupt protocol rather than a full buffer, and it only shows
 * up on payloads big enough to exceed the socket buffer: a model catalog does,
 * a state update does not.
 *
 * So the remainder is held here and flushed when the socket drains. Order is
 * preserved, because a later frame may never overtake an unfinished one.
 */
export class FrameWriter {
	readonly #sink: FrameSink;
	readonly #queue: Uint8Array[] = [];
	#offset = 0;

	constructor(sink: FrameSink) {
		this.#sink = sink;
	}

	/** Bytes still waiting for the socket to accept them. */
	get pending(): number {
		let total = 0;
		for (const chunk of this.#queue) total += chunk.byteLength;
		return total - this.#offset;
	}

	/** Encode and send a frame, queueing whatever the socket will not take. */
	write(value: unknown): void {
		this.#queue.push(encodeFrame(value));
		this.flush();
	}

	/** Push queued bytes at the socket. Call this from the `drain` handler. */
	flush(): void {
		while (this.#queue.length > 0) {
			const head = this.#queue[0] as Uint8Array;
			const remaining = this.#offset === 0 ? head : head.subarray(this.#offset);
			const accepted = this.#sink.write(remaining);
			if (accepted <= 0) return;
			if (accepted < remaining.byteLength) {
				this.#offset += accepted;
				return;
			}
			this.#queue.shift();
			this.#offset = 0;
		}
	}
}

function decodeLine(bytes: Uint8Array): unknown {
	let json: string;
	try {
		json = fatalDecoder.decode(bytes);
	} catch (error) {
		throw new FrameCodecError("invalid_utf8", "Frame contains invalid UTF-8", { cause: error });
	}

	let value: unknown;
	try {
		value = JSON.parse(json);
	} catch (error) {
		throw new FrameCodecError("invalid_json", "Frame is not valid JSON", { cause: error });
	}
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new FrameCodecError("invalid_frame", "Frame must be a JSON object");
	}
	return value;
}

/** Decode one complete frame body without its LF delimiter. */
export function decodeFrame(value: Uint8Array | string): unknown {
	const bytes = typeof value === "string" ? encoder.encode(value) : value;
	if (bytes.byteLength > MAX_FRAME_BYTES) {
		throw new FrameCodecError(
			"frame_too_large",
			`Frame is ${bytes.byteLength} bytes, exceeding the ${MAX_FRAME_BYTES}-byte maximum`,
		);
	}
	return decodeLine(bytes);
}

/**
 * Incrementally decodes LF-delimited UTF-8 frames.
 *
 * The delimiter scan happens on bytes rather than decoded strings. This keeps a
 * split UTF-8 sequence intact and means U+2028/U+2029 inside JSON strings are
 * never mistaken for line boundaries.
 */
export class FrameDecoder<T = unknown> {
	/**
	 * The pieces of a frame that has not ended yet, in order.
	 *
	 * A list, not one buffer. This was a single `Uint8Array` grown by copying on every
	 * chunk, so a frame arriving in N pieces copied its first piece N times: quadratic
	 * in the frame. A tool result of tens of megabytes cost tens of seconds of memcpy
	 * on the main thread — one task of a second or more per socket read, back to back,
	 * until the loop had been saturated for minutes and the server read as dead.
	 * Measured: 32 MB in 64 KB reads took 5.5 s; 8 MB took 0.36 s. Held as pieces,
	 * each byte is copied once on arrival and once into the finished line.
	 *
	 * Each piece is a copy, because `Bun.connect` may reuse the buffer it hands to
	 * `data` once the handler returns. The old code copied too, just N times over.
	 */
	private pending: Uint8Array<ArrayBufferLike>[] = [];
	private pendingBytes = 0;

	push(chunk: Uint8Array | string): T[] {
		const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
		const frames: T[] = [];
		let offset = 0;

		while (offset < bytes.byteLength) {
			const delimiter = bytes.indexOf(0x0a, offset);
			if (delimiter < 0) {
				const rest = bytes.subarray(offset);
				this.assertSize(this.pendingBytes + rest.byteLength);
				this.pending.push(rest.slice());
				this.pendingBytes += rest.byteLength;
				break;
			}

			const tail = bytes.subarray(offset, delimiter);
			this.assertSize(this.pendingBytes + tail.byteLength);
			// A frame that arrived whole is decoded in place; nothing is copied.
			const line = this.pendingBytes === 0 ? tail : this.assemble(tail);
			// The caller chooses the frame type; decoding already validates its JSON object shape.
			frames.push(decodeLine(line) as T);
			offset = delimiter + 1;
		}
		return frames;
	}

	/** Reject an unterminated frame when the underlying stream reaches EOF. */
	end(): void {
		if (this.pendingBytes !== 0) {
			throw new FrameCodecError("incomplete_frame", "Stream ended with an incomplete frame");
		}
	}

	/** The held pieces and this tail as one line, with the hold emptied. */
	private assemble(tail: Uint8Array): Uint8Array<ArrayBufferLike> {
		const line = new Uint8Array(this.pendingBytes + tail.byteLength);
		let at = 0;
		for (const piece of this.pending) {
			line.set(piece, at);
			at += piece.byteLength;
		}
		line.set(tail, at);
		this.pending = [];
		this.pendingBytes = 0;
		return line;
	}

	private assertSize(size: number): void {
		if (size > MAX_FRAME_BYTES) {
			throw new FrameCodecError(
				"frame_too_large",
				`Frame exceeds the ${MAX_FRAME_BYTES}-byte maximum`,
			);
		}
	}
}
