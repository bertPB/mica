#!/usr/bin/env bun
/**
 * Builds the mica server for a Windows PC, which runs it in WSL. See docs/local-server.md.
 *
 *   bun scripts/build-local-server.ts <new directory>                  base and bundle
 *   bun scripts/build-local-server.ts <new directory> --without-base   only the bundle
 *
 * The base needs root and mmdebstrap, as on Debian and Ubuntu. The bundle needs neither.
 */
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const REPO = dirname(import.meta.dir);
const WSL = join(REPO, "wsl");
const PACKAGE = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));

/**
 * Raise it only when an installed base cannot become the new one through apt, for example with
 * the next Debian. Installed servers of the old base then refuse the bundle.
 */
const BASE = 1;

/** Installed by an update when they are missing, so that a new one needs no new base. */
const PACKAGES = [
	"bash",
	"ca-certificates",
	"curl",
	"gh",
	"git",
	"jq",
	"less",
	"nodejs",
	"openssh-client",
	"procps",
	"python3",
	"python3-venv",
	"unzip",
	"util-linux",
	"xz-utils",
];
/** Not in Debian. base/setup.sh adds where they come from. */
const FOREIGN_PACKAGES = ["gh", "nodejs"];

/** The baseline build, because some processors that Windows 11 supports have no AVX2. */
const BUN = {
	version: "1.4.5",
	sha256: "dcb23a18a1c2fff12d57bcef696dbbb42eb67fde29f43816ecb595459a24c463",
};
const RTK = {
	version: "0.51.0",
	sha256: "5028d3b19a8f0990d30fec9fbb07e32782bc5698e618fb1861aad8a9ccba4eb5",
};

const SERVER_PACKAGES = ["protocol", "server", "agent-host", "cli"];

/** In each package below node_modules/.bun whose name matches: what never runs here. */
const PRUNE: [packages: string, files: string][] = [
	["onnxruntime-node@*", "node_modules/onnxruntime-node/bin/napi-v6/{win32,darwin}"],
	["onnxruntime-node@*", "node_modules/onnxruntime-node/bin/napi-v6/linux/arm64"],
	// Already compiled into the build of transformers that Bun and Node load.
	["onnxruntime-web@*", "node_modules/onnxruntime-web"],
	["@huggingface+transformers@*", "node_modules/@huggingface/transformers/dist/*{.web,.min}.*"],
	["@huggingface+transformers@*", "node_modules/@huggingface/transformers/dist/transformers.js"],
	// The loader takes the baseline one on every processor.
	["@oh-my-pi+pi-natives-linux-x64@*", "node_modules/@oh-my-pi/*/*-modern.node"],
	// Java, which recheck uses only without its native program.
	["recheck-jar@*", "node_modules/recheck-jar"],
	["*-musl*@*", "node_modules"],
	// TypeScript itself reads its .d.ts files, for code navigation.
	["!typescript@*", "node_modules/**/*.{map,d.ts,d.mts,d.cts}"],
];

function fail(message: string): never {
	console.error(message);
	process.exit(1);
}

function run(cwd: string, ...command: string[]): string {
	const result = Bun.spawnSync(command, { cwd, stderr: "inherit", maxBuffer: 2 ** 28 });
	if (!result.success) fail(`${command.join(" ")} failed:\n${result.stdout}`);
	return result.stdout.toString().trim();
}

async function download(url: string, sha256: string, to: string): Promise<void> {
	const response = await fetch(url);
	if (!response.ok) fail(`${url}: ${response.status}`);
	const bytes = await response.arrayBuffer();
	const found = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
	if (found !== sha256) fail(`${url} has the checksum ${found}`);
	await Bun.write(to, bytes);
}

/**
 * What keeps agents away from the Windows drives.
 *
 * WSL offers the drives on a virtual socket (AF_VSOCK, port 50002 and 50003) to every process of
 * every distribution, whatever wsl.conf says, with the rights of the Windows user. So a program
 * can read C: without mounting it. This filter for setpriv refuses such sockets. io_uring can
 * open a socket without the call that is checked here, so it is refused too, as Docker does.
 */
