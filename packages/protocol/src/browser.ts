/** Session-bound browser tabs the agent drives, and the live view of one. */
import { z } from "zod";

/** One paste into the page, bounded. Typing is far below this. */
export const BROWSER_MAX_TEXT_BYTES = 4 * 1024;

/**
 * Screencast knobs.
 *
 * These two decide what a frame costs, and the server may run far from the client,
 * so the client chooses rather than the server. Measured on a 1500x1000 page:
 * quality 60 at 1024 wide gives a 54KB frame, and an idle page produces no frames
 * at all, because CDP emits only when the page repaints.
 */
export const BrowserQualitySchema = z.int().min(10).max(90);
export const BrowserMaxWidthSchema = z.int().min(320).max(2560);

/** Page coordinates in CSS pixels. The client scales from the frame it drew. */
const CoordinateSchema = z.number().min(0).max(20_000);
const DeltaSchema = z.number().min(-20_000).max(20_000);

/** What a client knows about one browser tab. */
export const BrowserTabInfoSchema = z.object({
	id: z.uuid(),
	/** The session that owns this tab. It never moves to another one. */
	sessionId: z.string(),
	/**
	 * Position in this session's strip, from 1.
	 *
	 * Server-assigned, monotonic per session and never reused, following terminals so
	 * closing tab 2 of three does not renumber the others under the user's cursor.
	 */
	index: z.number().int().positive(),
	/** Empty before the first navigation. */
	url: z.string(),
	title: z.string(),
	/** The page's own size, which a scaled-down frame does not report. */
	viewport: z.object({ width: z.int().positive(), height: z.int().positive() }),
	createdAt: z.number().int().nonnegative(),
	/** Whether a socket is receiving this tab's frames right now. */
	attached: z.boolean(),
	/**
	 * True once the page is gone.
	 *
	 * The record outlives the page so a finished transcript row can still say which
	 * tab it drove, and so the pane can explain an empty view rather than show one.
	 */
	closed: z.boolean(),
});
export type BrowserTabInfo = z.infer<typeof BrowserTabInfoSchema>;

/** A JPEG frame of the page, base64, as CDP hands it over. */
const BrowserFrameSchema = z.object({
	type: z.literal("browser.frame"),
	data: z.string().min(1),
	/** The frame's size, which is smaller than the viewport when `maxWidth` scaled it. */
	width: z.int().positive(),
	height: z.int().positive(),
});

/**
 * Frames were thrown away to keep up.
 *
 * The same trade the terminal makes: a page repainting faster than the link can
 * carry it would otherwise grow server memory without bound, so this drops and says
 * so rather than growing.
 */
const BrowserDroppedSchema = z.object({
	type: z.literal("browser.dropped"),
	frames: z.number().int().positive(),
});

/**
 * The page went somewhere.
 *
 * Sent on navigation rather than inferred from a frame, because a frame carries
 * pixels and nothing else, and the header should be right before the paint lands.
 */
const BrowserNavigatedSchema = z.object({
	type: z.literal("browser.navigated"),
	url: z.string(),
	title: z.string(),
});

/** The page is gone. The tab record stays, with `closed` set. */
const BrowserClosedSchema = z.object({
	type: z.literal("browser.closed"),
});

/** This socket lost the view. Only `replaced` leaves the tab alive. */
const BrowserDetachedSchema = z.object({
	type: z.literal("browser.detached"),
	reason: z.enum(["replaced", "server_shutdown", "session_deleted"]),
});

export const BrowserEventSchema = z.discriminatedUnion("type", [
	BrowserFrameSchema,
	BrowserDroppedSchema,
	BrowserNavigatedSchema,
	BrowserClosedSchema,
	BrowserDetachedSchema,
]);
export type BrowserEvent = z.infer<typeof BrowserEventSchema>;

/**
 * A pointer event from the user, while they hold control of the page.
 *
 * Coordinates are the page's, not the frame's. The client knows the scale it drew
 * at, and a server that guessed would be wrong on every zoom.
 */
