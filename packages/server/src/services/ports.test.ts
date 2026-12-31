import { describe, expect, test } from "bun:test";
import { listeningTargetsForProcessTree, type ProcFs } from "./ports.ts";

function fixture(): { fs: ProcFs; files: Map<string, string>; links: Map<string, string> } {
	const files = new Map<string, string>();
	const links = new Map<string, string>();
	const fs: ProcFs = {
		readdir: (path) => {
			const prefix = `${path}/`;
			const names = new Set<string>();
			for (const candidate of [...files.keys(), ...links.keys()]) {
				if (!candidate.startsWith(prefix)) continue;
				const name = candidate.slice(prefix.length).split("/")[0];
				if (name) names.add(name);
			}
			return [...names];
		},
		readFile: (path) => {
			const content = files.get(path);
			if (content === undefined) throw new Error(`missing fixture file ${path}`);
			return content;
		},
		readlink: (path) => {
			const target = links.get(path);
			if (target === undefined) throw new Error(`missing fixture link ${path}`);
			return target;
		},
	};
	return { fs, files, links };
}

function tcpRow(port: number, inode: string, state = "0A"): string {
	return `0: 0100007F:${port.toString(16).padStart(4, "0")} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000 1000 0 ${inode} 1 0000000000000000 100 0 0 10 0`;
}

describe("listeningTargetsForProcessTree", () => {
	test("only returns listening sockets owned by the managed process tree", () => {
		const { fs, files, links } = fixture();
		files.set("/fixture/10/task/11/children", "20");
		files.set("/fixture/20/task/20/children", "");
		files.set("/fixture/10/fd/3", "");
		files.set("/fixture/20/fd/4", "");
		links.set("/fixture/10/fd/3", "socket:[111]");
		links.set("/fixture/20/fd/4", "socket:[222]");
		files.set(
			"/fixture/net/tcp",
			[
				"  sl local_address rem_address st tx_queue tr tm->when retrnsmt uid timeout inode",
				tcpRow(41001, "111"),
				tcpRow(41002, "999"),
			].join("\n"),
		);
		files.set(
			"/fixture/net/tcp6",
			[
				"header",
				tcpRow(41003, "222").replace("0100007F:", "00000000000000000000000001000000:"),
			].join("\n"),
		);

		expect(listeningTargetsForProcessTree(10, { procRoot: "/fixture", fs })).toEqual([
			{ host: "127.0.0.1", port: 41001 },
			{ host: "::1", port: 41003 },
		]);
		expect(listeningTargetsForProcessTree(999, { procRoot: "/fixture", fs })).toEqual([]);
	});

	test("ignores established sockets and malformed proc entries", () => {
		const { fs, files, links } = fixture();
		files.set("/fixture/10/task/10/children", "");
		links.set("/fixture/10/fd/3", "socket:[111]");
		files.set(
			"/fixture/net/tcp",
			["header", tcpRow(41001, "111", "01"), "not a tcp row"].join("\n"),
		);
		expect(listeningTargetsForProcessTree(10, { procRoot: "/fixture", fs })).toEqual([]);
	});

	test("retains the bound address without claiming another listener", () => {
		const { fs, files, links } = fixture();
		files.set("/fixture/10/task/10/children", "");
		links.set("/fixture/10/fd/3", "socket:[111]");
		files.set(
			"/fixture/net/tcp",
			["header", tcpRow(41001, "111").replace("0100007F:", "0200007F:"), tcpRow(41001, "999")].join(
				"\n",
			),
		);
		expect(listeningTargetsForProcessTree(10, { procRoot: "/fixture", fs })).toEqual([
			{ host: "127.0.0.2", port: 41001 },
		]);
	});
});
