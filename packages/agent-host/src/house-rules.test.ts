import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import houseRulesExtension, {
	bashBackground,
	bashFileWrite,
	contextFilesSection,
	HOUSE_RULES,
} from "./house-rules.ts";

type Handler = (
	event: { systemPrompt: string },
	ctx?: { cwd: string },
) => { systemPrompt: string } | undefined;

function handlerFor(): Handler {
	let captured: Handler | undefined;
	houseRulesExtension({
		on: (event: string, handler: Handler) => {
			if (event === "before_agent_start") captured = handler;
		},
	} as unknown as ExtensionAPI);
	if (!captured) throw new Error("no before_agent_start handler registered");
	return captured;
}

test("blocks bash commands that write files in place, and nothing else", () => {
	for (const command of [
		"sed -i 's/a/b/' x.json",
		"perl -pi -e 's/a/b/' x",
		"echo hi | sudo tee out.txt",
		"cat <<'EOF' | tee notes.md\nx\nEOF",
		"cat > /tmp/body.md <<'EOF'\nx\nEOF",
		"cat <<EOF > notes.md\nx\nEOF",
		"cat a.txt > b.txt",
	])
		expect(bashFileWrite(command)).toBe(true);
	for (const command of [
		"sed -n 1,20p x.ts",
		"cat x.log > /dev/null 2>&1",
		'git commit -m "use tee or cat > file carefully"',
		"grep -rn committee src",
		`gcloud logging read 'q' --format="value(x)" 2>&1 | tee /tmp/out.txt | wc -l`,
		"bun test 2>&1 | tee test.log",
	])
		expect(bashFileWrite(command)).toBe(false);
});

test("blocks background shell operators and launchers but preserves redirects and quoted text", () => {
	for (const command of [
		"bun dev &",
		"bun dev & sleep 5; curl localhost:3000",
		"nohup bun dev",
		"cd app && setsid bun dev",
		"disown %1",
		"env NODE_ENV=dev /usr/bin/nohup bun dev",
		"sleep 10 & echo wait",
		"bun dev & cat <<EOF\nx\nEOF",
		"cat <<EOF\nEOF\nbun dev &",
		"(timeout 40 node a.js &); bun dev &",
		"sleep 10 & echo then wait",
		"timeout 0 node server.js &",
		"timeout -k 1 0 sleep infinity &",
		"timeout --foreground node server.js &",
	])
		expect(bashBackground(command)).toBe(true);
	for (const command of [
		"a && b",
		"a 2>&1",
		"a &>log",
		"a >&2",
		"a |& b",
		"echo 'nohup a &'",
		'echo "setsid &"',
		"echo \\&",
		"echo nohup # &",
		"bun test -- nohup",
		"curl -o a x & curl -o b y & wait",
		"for h in a b; do ping $h & done; wait",
		"python3 - <<'EOF'\nprint(1 & 3)\nEOF",
		"cat <<EOF | grep x\na & b\nEOF\necho done",
		"echo $((7 & 3))",
		"if true; then a & b & wait; fi",
		"(timeout 40 node a.js 8080 &) ; sleep 1; curl localhost:8080",
		"setsid -w ssh-copy-id host",
		"timeout .5 sleep infinity &",
		"timeout -s KILL --kill-after=2 30s node a.js &",
	])
		expect(bashBackground(command)).toBe(false);
});

test("appends the house rules to a subagent prompt, once", () => {
	const handler = handlerFor();
	const first = handler({ systemPrompt: "You are a helper." });
	expect(first?.systemPrompt).toContain("You are a helper.");
	for (const rule of HOUSE_RULES) expect(first?.systemPrompt).toContain(rule);
	expect(handler({ systemPrompt: first?.systemPrompt ?? "" })).toBeUndefined();
});

test("requires native workflows only in primary sessions", () => {
	const rules = HOUSE_RULES.join("\n");
	expect(rules).toContain("mica-brainstorming");
	expect(rules).toContain("mica-writing-plans");
	expect(rules).toContain("propose_plan");
	expect(rules).toContain("must not restart brainstorming");
	expect(rules).toContain("bug fixes");
});

test("carries the AGENTS.md chain a subagent would otherwise lose", () => {
	const root = mkdtempSync(join(tmpdir(), "mica-house-rules-"));
	const agentDir = join(root, "agent");
	const project = join(root, "project");
	mkdirSync(agentDir);
	mkdirSync(project);
	writeFileSync(join(agentDir, "AGENTS.md"), "global rule", "utf8");
	writeFileSync(join(project, "AGENTS.md"), "project rule", "utf8");

	const section = contextFilesSection(project, agentDir);
	expect(section).toContain("<project_context>");
	expect(section).toContain("global rule");
	expect(section).toContain("project rule");

	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		const handler = handlerFor();
		const result = handler({ systemPrompt: "You are a helper." }, { cwd: project });
		expect(result?.systemPrompt).toContain("project rule");
		// A prompt that already carries its own context block is left alone.
		const withContext = handler(
			{ systemPrompt: "You are a helper.\n\n<project_context>\n</project_context>" },
			{ cwd: project },
		);
		expect(withContext?.systemPrompt).not.toContain("project rule");
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	}
});

test("steers background commands to managed tools and blocks waiting only when watch is active", () => {
	let active = true;
	let call:
		| ((input: { toolName: string; input: { command: string } }) => {
				block?: boolean;
				reason?: string;
		  })
		| undefined;
	houseRulesExtension({
		getActiveTools: () => (active ? ["watch"] : []),
		on: (event: string, handler: typeof call) => {
			if (event === "tool_call") call = handler;
		},
	} as unknown as ExtensionAPI);
	if (!call) throw new Error("no tool_call handler registered");
	const handler = call;
	const check = (command: string) => handler({ toolName: "bash", input: { command } });
	expect(check("bun test &").reason).toContain("start_job for one-shot commands");
	for (const command of [
		"sleep 75; cat x.log",
		"sleep 1m && gh run view 1",
		'for i in $(seq 1 60); do n=$(grep -l x *.log | wc -l); [ "$n" -eq 4 ] && break; sleep 15; done',
		"while pgrep -x curl >/dev/null; do sleep 10; done",
		"cd /x && sleep 240; gh pr checks 1",
		"sleep .25m 14.5s .5",
	]) {
		active = true;
		expect(check(command).reason).toContain("Use watch");
		active = false;
		expect(check(command).block).toBeUndefined();
	}
	active = true;
	for (const command of [
		"sleep 2 && curl localhost:3000",
		"until curl -s x; do sleep 1; done",
		'python -c "import time; time.sleep(60)"',
		"echo sleep 60",
		"cat <<EOF\nsleep 90\nEOF",
		"cat <<'END-DATA'\nsleep 90\nEND-DATA",
		"timeout 5 sleep 3",
	])
		expect(check(command).block).toBeUndefined();
});
