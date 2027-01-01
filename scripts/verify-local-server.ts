/**
 * Tries out an installed server on its own computer, with a model that is faked here: the one for
 * Windows from inside its distribution (docs/local-server.md), or the package for Ubuntu and
 * Debian. It writes a model into the server's settings, so use a test installation.
 *
 *   verify-local-server.ts <port> <pairing code>   pairs, then works: shell, edit, web page, terminal
 *   verify-local-server.ts <port>                  after a restart or update: is it all still there?
 *   verify-local-server.ts <port> browser          lets the agent use its browser, downloaded first
 *   verify-local-server.ts <port> cut              runs a long command, waits until an update cuts it
 *                                                  off, and looks whether the agent goes on
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

const [port, what] = process.argv.slice(2);
const project = join(homedir(), "verify");
const kept = join(project, "kept.json");
const MODEL_PORT = 30199;

type Call = [tool: string, input: Record<string, unknown>];
const SCENES: Record<string, Call[]> = {
	work: [
		["bash", { command: "echo written > note.txt; id -un; grep Seccomp: /proc/self/status" }],
		[
			"bash",
			{
				command:
					"git init -q; git add note.txt; git -c user.name=verify -c user.email=verify@example.com commit -qm verify; git log -1 --format=%s",
			},
		],
		["read", { path: "note.txt" }],
		["edit", { path: "note.txt", edits: [{ oldText: "written", newText: "edited" }] }],
		["fetch_content", { url: "https://docs.python.org/3/tutorial/introduction.html" }],
	],
	browser: [
		["browser_run", { code: "await page.goto('https://example.com'); return await page.title();" }],
	],
	again: [["bash", { command: "cat note.txt" }]],
	cut: [["bash", { command: "timeout 600 tail -f /dev/null", timeout: 700 }]],
};

/** Plays the scene that the last message names, one tool call for each answer. */
function fakeModel(): void {
	Bun.serve({
		hostname: "127.0.0.1",
		port: MODEL_PORT,
		idleTimeout: 255,
		async fetch(request) {
			const { messages } = (await request.json()) as {
				messages: { role: string; content: unknown }[];
			};
			const last = messages.findLastIndex((message) => message.role === "user");
			const asked = JSON.stringify(messages[last]?.content);
			const scene = Object.keys(SCENES).find((name) => asked.includes(`play ${name}`));
			const call =
				scene && SCENES[scene]?.[messages.slice(last).filter(({ role }) => role === "tool").length];
			const delta = call
				? {
						tool_calls: [
							{
								index: 0,
								id: `call_${crypto.randomUUID()}`,
								type: "function",
								function: { name: call[0], arguments: JSON.stringify(call[1]) },
							},
						],
					}
				: { content: "The scene is over." };
			const chunk = (choice: object, more = {}) =>
				`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "fake", choices: [{ index: 0, ...choice }], ...more })}\n\n`;
			return new Response(
				chunk({ delta: { role: "assistant", ...delta }, finish_reason: null }) +
					chunk(
						{ delta: {}, finish_reason: call ? "tool_calls" : "stop" },
						{ usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
					) +
					"data: [DONE]\n\n",
				{ headers: { "content-type": "text/event-stream" } },
			);
		},
	});
	const agentDir = join(homedir(), ".pi", "agent");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				fake: {
					baseUrl: `http://127.0.0.1:${MODEL_PORT}/v1`,
					api: "openai-completions",
					apiKey: "none",
					models: [{ id: "fake" }],
				},
			},
		}),
	);
}

// biome-ignore lint/suspicious/noExplicitAny: read as JSON, and the assertions are the check
type Answer = any;
type Frame = { kind: string; [key: string]: Answer };

async function connect(first: object) {
	const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
	const waiting = new Map<string, PromiseWithResolvers<Answer>>();
	const seen: Frame[] = [];
	const ready = Promise.withResolvers<Frame>();
	ws.onclose = () => {
		for (const { reject } of [ready, ...waiting.values()]) reject(new Error("closed"));
	};
	ws.onmessage = ({ data }) => {
		const frame = JSON.parse(String(data)) as Frame;
		if (frame.kind === "hello") ws.send(JSON.stringify(first));
		else if (frame.kind === "authenticated" || frame.kind === "paired") ready.resolve(frame);
		else if (frame.kind === "auth-error") ready.reject(new Error(frame.code));
		else if (frame.kind === "result") waiting.get(frame.id)?.resolve(frame.data);
		else if (frame.kind === "error") waiting.get(frame.id)?.reject(new Error(frame.error.message));
		else seen.push(frame);
	};
	const welcome = await ready.promise;
	return {
		welcome,
		seen,
		close: () => ws.close(),
		send(payload: object): Promise<Answer> {
			const id = crypto.randomUUID();
			const answer = Promise.withResolvers<Answer>();
			waiting.set(id, answer);
			ws.send(JSON.stringify({ id, payload }));
			return answer.promise;
		},
	};
}

