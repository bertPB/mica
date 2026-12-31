import {
	type ArtifactDetails,
	ArtifactDetailsSchema,
	type ChatMessage,
	startsTurn,
} from "@mica/protocol";
import type { ToolActivity } from "./timeline.ts";

export function asArtifactDetails(toolName: string, details: unknown): ArtifactDetails | null {
	if (toolName !== "artifact") return null;
	const result = ArtifactDetailsSchema.safeParse(details);
	return result.success ? result.data : null;
}

export function turnArtifacts(
	messages: readonly ChatMessage[],
	tools: Record<string, ToolActivity>,
	streaming: boolean,
) {
	const byReply = new Map<string, ArtifactDetails[]>();
	let latestReply: string | undefined;
	const artifacts = new Map<string, ArtifactDetails>();
	const finish = () => {
		if (latestReply && artifacts.size) byReply.set(latestReply, [...artifacts.values()]);
		latestReply = undefined;
		artifacts.clear();
	};
	for (const message of messages) {
		if (startsTurn(message)) finish();
		if (message.role === "assistant") {
			latestReply =
				message.content.some((part) => part.type === "text" && part.text.trim()) &&
				!message.content.some((part) => part.type === "toolCall")
					? message.id
					: undefined;
		}
		if (message.role !== "toolResult" || message.isError) continue;
		const details = asArtifactDetails(
			message.toolName,
			message.details ?? tools[message.toolCallId]?.details,
		);
		if (details && (artifacts.get(details.artifactId)?.version ?? 0) <= details.version)
			artifacts.set(details.artifactId, details);
	}
	if (!streaming) finish();
	return byReply;
}
