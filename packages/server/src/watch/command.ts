import { spawn } from "node:child_process";
import type { GitHubWatchStatus } from "@mica/protocol";
import type { CommandWatchTarget } from "../github/watches.ts";
import { stripTerminalControls } from "../terminal/output.ts";

export async function pollCommand(
	target: CommandWatchTarget,
): Promise<{ status: GitHubWatchStatus; detail?: string }> {
	return new Promise((resolve) => {
		const child = spawn("bash", ["-c", target.command], {
			cwd: target.cwd,
			detached: true,
			env: { PYTHONUNBUFFERED: "1", ...process.env },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let output = Buffer.alloc(0);
		let killed = false;
		const append = (chunk: Buffer) => {
			output = Buffer.concat([output, chunk.subarray(-2048)]).subarray(-2048);
		};
		child.stdout.on("data", append);
		child.stderr.on("data", append);
		// A check is a question, so nothing it started may outlive it.
		const killGroup = () => {
			if (!child.pid) return;
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {
				// The group is already gone; a failure here must not take the server down.
			}
		};
		const timer = setTimeout(
			() => {
				killed = true;
				killGroup();
			},
			Math.min(target.everyMs, 60_000),
		);
		child.once("error", (error) => {
			clearTimeout(timer);
			resolve({ status: "unavailable", detail: error.message });
		});
		let exitCode: number | null = null;
		// The shell exiting is the answer; killing what it left behind lets inherited pipes close.
		child.once("exit", (code) => {
			clearTimeout(timer);
			exitCode = code;
			killGroup();
		});
		child.once("close", () => {
			output = Buffer.from(output.toString()).subarray(-2048);
			while (((output[0] ?? 0) & 0xc0) === 0x80) output = output.subarray(1);
			const tail = stripTerminalControls({ pendingControl: "" }, output.toString())
				.replace(/\r\n/g, "\n")
				.split("\n")
				.map((line) => line.split("\r").findLast(Boolean) ?? "")
				.join("\n")
				.trimEnd()
				.split("\n")
				.slice(-20)
				.join("\n");
			resolve({ status: !killed && exitCode === 0 ? "passed" : "pending", detail: tail });
		});
	});
}
