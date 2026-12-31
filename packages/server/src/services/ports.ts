import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { endianness } from "node:os";
import { join } from "node:path";

export type ServiceTarget = { host: string; port: number };

export function listenerOwnsHost(listener: string, host: string): boolean {
	return listener === host || (host.includes(":") ? listener === "::" : listener === "0.0.0.0");
}

function procAddress(hex: string, ipv6: boolean): string | undefined {
	if (hex.length !== (ipv6 ? 32 : 8) || !/^[\da-f]+$/i.test(hex)) return undefined;
	const bytes = Buffer.from(hex, "hex");
	if (endianness() === "LE") bytes.swap32();
	if (!ipv6) return [...bytes].join(".");
	const groups = bytes.toString("hex").match(/.{4}/g);
	return new URL(`http://[${groups?.join(":")}]`).hostname.slice(1, -1);
}

export type ProcFs = {
	readdir: (path: string) => string[];
	readFile: (path: string) => string;
	readlink: (path: string) => string;
};

const nativeProcFs: ProcFs = {
	readdir: (path) => readdirSync(path),
	readFile: (path) => readFileSync(path, "utf8"),
	readlink: (path) => readlinkSync(path),
};

export type ProcPortDiscoveryOptions = {
	/** Alternate proc root for deterministic fixture tests. */
	procRoot?: string;
	fs?: ProcFs;
	/** Shared by the scans of one sweep, so they read the kernel's tables once. */
	listeners?: () => Listener[];
};

type Listener = ServiceTarget & { inode: string };

/** Reads every listening socket on the first call and answers from that afterwards. */
export function listenersOnce(): () => Listener[] {
	let found: Listener[] | undefined;
	return () => {
		found ??= [...listeners("/proc", nativeProcFs)];
		return found;
	};
}

/**
 * Find TCP listeners held by a managed process or one of its descendants.
 *
 * Linux exposes socket inodes through `/proc/<pid>/fd` and maps those inodes to
 * local ports in `/proc/net/tcp*`. Matching those two views is important: looking
 * at all listening ports would claim unrelated host processes as a service.
 */
export function listeningTargetsForProcessTree(
	rootPid: number,
	options: ProcPortDiscoveryOptions = {},
): ServiceTarget[] | undefined {
	if (process.platform !== "linux") return undefined;
	if (!Number.isInteger(rootPid) || rootPid <= 0) return [];
	const procRoot = options.procRoot ?? "/proc";
	const fs = options.fs ?? nativeProcFs;
	const pids = processTree(rootPid, procRoot, fs);
	if (pids.size === 0) return [];

	const targets = new Map<string, ServiceTarget>();
	const inodes = new Set([...pids].flatMap((pid) => socketInodes(pid, procRoot, fs)));
	if (inodes.size === 0) return [];
	for (const { host, port, inode } of options.listeners?.() ?? listeners(procRoot, fs)) {
		if (inodes.has(inode)) targets.set(`${host}:${port}`, { host, port });
	}
	return [...targets.values()].sort((left, right) => left.port - right.port);
}

function socketInodes(pid: number, procRoot: string, fs: ProcFs): string[] {
	const inodes: string[] = [];
	{
		let descriptors: string[];
		try {
			descriptors = fs.readdir(join(procRoot, String(pid), "fd"));
		} catch {
			return inodes;
		}
		for (const descriptor of descriptors) {
			try {
				const target = fs.readlink(join(procRoot, String(pid), "fd", descriptor));
				const match = /^socket:\[(\d+)\]$/u.exec(target);
				if (match?.[1]) inodes.push(match[1]);
			} catch {
				// A process can close an fd between readdir and readlink.
			}
		}
	}
	return inodes;
}

function* listeners(procRoot: string, fs: ProcFs): Generator<Listener> {
	for (const table of ["tcp", "tcp6"]) {
		let content: string;
		try {
			content = fs.readFile(join(procRoot, "net", table));
		} catch {
			continue;
		}
		for (const line of content.split("\n").slice(1)) {
			const fields = line.trim().split(/\s+/u);
			if (fields.length < 10 || fields[3] !== "0A") continue;
			const local = fields[1]?.split(":");
			const host = procAddress(local?.[0] ?? "", table === "tcp6");
			const port = local?.[1] === undefined ? Number.NaN : Number.parseInt(local[1], 16);
			const inode = fields[9];
			if (host && Number.isInteger(port) && port > 0 && inode !== undefined) {
				yield { host, port, inode };
			}
		}
	}
}

export function listeningProcess(port: number, hosts: string[]) {
	if (process.platform !== "linux") return undefined;
	const inodes = new Set(
		[...listeners("/proc", nativeProcFs)]
			.filter(
				(target) =>
					target.port === port && hosts.some((host) => listenerOwnsHost(target.host, host)),
			)
			.map(({ inode }) => inode),
	);
	if (!inodes.size) return undefined;
	for (const name of readdirSync("/proc")) {
		const pid = Number(name);
		if (
			!Number.isInteger(pid) ||
			!socketInodes(pid, "/proc", nativeProcFs).some((inode) => inodes.has(inode))
		)
			continue;
		try {
			return {
				pid,
				command: readFileSync(join("/proc", name, "cmdline"), "utf8")
					.split("\0")
					.join(" ")
					.trim()
					.slice(0, 500),
			};
		} catch {
			return { pid, command: "command unavailable" };
		}
	}
}

function processTree(rootPid: number, procRoot: string, fs: ProcFs): Set<number> {
	const seen = new Set<number>();
	const pending = [rootPid];
	while (pending.length > 0) {
		const pid = pending.pop();
		if (pid === undefined || seen.has(pid)) continue;
		seen.add(pid);
		let tasks: string[];
		try {
			tasks = fs.readdir(join(procRoot, String(pid), "task"));
		} catch {
			continue;
		}
		for (const task of tasks) {
			try {
				const children = fs.readFile(join(procRoot, String(pid), "task", task, "children"));
				for (const value of children.trim().split(/\s+/u)) {
					const child = Number(value);
					if (Number.isInteger(child) && child > 0 && !seen.has(child)) pending.push(child);
				}
			} catch {
				/* A thread may exit during discovery. */
			}
		}
	}
	return seen;
}
