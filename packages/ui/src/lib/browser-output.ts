import { type BrowserDetails, BrowserDetailsSchema } from "@mica/protocol";

const BROWSER_TOOLS: Record<string, true> = {
	browser_run: true,
	browser_snapshot: true,
	browser_screenshot: true,
};

const FALLBACK_URL = "about:blank";

function outputRecord(output: string): Record<string, unknown> {
	try {
		const value: unknown = JSON.parse(output);
		return value && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: {};
	} catch {
		return {};
	}
}

function outputUrl(output: string): string | undefined {
	const match = output.match(/https?:\/\/[^\s"'<>]+/i);
	return match?.[0]?.replace(/[.,;:!?)}\]]+$/, "");
}

function outputTitle(output: string): string | undefined {
	const firstLine = output.split(/\r?\n/, 1)[0]?.trim();
	return firstLine && firstLine.length <= 240 ? firstLine : undefined;
}

function fallbackDetails(toolName: string, output: string): BrowserDetails | null {
	if (output.length === 0) return null;
	const record = outputRecord(output);
	const recordUrl =
		typeof record.url === "string" && record.url.trim().length > 0 ? record.url : undefined;
	const recordTitle =
		typeof record.title === "string" && record.title.trim().length > 0 ? record.title : undefined;
	const url = recordUrl ?? outputUrl(output) ?? FALLBACK_URL;
	const title = recordTitle ?? outputTitle(output) ?? `${toolName} result`;
	const candidate = {
		...(typeof record.tabId === "string" ? { tabId: record.tabId } : {}),
		url,
		title,
		steps: [{ label: toolName, url, title, durationMs: 0 }],
	};
	const parsed = BrowserDetailsSchema.safeParse(candidate);
	return parsed.success ? parsed.data : null;
}

/** Keep browser results structured so the transcript can reach the live page. */
export function asBrowserDetails(
	toolName: string,
	details: unknown,
	output: string,
): BrowserDetails | null {
	if (BROWSER_TOOLS[toolName] !== true) return null;

	const parsed = BrowserDetailsSchema.safeParse(details);
	if (parsed.success) return parsed.data;
	if (details !== undefined) return null;

	const text = typeof output === "string" ? output.trim() : "";
	const outputDetails = BrowserDetailsSchema.safeParse(outputRecord(text));
	return outputDetails.success ? outputDetails.data : fallbackDetails(toolName, text);
}
