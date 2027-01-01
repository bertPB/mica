/*
 * The page that `mica` opens in the browser before it goes to mica itself. The command line of a
 * browser can be read by every account on the computer, so it may not hold a pairing code. This
 * page hands the code over, to the account that started it and to nobody else. It also shows
 * something while the server starts, and when it does not.
 */
import { existsSync, readFileSync } from "node:fs";

export type Problem = { message: string; log?: string | undefined };
export type Outcome = { problem: Problem } | { address: () => string };

type End = { address: string; port: number };

/**
 * The account that holds the client's end of a connection to this computer. Ports alone do not name
 * it: another account can connect from the same port at another loopback address.
 */
export function accountAt(client: End, server: End): number | undefined {
	const hex = (value: number, digits: number) =>
		value.toString(16).toUpperCase().padStart(digits, "0");
	const entry = ({ address, port }: End) => {
		const bytes = address.replace("::ffff:", "").split(".").map(Number);
		return `${bytes
			.reverse()
			.map((byte) => hex(byte, 2))
			.join("")}:${hex(port, 4)}`;
	};
	// A client may use an IPv6 socket for an IPv4 address.
	for (const [table, prefix] of [
		["/proc/net/tcp", ""],
		["/proc/net/tcp6", "0000000000000000FFFF0000"],
	] as const) {
		if (!existsSync(table)) continue;
		for (const line of readFileSync(table, "utf8").split("\n")) {
			const [, local, remote, , , , , uid] = line.trim().split(/\s+/);
			if (local === prefix + entry(client) && remote === prefix + entry(server)) return Number(uid);
		}
	}
	return undefined;
}

const escaped = (text: string) =>
	text.replace(/[&<>]/g, (character) => `&#${character.charCodeAt(0)};`);

function page(mark: string, title: string, problem?: Problem): Response {
	const body = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
${problem ? "" : '<meta http-equiv="refresh" content="1">'}
<title>${title}</title>
<style>
:root { color-scheme: light dark; --ground: #efe7db; --sheet: #fffdf9; --ink: #2f2a25; --text: #5c534a; --well: #f4eee5 }
@media (prefers-color-scheme: dark) { :root { --ground: #1b1917; --sheet: #262320; --ink: #efe8df; --text: #b9aea2; --well: #1f1c1a } }
body { display: grid; min-height: 100vh; margin: 0; place-content: center; justify-items: center; gap: 20px; background: var(--ground); color: var(--ink); font: 14.5px/1.55 system-ui, sans-serif }
svg { width: 44px; height: 44px }
h1 { margin: 0; font-size: 17px; font-weight: 600 }
main { box-sizing: border-box; width: min(520px, calc(100vw - 32px)); border-radius: 16px; padding: 24px; background: var(--sheet) }
p { margin: 10px 0 0; color: var(--text); overflow-wrap: anywhere }
pre { max-height: 220px; margin: 16px 0 0; overflow: auto; border-radius: 10px; padding: 11px 13px; background: var(--well); color: var(--text); font: 12px/1.55 monospace; white-space: pre-wrap; overflow-wrap: anywhere }
</style>
${mark}
${
	problem
		? `<main><h1>${title}</h1><p>${escaped(problem.message)}</p>${problem.log ? `<pre>${escaped(problem.log)}</pre>` : ""}</main>`
		: `<h1>${title}</h1>`
}
</html>`;
	return new Response(body, {
		headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
	});
}

/** `shown` is when the page has told how the start ended. `mark` is an SVG. */
export function serveStartPage(outcome: Promise<Outcome>, mark = "") {
	let ended: Outcome | undefined;
	void outcome.then((value) => {
		ended = value;
	});
	const shown = Promise.withResolvers<void>();
	const address = "127.0.0.1";
	const server = Bun.serve({
		hostname: address,
		port: 0,
		fetch(request, self) {
			const url = new URL(request.url);
			const client = self.requestIP(request);
			// Another name for this address would be a website that points its own name here.
			if (
				url.hostname !== address ||
				!client ||
				accountAt(client, { address, port: self.port ?? 0 }) !== process.getuid?.()
			)
				return new Response("This page is for the account that started mica.", { status: 403 });
			if (url.pathname !== "/") return new Response(null, { status: 404 });
			if (!ended) return page(mark, "Starting mica");
			shown.resolve();
			if ("problem" in ended) return page(mark, "mica did not start", ended.problem);
			return new Response(null, {
				status: 302,
				headers: { location: ended.address(), "cache-control": "no-store" },
			});
		},
	});
	return { url: `http://${address}:${server.port}/`, shown: shown.promise };
}
