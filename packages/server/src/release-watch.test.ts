import { afterEach, expect, test } from "bun:test";
import type { ServerUpdate } from "@mica/protocol";
import { ReleaseWatch } from "./release-watch.ts";

const servers: Bun.Server<undefined>[] = [];
afterEach(() => {
	for (const server of servers.splice(0)) server.stop(true);
});

function releases(answer: () => Response) {
	const requests: string[] = [];
	const server = Bun.serve({
		port: 0,
		fetch(request) {
			requests.push(`${new URL(request.url).pathname} ${request.headers.get("user-agent")}`);
			return answer();
		},
	});
	servers.push(server);
	const installed = {
		version: "1.9.0",
		releases: `http://127.0.0.1:${server.port}/releases`,
		file: "mica-amd64.deb",
	};
	return { requests, installed };
}

test("a newer release is announced once, with the command that installs it", async () => {
	let version: unknown = "1.10.0";
	const { installed, requests } = releases(() => Response.json({ version }));
	const said: ServerUpdate[] = [];
	const watch = new ReleaseWatch(installed, (update) => said.push(update));
	expect(watch.status()).toEqual({ version: "1.9.0" });
	await watch.check();
	await watch.check();
	watch.stop();

	const url = `${installed.releases}/latest/download/mica-amd64.deb`;
	expect(said).toEqual([
		{
			version: "1.9.0",
			newer: {
				version: "1.10.0",
				url,
				command: `curl -fLO ${url} && sudo apt install ./mica-amd64.deb`,
			},
		},
	]);
	expect(requests[0]).toBe("/releases/latest/download/latest.json mica");

	version = "1.9.0";
	await watch.check();
	expect(watch.status()).toEqual({ version: "1.9.0" });
});

test("anything that is no newer release is not mentioned", async () => {
	const answers = [
		Response.json({ version: "1.9.0" }),
		Response.json({ version: "1.8.9" }),
		Response.json({ version: "2.0.0-rc.1" }),
		Response.json({ version: 2 }),
		Response.json({ version: "2.0.0" }, { status: 500 }),
		new Response("<html>sign in to this network</html>"),
	];
	const { installed } = releases(() => answers.shift() ?? new Response(null, { status: 404 }));
	const watch = new ReleaseWatch(installed, () => {
		throw new Error("nothing to announce");
	});
	for (let count = answers.length; count >= 0; count -= 1) await watch.check();
	servers.splice(0)[0]?.stop(true);
	await watch.check();
	watch.stop();
	expect(watch.status()).toEqual({ version: "1.9.0" });
});
