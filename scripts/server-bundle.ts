/**
 * The server as a folder that runs on any Linux for x64: mica, its packages, Bun and rtk, with their
 * licences. What build-local-server.ts and build-deb.ts have in common.
 */
import {
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export const REPO = dirname(import.meta.dir);
export const PACKAGE = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
/** Own builds all have the version 0.0.0, so this tells them apart. */
export const BUILD = new Date().toISOString().replace(/\D/g, "").slice(0, 14);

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

export function fail(message: string): never {
	console.error(message);
	process.exit(1);
}

export function run(cwd: string, ...command: string[]): string {
	const result = Bun.spawnSync(command, { cwd, stderr: "inherit", maxBuffer: 2 ** 28 });
	if (!result.success) fail(`${command.join(" ")} failed:\n${result.stdout}`);
	return result.stdout.toString().trim();
}

export const size = (path: string) => `${(statSync(path).size / 1e6).toFixed(1)} MB`;

export async function download(url: string, sha256: string, to: string): Promise<void> {
	const response = await fetch(url);
	if (!response.ok) fail(`${url}: ${response.status}`);
	const bytes = await response.arrayBuffer();
	const found = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
	if (found !== sha256) fail(`${url} has the checksum ${found}`);
	await Bun.write(to, bytes);
}

/** The text of a licence that a downloaded program does not bring. */
export async function downloadLicence(url: string, to: string): Promise<void> {
	const response = await fetch(url);
	if (!response.ok) fail(`${url}: ${response.status}`);
	await Bun.write(to, response);
}

/** Before the first download, because a build takes minutes. */
export function checkTree(): void {
	if (PACKAGE.packageManager !== `bun@${BUN.version}`)
		fail("package.json asks for another version of Bun than this script puts in the bundle");
}

/** Fills the new folder `root`. Without manifest.json, which differs. */
export async function buildServer(work: string, root: string): Promise<void> {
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
}

/** The licence files stay in each package. This lists them all, and covers the two programs. */
async function writeLicences(root: string, store: string): Promise<void> {
	const folder = join(root, "licences");
	mkdirSync(folder);
	await downloadLicence(
		`https://raw.githubusercontent.com/oven-sh/bun/bun-v${BUN.version}/LICENSE.md`,
		join(folder, "bun"),
	);
	await downloadLicence(
		`https://raw.githubusercontent.com/rtk-ai/rtk/v${RTK.version}/LICENSE`,
		join(folder, "rtk"),
	);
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