function windowsFilter(): Uint8Array {
	const [LOAD, JUMP_EQUAL, JUMP_FROM, RETURN] = [0x20, 0x15, 0x35, 0x06];
	const [ALLOW, ERRNO] = [0x7fff0000, 0x00050000];
	const program: [code: number, yes: number, no: number, value: number][] = [
		[LOAD, 0, 0, 4], // the architecture
		[JUMP_EQUAL, 0, 8, 0xc000003e], // x86-64, else no such call
		[LOAD, 0, 0, 0], // the number of the call
		[JUMP_FROM, 6, 0, 0x40000000], // the x32 calls
		[JUMP_EQUAL, 5, 0, 425], // io_uring_setup
		[JUMP_EQUAL, 0, 2, 41], // socket
		[LOAD, 0, 0, 16], // its address family
		[JUMP_EQUAL, 1, 0, 40], // AF_VSOCK
		[RETURN, 0, 0, ALLOW],
		[RETURN, 0, 0, ERRNO | 97], // EAFNOSUPPORT
		[RETURN, 0, 0, ERRNO | 38], // ENOSYS
	];
	const bytes = new DataView(new ArrayBuffer(program.length * 8));
	program.forEach(([code, yes, no, value], index) => {
		bytes.setUint16(index * 8, code, true);
		bytes.setUint8(index * 8 + 2, yes);
		bytes.setUint8(index * 8 + 3, no);
		bytes.setUint32(index * 8 + 4, value, true);
	});
	return new Uint8Array(bytes.buffer);
}

function buildBase(work: string, out: string): void {
	const files = join(work, "base");
	cpSync(join(WSL, "base", "files"), files, { recursive: true });
	mkdirSync(join(files, "etc", "mica"), { recursive: true });
	writeFileSync(join(files, "etc", "mica", "no-windows.bpf"), windowsFilter());
	writeFileSync(join(files, "etc", "mica", "base"), `${BASE}\n`);
	cpSync(join(WSL, "base", "setup.sh"), join(files, "root", "setup.sh"));
	// The modes of a checkout depend on the umask of whoever made it.
	run(files, "chmod", "-R", "u=rwX,go=rX", ".");

	const name = "mica-server-base";
	const tar = join(work, `${name}.tar`);
	const keepOut = ["man", "locale", "info", "doc"].map(
		(folder) => `--dpkgopt=path-exclude=/usr/share/${folder}/*`,
	);
	const root = process.getuid?.() === 0 ? [] : ["sudo"];
	run(
		work,
		...root,
		"mmdebstrap",
		"--quiet",
		"--variant=minbase",
		...keepOut,
		"--dpkgopt=path-include=/usr/share/doc/*/copyright",
		`--include=${PACKAGES.filter((item) => !FOREIGN_PACKAGES.includes(item)).join(",")}`,
		// Not with sync-in, which would give / and wsl.conf the owner they have here.
		`--customize-hook=tar -C ${files} --owner=0 --group=0 -c . | tar -C "$1" -x`,
		'--customize-hook=chroot "$1" sh /root/setup.sh',
		'--customize-hook=rm "$1/root/setup.sh"',
		`--customize-hook=chroot "$1" dpkg-query -W >${join(work, "packages.txt")}`,
		"trixie",
		tar,
	);
	console.log(`base: ${size(tar)} unpacked`);
	// Names the exact versions, whose source is on snapshot.debian.org.
	cpSync(join(work, "packages.txt"), join(out, `${name}.packages.txt`));
	compress(tar, join(out, `${name}.tar.xz`));
}

