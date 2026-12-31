import type { ServiceInfo } from "@mica/protocol";
import type { Page } from "playwright-core";
import { BrowserRunControl } from "./browser-run-control.ts";
import { findCandidates, withTimeout } from "./browser-scope.ts";

export type DiagnosticService = Pick<ServiceInfo, "name" | "status" | "ports">;

function loosenSelector(locator: string): string {
	const role = [...locator.matchAll(/getByRole\(['"]([\w-]+)['"]/gu)].at(-1)?.[1];
	if (role) return `role=${role}`;
	const text = locator.match(/getByText\((['"])(.*?)\1/u)?.[2];
	if (text) return `text=${text}`;
	const css = [...locator.matchAll(/locator\((['"])(.*?)\1\)/gu)].at(-1)?.[2];
	return (
		css
			?.trim()
			.split(/\s+|>/u)
			.at(-1)
			?.match(/^(?:[a-z][\w-]*|[.#][\w-]+)/iu)?.[0] ?? "body *"
	);
}

/** The words of what was looked for, to find the element that was probably meant. */
function wantedWords(locator: string): string[] {
	const quoted = [
		...locator.replace(/getByRole\((['"])\w+\1/gu, "").matchAll(/(['"])(.*?)\1|\/(.+?)\//gu),
	].map((match) => match[2] ?? match[3] ?? "");
	return (
		quoted
			.join(" ")
			.toLowerCase()
			.match(/[\p{L}\p{N}]{3,}/gu) ?? []
	);
}

function probe<T>(page: Page, read: () => Promise<T>): Promise<T | undefined> {
	const control = new BrowserRunControl();
	return withTimeout(control.run(page, read), 1500, "diagnostic probe", () =>
		control.abort(),
	).catch(() => undefined);
}

export async function diagnoseBrowserFailure(
	message: string,
	page: Page,
	services?: () => DiagnosticService[],
): Promise<string> {
	try {
		const first = message.split("\n", 1)[0] ?? "";
		if (/goto: .*ERR_CONNECTION_REFUSED/iu.test(first)) {
			const target = first.match(/ at (https?:\/\/\S+)/u)?.[1];
			if (!target || !["localhost", "127.0.0.1"].includes(new URL(target).hostname) || !services)
				return "";
			const running = services().map(({ name, status, ports }) => ({ name, status, ports }));
			return `Session services: ${running.length ? JSON.stringify(running) : "none"}`;
		}
		if (!/timeout \d+ms exceeded/iu.test(first)) return "";
		if (/goto:/u.test(first)) {
			const url = page.url();
			const ready = await probe(page, () => page.evaluate(() => document.readyState));
			const target = message.match(/navigating to "([^"]+)"/u)?.[1];
			/* Before the server answers, the page is still the one the run came from. */
			const state =
				target === undefined
					? ""
					: target.split("#", 1)[0] !== url.split("#", 1)[0]
						? ". That is not the address you asked for: a redirect, or still the page from before."
						: ready === "interactive"
							? ". Its content is there: go on from here instead of opening it again."
							: "";
			return `Current URL: ${url}; document.readyState: ${ready ?? "unavailable"}${state}`;
		}
		const log = message.split("Call log:\n")[1];
		if (!log) return "";
		if (/click action done[\s\S]*waiting for scheduled navigations to finish/u.test(log)) {
			return "The click happened; only navigation is pending. Wait for the URL or an element instead of clicking again.";
		}
		const resolved = [...log.matchAll(/locator resolved to ([^\n]+)/gu)].at(-1)?.[1];
		if (resolved) {
			const lastAttempt = log.slice(log.lastIndexOf("locator resolved to"));
			const lastWait = [...lastAttempt.matchAll(/waiting for element to be ([^\n]+)/gu)].at(-1);
			const reason =
				lastAttempt.match(/(<[^\n]*intercepts pointer events|element is not [^\n]+)/u)?.[1] ??
				(lastWait && !lastAttempt.slice(lastWait.index).includes(`element is ${lastWait[1]}`)
					? lastWait[0]
					: undefined);
			if (reason)
				return `Matched but not actionable: ${reason.slice(0, 300)}. Element: ${resolved.slice(0, 300)}`;
			return "The locator resolved, but the operation did not finish. Check the call log before retrying.";
		}
		const waiting = log.match(/waiting for ((?:locator|getBy\w+)\([^\n]+)/u)?.[1];
		if (!waiting) return "";
		const url = page.url();
		const nearby = await probe(page, () =>
			findCandidates(page, loosenSelector(waiting), undefined, wantedWords(waiting)),
		);
		return `The selector matched nothing. Current URL: ${url}. Candidates: ${nearby ? JSON.stringify(nearby.slice(0, 5)) : "unavailable"}`;
	} catch {
		return "";
	}
}
