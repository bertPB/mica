import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";

export type CommandOutputNormalization = {
	originalCommand: string;
	effectiveCommand: string;
	status: "off" | "missing" | "incompatible" | "unchanged" | "rewritten" | "timeout";
	reason?: string;
};

const compatibility = new Map<string, { stamp: string; compatible: boolean }>();

async function query(binary: string, args: string[], signal?: AbortSignal, cwd?: string) {
	return new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
		const child = spawn(binary, args, {
			signal,
			cwd,
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "ignore"],
		});
		const kill = () => {
			if (process.platform !== "win32" && child.pid) {
				try {
					process.kill(-child.pid, "SIGKILL");
				} catch {
					child.kill("SIGKILL");
				}
			} else child.kill("SIGKILL");
		};
		const timer = setTimeout(() => {
			kill();
			reject(new Error("rtk rewrite timed out"));
		}, 2000);
		let stdout = "";
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
			if (stdout.length > 64 * 1024) kill();
		});
		child.on("error", (error) => {
			clearTimeout(timer);
			kill();
			reject(error);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code, stdout });
		});
	});
}

export async function normalizeCommandOutput(
	command: string,
	options: { rtk: "auto" | "off"; binary?: string; signal?: AbortSignal; cwd?: string },
): Promise<CommandOutputNormalization> {
	const base = { originalCommand: command, effectiveCommand: command };
	if (options.rtk === "off") return { ...base, status: "off" };
	const binary =
		Bun.which(options.binary ?? "rtk", { cwd: options.cwd, PATH: process.env.PATH }) ??
		options.binary ??
		"rtk";
	try {
		options.signal?.throwIfAborted();
		if (/(?:^|[\s;&|()<>])["']?(?:--help|--version|-h|-V)["']?(?=$|[\s;&|()<>])/.test(command))
			return { ...base, status: "unchanged" };
		const info = await stat(binary);
		const stamp = `${info.mtimeMs}:${info.size}`;
		let cached = compatibility.get(binary);
		if (cached?.stamp !== stamp) {
			const version = await query(binary, ["--version"], options.signal, options.cwd);
			const match = /^rtk (\d+)\.(\d+)\.(\d+)\b/.exec(version.stdout.trim());
			cached = {
				stamp,
				compatible:
					version.code === 0 && !!match && (Number(match[1]) > 0 || Number(match[2]) >= 51),
			};
			compatibility.set(binary, cached);
		}
		if (!cached.compatible)
			return { ...base, status: "incompatible", reason: "RTK 0.51.0 or newer is required" };
		const result = await query(binary, ["rewrite", command], options.signal, options.cwd);
		if (result.code === 2) throw new Error("RTK rewrite denied this command");
		if (result.code === 1) return { ...base, status: "unchanged" };
		if (result.code !== 0 && result.code !== 3)
			return { ...base, status: "incompatible", reason: "RTK rewrite failed" };
		const effectiveCommand = result.stdout.trim();
		if (!effectiveCommand || effectiveCommand.length > 64 * 1024)
			return { ...base, status: "incompatible", reason: "Invalid RTK rewrite response" };
		return {
			...base,
			effectiveCommand,
			status: effectiveCommand === command ? "unchanged" : "rewritten",
		};
	} catch (error) {
		if ((error as Error).message === "rtk rewrite timed out")
			return { ...base, status: "timeout", reason: "rtk rewrite timed out" };
		if ((error as NodeJS.ErrnoException).code === "ENOENT")
			return { ...base, status: "missing", reason: "RTK is not installed" };
		throw error;
	}
}