async function until<T>(what: string, seconds: number, look: () => T | undefined | false) {
	const begin = Date.now();
	for (;;) {
		const found = look();
		if (found) {
			console.log(`ok ${what} (${((Date.now() - begin) / 1000).toFixed(1)} s)`);
			return found;
		}
		if (Date.now() - begin > seconds * 1000) throw new Error(`${what}: not after ${seconds} s`);
		await Bun.sleep(50);
	}
}

type Client = Awaited<ReturnType<typeof connect>>;

/** Sends a message and returns what each tool answered. */
async function play(client: Client, sessionId: string, scene: string, seconds = 60) {
	const from = client.seen.length;
	const events = () =>
		client.seen
			.slice(from)
			.flatMap((frame) => (frame.sessionId === sessionId ? [frame.event] : []));
	await client.send({ command: "prompt", sessionId, text: `play ${scene}` });
	await until(`a turn that plays ${scene}`, seconds, () =>
		events().some((event) => event.type === "turn.recorded" || event.type === "agent.end"),
	);
	const answers = events().filter((event) => event.type === "tool.end");
	assert.equal(answers.length, SCENES[scene]?.length, JSON.stringify(events().slice(-5)));
	for (const answer of answers)
		assert.ok(!answer.isError, `a tool failed: ${JSON.stringify(answer).slice(0, 1500)}`);
	return answers.map((answer) => JSON.stringify(answer));
}

/** How often the agent has ended a turn, or nothing while no server answers. */
async function ends({ credential, sessionId }: { credential: string; sessionId: string }) {
	const client = await connect({ kind: "authenticate", credential }).catch(() => undefined);
	const messages = await client?.send({ command: "getMessages", sessionId }).catch(() => undefined);
	client?.close();
	return messages && JSON.stringify(messages).split("The scene is over").length - 1;
}

fakeModel();
if (what && what !== "browser" && what !== "cut") {
	mkdirSync(project, { recursive: true });
	assert.ok(!existsSync(kept), "this installation was tried before");
	const pairing = await connect({ kind: "pair", code: what, deviceName: "verify" });
	const { credential } = pairing.welcome;
	console.log("ok paired");
	const client = await connect({ kind: "authenticate", credential });
	const made = await client.send({ command: "newSession", cwd: project });
	const sessionId = made.sessionId ?? made.session?.id ?? made.id;
	assert.ok(sessionId, JSON.stringify(made));
	await client.send({ command: "subscribe", sessionId });
	await client.send({ command: "setModel", sessionId, provider: "fake", modelId: "fake" });
	const [shell, commit, , , page] = await play(client, sessionId, "work");
	assert.ok(shell?.includes(userInfo().username));
	if (existsSync("/etc/mica/no-windows.bpf"))
		assert.match(shell ?? "", /Seccomp:\\+t2/, "the agent's shell runs without the filter");
	assert.match(commit ?? "", /verify/);
	assert.match(page ?? "", /Informal Introduction/);
	assert.equal(readFileSync(join(project, "note.txt"), "utf8"), "edited\n");

	const opened = await client.send({ command: "openTerminal", sessionId, cols: 80, rows: 24 });
	const terminalId = opened.id ?? opened.terminal?.id;
	await client.send({ command: "attachTerminal", terminalId, cols: 80, rows: 24 });
	await client.send({ command: "terminalInput", terminalId, data: "echo $((40 + 2))-seen\r" });
	await until("a terminal", 10, () =>
		client.seen.some(
			(frame) => frame.kind === "terminal-event" && JSON.stringify(frame.event).includes("42-seen"),
		),
	);
	writeFileSync(kept, JSON.stringify({ credential, sessionId }));
} else {
	const { credential, sessionId } = JSON.parse(readFileSync(kept, "utf8"));
	const client = await connect({ kind: "authenticate", credential });
	console.log("ok the device is still paired");
	await client.send({ command: "subscribe", sessionId });
	const before = await client.send({ command: "getMessages", sessionId });
	assert.match(JSON.stringify(before), /The scene is over/, "the conversation is gone");
	console.log("ok the conversation is still there");
	if (what === "cut") {
		const count = (await ends({ credential, sessionId })) ?? 0;
		await client.send({ command: "prompt", sessionId, text: "play cut" });
		await until("a long command runs", 30, () =>
			client.seen.some((frame) => frame.event?.type === "tool.start"),
		);
		let now: number | undefined;
		for (let tries = 0; tries < 300 && !(now && now > count); tries += 1) {
			await Bun.sleep(1_000);
			now = await ends({ credential, sessionId });
		}
		assert.ok(now && now > count, "the agent did not go on");
		console.log("ok the agent went on after the command was cut off");
	} else if (what)
		assert.match((await play(client, sessionId, what, 240))[0] ?? "", /Example Domain/);
	else assert.match((await play(client, sessionId, "again"))[0] ?? "", /edited/);
}
console.log("all well");
process.exit(0);
