import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveShell, spawnTerminalProcess } from "./pty.ts";

/** Whether a pid is still around, without caring whose it is. */
function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (condition()) return;
		await Bun.sleep(20);
	}
}

function waitForOutput(chunks: string[], needle: string): Promise<void> {
	if (chunks.join("").includes(needle)) return Promise.resolve();
	return new Promise((resolve, reject) => {
		const interval = setInterval(() => {
			if (!chunks.join("").includes(needle)) return;
			clearInterval(interval);
			clearTimeout(timer);
			resolve();
		}, 10);
		const timer = setTimeout(() => {
			clearInterval(interval);
			reject(new Error(`did not receive ${needle}`));
		}, 5_000);
	});
}

describe("spawnTerminalProcess", () => {
	test("starts an interactive shell, resizes it, and reports a clean exit", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "mica-pty-test-"));
		const chunks: string[] = [];
		const terminal = await spawnTerminalProcess({
			cwd,
			cols: 80,
			rows: 24,
			onChunk: (chunk) => chunks.push(chunk),
		});
		try {
			terminal.resize(100, 40);
			terminal.write("printf 'mica-pty-ok\\n'\n");
			await waitForOutput(chunks, "mica-pty-ok");
			terminal.write("exit\n");
			await expect(terminal.exited).resolves.toMatchObject({ exitCode: 0, cancelled: false });
		} finally {
			try {
				terminal.kill();
			} catch {
				// The shell already exited on the successful path.
			}
			await rm(cwd, { recursive: true, force: true });
		}
	});

	/*
	 * Why `kill` and `stop` act on the group rather than the shell.
	 *
	 * A terminal's children are the user's background jobs. Signalling only the
	 * shell leaves them running with nothing left to show them, which is a leak
	 * nobody can see. A pty child is a session leader, so its pid is also its
	 * group id and a negative pid reaches everything it started.
	 */
	test("killing the terminal takes the shell's children with it", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "mica-pty-test-"));
		const chunks: string[] = [];
		const terminal = await spawnTerminalProcess({
			cwd,
			cols: 80,
			rows: 24,
			onChunk: (chunk) => chunks.push(chunk),
		});
		try {
			// A child that would outlive a shell-only kill by a long way.
			terminal.write("sleep 300 & echo CHILD-$!\n");
			await waitForOutput(chunks, "CHILD-");
			const childPid = Number(/CHILD-(\d+)/.exec(chunks.join(""))?.[1]);
			expect(Number.isInteger(childPid)).toBe(true);
			expect(alive(childPid)).toBe(true);

			terminal.kill();
			await terminal.exited;
			// The signal is delivered to the group, so the sleep goes with the shell.
			await waitFor(() => !alive(childPid));
			expect(alive(childPid)).toBe(false);
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});

	/*
	 * `stop` exists so a shell can run its EXIT trap. A group kill with no grace
	 * would take the shell down before the trap ran.
	 */
	test("stopping lets the shell run its exit trap first", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "mica-pty-test-"));
		const chunks: string[] = [];
		const terminal = await spawnTerminalProcess({
			cwd,
			cols: 80,
			rows: 24,
			onChunk: (chunk) => chunks.push(chunk),
		});
		try {
			terminal.write("trap 'printf TRAP-RAN\\\\n' EXIT\n");
			terminal.write("printf ARMED\\\\n\n");
			await waitForOutput(chunks, "ARMED");

			await terminal.stop();
			await expect(terminal.exited).resolves.toMatchObject({ cancelled: true });
			await waitForOutput(chunks, "TRAP-RAN");
		} finally {
			try {
				terminal.kill();
			} catch {
				// Already stopped on the successful path.
			}
			await rm(cwd, { recursive: true, force: true });
		}
	});

	test("a shell is found even with no SHELL in the environment", () => {
		expect(resolveShell({})).toMatch(/^\/(usr\/)?bin\/(bash|zsh|sh)$/);
		expect(resolveShell({ SHELL: "/definitely/not/here" })).toMatch(/bin/);
	});
});
