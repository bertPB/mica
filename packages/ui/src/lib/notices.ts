import {
	COMPACTION_MESSAGE_TYPE,
	type CompactionMessageDetails,
	CompactionMessageDetailsSchema,
	type CustomMessage,
	SUBAGENT_CHECKIN_TYPE,
	SUBAGENT_NOTICE_TYPE,
	type SubagentNotice,
	SubagentNoticeSchema,
	THREAD_REPORT_MESSAGE_TYPE,
	type ThreadReport,
	ThreadReportSchema,
	WATCH_MESSAGE_TYPE,
	type WatchNotice,
	WatchNoticeSchema,
} from "@mica/protocol";

/** What an extension's entry says on the page. */
export type Notice =
	| { kind: "compaction"; details: CompactionMessageDetails }
	| { kind: "thread"; report: ThreadReport }
	/** One notice can settle a whole group of helpers. */
	| { kind: "helpers"; helpers: SubagentNotice[] }
	| { kind: "checkin"; name?: string; agentId?: string; verdict: string }
	| { kind: "watch"; watch: WatchNotice; silentMinutes?: number }
	| { kind: "event"; text: string };

function plainText(message: CustomMessage): string {
	return message.content
		.map((part) => (part.type === "text" ? part.text : ""))
		.join("")
		.trim();
}

/**
 * Read an extension's entry, or nothing when it has no place on the page.
 *
 * The transcript asks before it lays out its rows, and the view asks again to draw one, so
 * an entry nobody draws never leaves an empty row in a card.
 */
export function readNotice(message: CustomMessage): Notice | null {
	if (message.customType === COMPACTION_MESSAGE_TYPE) {
		const { data } = CompactionMessageDetailsSchema.safeParse(message.details);
		return data ? { kind: "compaction", details: data } : null;
	}
	if (message.customType === THREAD_REPORT_MESSAGE_TYPE) {
		const { data } = ThreadReportSchema.safeParse(message.details);
		return data ? { kind: "thread", report: data } : null;
	}
	if (message.display !== true) return null;
	switch (message.customType) {
		case "mica:service-notice": {
			const text = plainText(message);
			return text ? { kind: "event", text } : null;
		}
		case WATCH_MESSAGE_TYPE: {
			const { data } = WatchNoticeSchema.safeParse(message.details);
			if (!data) return null;
			if (!data.silent) return { kind: "watch", watch: data };
			const silentMinutes = Math.floor((message.timestamp - data.silent.since) / 60_000);
			return { kind: "watch", watch: data, silentMinutes };
		}
		case "mica:restart-resume":
			return {
				kind: "event",
				text: (message.details as { crashed?: boolean } | undefined)?.crashed
					? "Resumed after the agent stopped unexpectedly"
					: "Resumed after mica restarted",
			};
		case SUBAGENT_NOTICE_TYPE: {
			const { data } = SubagentNoticeSchema.safeParse(message.details);
			return data ? { kind: "helpers", helpers: [data, ...(data.others ?? [])] } : null;
		}
		case SUBAGENT_CHECKIN_TYPE: {
			// The lines after the first tell the model how to act on the check-in.
			const headline = plainText(message).split("\n")[0]?.trim();
			if (!headline) return null;
			const said = /^Watchdog check-in on agent (.+?) \((\S+?)\):\s*(.*)$/.exec(headline);
			const [, name, agentId, verdict] = said ?? [];
			return {
				kind: "checkin",
				verdict: verdict ?? headline,
				...(name ? { name } : {}),
				...(agentId ? { agentId } : {}),
			};
		}
		default:
			return null;
	}
}
