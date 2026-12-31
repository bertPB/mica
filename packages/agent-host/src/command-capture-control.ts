import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function captureControl(report: (note: string) => void) {
	const path = join(tmpdir(), `pc-${randomUUID()}.sock`);
	const server = createServer((socket) => {
		let data = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk) => {
			data += chunk;
		});
		socket.on("error", () => report("Raw log capture status unknown: control channel failed"));
		socket.on("end", () => {
			try {
				const message: unknown = JSON.parse(data);
				if (typeof message !== "string") throw new Error("invalid status");
				report(message);
			} catch {
				report("Raw log capture status unknown: malformed control data");
			}
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(path, resolve);
	});
	return { path, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