const MouseInputSchema = z.object({
	kind: z.literal("mouse"),
	type: z.enum(["move", "down", "up", "wheel"]),
	x: CoordinateSchema,
	y: CoordinateSchema,
	button: z.enum(["left", "middle", "right"]).optional(),
	clickCount: z.int().min(0).max(3).optional(),
	deltaX: DeltaSchema.optional(),
	deltaY: DeltaSchema.optional(),
});

/** A key press from the user. `text` is what the page should receive as a character. */
const KeyInputSchema = z.object({
	kind: z.literal("key"),
	type: z.enum(["down", "up"]),
	/** A DOM key value, as `KeyboardEvent.key` reports it. */
	key: z.string().min(1).max(32),
	code: z.string().max(32).optional(),
	text: z.string().max(8).optional(),
	/** CDP's bitmask: alt 1, control 2, meta 4, shift 8. */
	modifiers: z.int().min(0).max(15).optional(),
});

/** A paste, or an IME commit. One insertion rather than a key sequence. */
const TextInputSchema = z.object({
	kind: z.literal("text"),
	text: z.string().min(1).max(BROWSER_MAX_TEXT_BYTES),
});

export const BrowserInputEventSchema = z.discriminatedUnion("kind", [
	MouseInputSchema,
	KeyInputSchema,
	TextInputSchema,
]);
export type BrowserInputEvent = z.infer<typeof BrowserInputEventSchema>;

/**
 * One recorded step of a browser tool call, kept in the tool result's `details`.
 *
 * A screencast is live and nothing else. Once a call has finished and the page has
 * moved on, this is all that is left of what the call did, so the transcript can
 * show the trail after the tab is closed.
 */
export const BrowserStepSchema = z.object({
	/** What the agent asked for: the tool name and a short argument summary. */
	label: z.string().min(1),
	url: z.string(),
	title: z.string(),
	durationMs: z.number().int().nonnegative(),
	/** A small JPEG still, base64, or absent when the step captured none. */
	thumbnail: z.string().optional(),
	/** Set when the step failed, so a trail shows where it went wrong. */
	error: z.string().optional(),
});
export type BrowserStep = z.infer<typeof BrowserStepSchema>;

/**
 * One site's saved sign-in: its localStorage and IndexedDB, in the shape Playwright's
 * storage state uses, so the same file seeds a new profile directly.
 */
export const BrowserOriginStateSchema = z.object({
	origin: z.string(),
	localStorage: z.array(z.object({ name: z.string(), value: z.string() })),
	indexedDB: z
		.array(
			z.object({
				name: z.string().min(1),
				version: z.int().positive(),
				stores: z.array(
					z.object({
						name: z.string().min(1),
						keyPath: z.string().optional(),
						keyPathArray: z.array(z.string()).optional(),
						autoIncrement: z.boolean(),
						indexes: z.array(
							z.object({
								name: z.string(),
								keyPath: z.string().optional(),
								keyPathArray: z.array(z.string()).optional(),
								multiEntry: z.boolean(),
								unique: z.boolean(),
							}),
						),
						records: z.array(z.object({ key: z.unknown().optional(), value: z.unknown() })),
					}),
				),
			}),
		)
		.optional(),
});
export type BrowserOriginState = z.infer<typeof BrowserOriginStateSchema>;

/** What a client may see of a saved sign-in. The values never leave the server. */
export type BrowserSignIn = { origin: string };
export type BrowserSignInsResult = { signIns: BrowserSignIn[] };

/** An export pasted from a person's own browser. Firebase's is a few kilobytes. */
export const BROWSER_SIGN_IN_MAX_BYTES = 2 * 1024 * 1024;

/** The `details` payload of every browser tool result. */
export const BrowserDetailsSchema = z.object({
	tabId: z.uuid().optional(),
	url: z.string(),
	title: z.string(),
	steps: z.array(BrowserStepSchema),
});
export type BrowserDetails = z.infer<typeof BrowserDetailsSchema>;