async function buildBundle(work: string, out: string): Promise<void> {
	const root = join(work, "bundle");
	mkdirSync(join(root, "bin"), { recursive: true });
	for (const file of ["package.json", "bun.lock", "patches"])
		cpSync(join(REPO, file), join(root, file), { recursive: true });
	// The frozen lockfile wants to see the manifest of every package.
	for (const name of readdirSync(join(REPO, "packages"))) {
		const manifest = join("packages", name, "package.json");
		if (existsSync(join(REPO, manifest))) cpSync(join(REPO, manifest), join(root, manifest));
	}
	const filters = ["protocol", "server", "agent-host"].map((name) => `--filter=@mica/${name}`);
	run(root, process.execPath, "install", "--frozen-lockfile", "--production", ...filters);
	for (const name of readdirSync(join(root, "packages")))
		if (!SERVER_PACKAGES.includes(name))
			rmSync(join(root, "packages", name), { recursive: true, force: true });
	// Not installed through its manifest, which also asks for the whole UI.
	const scope = join(root, "packages", "cli", "node_modules", "@mica");
	mkdirSync(scope, { recursive: true });
	for (const name of ["protocol", "server"]) symlinkSync(`../../../${name}`, join(scope, name));

	for (const name of SERVER_PACKAGES)
		for (const folder of ["src", "skills"]) {
			const from = join(REPO, "packages", name, folder);
			if (existsSync(from))
				cpSync(from, join(root, "packages", name, folder), {
					recursive: true,
					filter: (path) => !/\.test\.ts$|-fixture\.ts$/.test(path),
				});
		}

	const store = join(root, "node_modules", ".bun");
	for (const [packages, files] of PRUNE) {
		const found = [...new Bun.Glob(packages).scanSync({ cwd: store, onlyFiles: false })];
		const gone = found.flatMap((name) => {
			const cwd = join(store, name);
			return [...new Bun.Glob(files).scanSync({ cwd, onlyFiles: false, dot: true })].map((path) =>
				join(cwd, path),
			);
		});
		if (gone.length === 0) fail(`nothing to leave out for ${packages} ${files}. Has it changed?`);
		for (const path of gone) rmSync(path, { recursive: true, force: true });
	}

	await download(
		`https://github.com/oven-sh/bun/releases/download/bun-v${BUN.version}/bun-linux-x64-baseline.zip`,
		BUN.sha256,
		join(work, "bun.zip"),
	);
	run(work, "unzip", "-q", "bun.zip");
	cpSync(join(work, "bun-linux-x64-baseline", "bun"), join(root, "bin", "bun"));
	await download(
		`https://github.com/rtk-ai/rtk/releases/download/v${RTK.version}/rtk-x86_64-unknown-linux-musl.tar.gz`,
		RTK.sha256,
		join(work, "rtk.tar.gz"),
	);
	run(join(root, "bin"), "tar", "-xzf", join(work, "rtk.tar.gz"), "rtk");

	for (const file of ["LICENSE", "LICENSE-OhMyPi-Tiny", "NOTICE"])
		cpSync(join(REPO, file), join(root, file));
	await writeLicences(root, store);

	for (const file of ["ctl", "chromium"]) {
		cpSync(join(WSL, file), join(root, file));
		chmodSync(join(root, file), 0o755);
	}
	writeFileSync(join(root, "no-windows.bpf"), windowsFilter());
	const protocol = readFileSync(join(REPO, "packages", "protocol", "src", "index.ts"), "utf8");
	const manifest = {
		version: PACKAGE.version,
		// Own builds all have the version 0.0.0.
		build: new Date().toISOString().replace(/\D/g, "").slice(0, 14),
		protocolVersion: Number(/^export const PROTOCOL_VERSION = (\d+);$/m.exec(protocol)?.[1]),
		base: BASE,
		packages: PACKAGES,
	};
	if (!manifest.protocolVersion) fail("PROTOCOL_VERSION is not where it was");
	writeFileSync(join(root, "manifest.json"), `${JSON.stringify(manifest, null, "\t")}\n`);
	run(root, "chmod", "-R", "u=rwX,go=rX", ".");

	const tar = join(work, "bundle.tar");
	run(root, "tar", "--sort=name", "--owner=0", "--group=0", "--numeric-owner", "-cf", tar, ".");
	console.log(`bundle: ${size(tar)} unpacked`);
	compress(tar, join(out, "mica-server-bundle.tar.xz"));
}

/** The licence files stay in each package. This lists them all, and covers the two programs. */
async function writeLicences(root: string, store: string): Promise<void> {
	const folder = join(root, "licences");
	mkdirSync(folder);
	for (const [name, url] of [
		["bun", `https://raw.githubusercontent.com/oven-sh/bun/bun-v${BUN.version}/LICENSE.md`],
		["rtk", `https://raw.githubusercontent.com/rtk-ai/rtk/v${RTK.version}/LICENSE`],
	] as const) {
		const response = await fetch(url);
		if (!response.ok) fail(`${url}: ${response.status}`);
		await Bun.write(join(folder, name), response);
	}
	const rows = new Set<string>();
	const manifests = new Bun.Glob("*/node_modules/{*,@*/*}/package.json");
	for (const path of manifests.scanSync({ cwd: store, dot: true })) {
		const { name, version, license, licenses } = JSON.parse(
			readFileSync(join(store, path), "utf8"),
		);
		const named = license ?? licenses;
		const text = typeof named === "string" ? named : JSON.stringify(named ?? "see the package");
		if (name && version) rows.add(`${name} ${version}: ${text}`);
	}
	writeFileSync(
		join(folder, "packages.txt"),
		`The packages in node_modules. The text of each licence is in the folder of its package.\n\n${[...rows].sort().join("\n")}\n`,
	);
}

const size = (path: string) => `${(statSync(path).size / 1e6).toFixed(1)} MB`;

function compress(tar: string, to: string): void {
	run(dirname(tar), "sh", "-c", 'xz -T2 -9 -c "$1" >"$2"', "sh", tar, to);
	const sha256 = new Bun.CryptoHasher("sha256").update(readFileSync(to)).digest("hex");
	console.log(`${basename(to)}: ${size(to)}, sha256 ${sha256}`);
}

const [target, flag, ...rest] = process.argv.slice(2);
if (!target || (flag && flag !== "--without-base") || rest.length > 0)
	fail("usage: bun scripts/build-local-server.ts <new directory> [--without-base]");
if (PACKAGE.packageManager !== `bun@${BUN.version}`)
	fail("package.json asks for another version of Bun than this script puts in the bundle");
const out = resolve(target);
if (existsSync(out)) fail(`${out} already exists`);
mkdirSync(out, { recursive: true });
const work = mkdtempSync(join(tmpdir(), "mica-wsl-"));
await buildBundle(work, out);
if (!flag) buildBase(work, out);
rmSync(work, { recursive: true, force: true });
