import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type {
	ExecutionTarget,
	PcGrantRef,
	PcHost,
	PcOperation,
	PcRunResult,
	ServerFrame,
} from "@mica/protocol";
import type { PcAccessService, PcSubject } from "./access.ts";

const ENDLESS = "wait forever";
const isEndless = (operation: PcOperation) =>
	operation.op === "shell" && operation.command === ENDLESS;

/**
 * A PC for tests. Its C: drive is a folder here, and all it can run is `pcGit`'s git command and
 * the one that removes a work folder.
 */
export class PcFixture {
	readonly host: PcHost = {
		deviceId: "desk",
		name: "DESK",
		account: "DESK\\user",
		allowed: true,
		home: "C:\\Users\\user",
		roots: [],
	};
	/** What the user answers when asked for access. */
	answer: boolean | Promise<boolean> = true;
	/** The approvals asked for, by title. */
	readonly asked: string[] = [];
	/** Something runs in a folder that is to be removed. */
	inUse = false;
	/** What the app remembers until it is closed. */
	readonly grants: PcGrantRef[] = [];

	constructor(readonly drive: string) {}

	folder(cwd: string): ExecutionTarget {
		return { kind: "pc", deviceId: this.host.deviceId, deviceName: this.host.name, cwd };
	}

	/** Where a path on the PC is here. */
	path(path: string): string {
		return path.replaceAll("\\", "/").replace(/^C:/u, this.drive);
	}

	readonly run = async (operation: PcOperation): Promise<PcRunResult> => {
		if (operation.op === "read") {
			const path = this.path(operation.path);
			if (!existsSync(path)) return { status: "error", message: "Cannot read" };
			const content = statSync(path).isDirectory()
				? readdirSync(path)
						.map((name) => `${name}\\`)
						.join("\n")
				: "";
			return { status: "ok", op: "read", content, totalLines: 1, truncated: false };
		}
		if (operation.op === "write") {
			const path = this.path(operation.path);
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, operation.content);
			return { status: "ok", op: "write", bytes: operation.content.length };
		}
		if (operation.op !== "shell") throw new Error(operation.op);
		const [, removed] = /^\$folder = '(.+)'$/mu.exec(operation.command) ?? [];
		if (removed) {
			if (!this.inUse) rmSync(this.path(removed), { recursive: true, force: true });
			const exitCode = this.inUse ? 1 : 0;
			return { status: "ok", op: "shell", exitCode, output: "", truncated: false, durationMs: 1 };
		}
		const call = /& git -C (.+?)(?: \| Where-Object \{ \$_ -cmatch '(.+)' \})?$/mu;
		const [, git = "", matching = ""] = call.exec(operation.command) ?? [];
		const args = [...git.matchAll(/'((?:[^']|'')*)'/gu)].map(([, arg = ""]) =>
			/^C:/u.test(arg) ? this.path(arg.replaceAll("''", "'")) : arg.replaceAll("''", "'"),
		);
		const { exitCode, stdout, stderr } = Bun.spawnSync(["git", "-C", ...args]);
		const lines = stdout.toString().match(/.*\n/gu) ?? [];
		const picked = lines.filter((line) => new RegExp(matching, "u").test(line)).join("");
		const output = `${stderr}mica:stdout\n${picked}`
			.replaceAll(this.drive, "C:")
			.replaceAll("\n", "\r\n");
		return { status: "ok", op: "shell", exitCode, output, truncated: false, durationMs: 1 };
	};

	/** A command that goes on until it is stopped. Its folder is in use until then. */
	runUntilCancelled(service: PcAccessService, subject: PcSubject, target: ExecutionTarget) {
		this.inUse = true;
		return service.run(subject, target, {
			op: "shell",
			command: ENDLESS,
			cwd: target.cwd,
			timeoutMs: 60_000,
		});
	}

	/** Opens its app, which stays until the returned function closes the connection. */
	connect(
		service: PcAccessService,
		targetFor: (id: string) => ExecutionTarget | undefined = () => undefined,
	): () => void {
		const receive = async (frame: ServerFrame): Promise<void> => {
			if (frame.kind === "pc-grant-request") {
				const { sessionId, grantId } = frame;
				this.asked.push(frame.sessionTitle);
				const allowed = await this.answer;
				if (allowed) this.grants.push({ sessionId, grantId });
				service.resolveGrant(socket, { sessionId, grantId }, allowed);
			}
			if (frame.kind === "pc-grant-revoke") {
				const index = this.grants.findIndex(({ grantId }) => grantId === frame.grantId);
				if (index >= 0) this.grants.splice(index, 1);
			}
			if (frame.kind === "pc-run-cancel") {
				this.inUse = false;
				service.resolveRun(socket, frame.requestId, { status: "cancelled" });
			}
			if (frame.kind === "pc-run-request" && !isEndless(frame.operation))
				service.resolveRun(socket, frame.requestId, await this.run(frame.operation));
		};
		const socket = { send: (data: string) => queueMicrotask(() => receive(JSON.parse(data))) };
		service.register(socket, this.host, [...this.grants], targetFor);
		return () => service.disconnect(socket);
	}
}
