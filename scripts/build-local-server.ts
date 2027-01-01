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
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { BUILD, buildServer, checkTree, fail, PACKAGE, REPO, run, size } from "./server-bundle.ts";

const WSL = join(REPO, "wsl");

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
	await buildServer(work, root);

	for (const file of ["ctl", "chromium"]) {
		cpSync(join(WSL, file), join(root, file));
		chmodSync(join(root, file), 0o755);
	}
	writeFileSync(join(root, "no-windows.bpf"), windowsFilter());
	const protocol = readFileSync(join(REPO, "packages", "protocol", "src", "index.ts"), "utf8");
	const manifest = {
		version: PACKAGE.version,
		build: BUILD,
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

function compress(tar: string, to: string): void {
	run(dirname(tar), "sh", "-c", 'xz -T2 -9 -c "$1" >"$2"', "sh", tar, to);
	const sha256 = new Bun.CryptoHasher("sha256").update(readFileSync(to)).digest("hex");
	console.log(`${basename(to)}: ${size(to)}, sha256 ${sha256}`);
}

const [target, flag, ...rest] = process.argv.slice(2);
if (!target || (flag && flag !== "--without-base") || rest.length > 0)
	fail("usage: bun scripts/build-local-server.ts <new directory> [--without-base]");
checkTree();
const out = resolve(target);
if (existsSync(out)) fail(`${out} already exists`);
mkdirSync(out, { recursive: true });
const work = mkdtempSync(join(tmpdir(), "mica-wsl-"));
await buildBundle(work, out);
if (!flag) buildBase(work, out);
rmSync(work, { recursive: true, force: true });
