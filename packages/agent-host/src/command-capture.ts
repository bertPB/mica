export const commandCaptureSource = `
import { spawn } from "node:child_process";
import { open, writeFile } from "node:fs/promises";
import { constants } from "node:os";
import { createConnection } from "node:net";
const controlPath = process.env.MICA_CAPTURE_CONTROL;
delete process.env.MICA_CAPTURE_CONTROL;

const [binary, logPath, ...args] = process.argv.slice(2);
let raw;
let failed = false;
let writes = Promise.resolve();
async function failure(error) {
	if (failed) return;
	failed = true;
	if (controlPath) await new Promise((resolve) => {
		const socket = createConnection(controlPath);
		socket.on("error", resolve);
		socket.on("close", resolve);
		socket.on("connect", () => socket.end(JSON.stringify("Raw log capture failed: " + error.message)));
	});
	try {
		await writeFile(logPath + ".note", "Raw log capture failed: " + error.message, { mode: 0o600 });
	} catch {}
}
try {
	raw = await open(logPath, "a", 0o600);
} catch (error) { await failure(error); }
function capture(data) {
	writes = writes.then(async () => {
		if (!raw || failed) return;
		await raw.writeFile(data);
	}).catch(failure);
	return writes;
}
const child = spawn(binary, args, { stdio: ["inherit", "pipe", "pipe"] });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"]) {
	process.on(signal, () => child.kill(signal));
}
function pipe(input, output) {
	input.on("data", (data) => {
		input.pause();
		Promise.all([
			capture(data),
			new Promise((resolve) => output.write(data, resolve)),
		]).then(() => input.resume());
	});
}
pipe(child.stdout, process.stdout);
pipe(child.stderr, process.stderr);
child.on("error", (error) => { process.stderr.write(error.message + "\\n"); });
child.on("close", async (code, signal) => {
	await writes;
	try { await raw?.close(); } catch (error) { await failure(error); }
	process.exitCode = code ?? (signal ? 128 + constants.signals[signal] : 127);
	if (signal) {
		process.removeAllListeners(signal);
		process.kill(process.pid, signal);
	}
});
`;
