/**
 * Content parts, normalized for the wire.
 *
 * omp's own content types carry a lot that must not cross the wire: provider
 * payloads, text/thought signatures, an `errorId` bit field, a symbol-keyed
 * partial-JSON buffer on `ToolCall` (not even JSON-serializable), and
 * provider-private blocks its own docs say downstream consumers MUST ignore
 * (AnthropicFallbackContent, AnthropicServerToolContent).
 *
 * So we normalize rather than pass through. The mapper in the server is the only
 * place that sees omp's shapes.
 */
import { z } from "zod";

/**
 * Redacted thinking arrives as an opaque blob with no readable text. It is kept
 * as a distinct flag rather than dropped so the UI can show that reasoning
 * happened without pretending to have its contents.
 */
export const ThinkingPartSchema = z.object({
	type: z.literal("thinking"),
	thinking: z.string(),
	redacted: z.boolean().optional(),
});

export const TextPartSchema = z.object({
	type: z.literal("text"),
	text: z.string(),
});

export const ImagePartSchema = z.object({
	type: z.literal("image"),
	mimeType: z.string(),
	/** base64, without a data: prefix. */
	data: z.string(),
});

export const ToolCallPartSchema = z.object({
	type: z.literal("toolCall"),
	id: z.string(),
	name: z.string(),
	/**
	 * Fully parsed arguments. While a call is still streaming, arguments may be
	 * absent or partial — clients must tolerate an empty object here until the
	 * matching `toolcall` delta stream ends.
	 */
	arguments: z.record(z.string(), z.unknown()),
	/** Harness-level intent omp extracts from traced arguments, when present. */
	intent: z.string().optional(),
});

export const ContentPartSchema = z.discriminatedUnion("type", [
	TextPartSchema,
	ThinkingPartSchema,
	ImagePartSchema,
	ToolCallPartSchema,
]);

export type TextPart = z.infer<typeof TextPartSchema>;
export type ThinkingPart = z.infer<typeof ThinkingPartSchema>;
export type ImagePart = z.infer<typeof ImagePartSchema>;
export type ToolCallPart = z.infer<typeof ToolCallPartSchema>;
export type ContentPart = z.infer<typeof ContentPartSchema>;

/**
 * Which streaming channel a delta belongs to. Mirrors omp's
 * AssistantMessageEvent delta kinds, which is deliberate: it already separates
 * prose, reasoning, and tool arguments and addresses parts by index, so there is
 * no reason to invent a different scheme.
 */
export const DeltaChannelSchema = z.enum(["text", "thinking", "toolcall"]);
export type DeltaChannel = z.infer<typeof DeltaChannelSchema>;
