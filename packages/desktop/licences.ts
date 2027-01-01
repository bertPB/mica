#!/usr/bin/env bun
/**
 * Writes the licences of what the Windows installer contains: the npm packages of the page, and
 * the Rust crates of the app and of mica-runner.
 *
 *   bun licences.ts <file>
 *   bun licences.ts <file> --page-only   without the crates, for the package for Linux
 */
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const DESKTOP = import.meta.dir;
const REPO = resolve(DESKTOP, "../..");
/** What no package brings a text for, as sections in the form of the result. */
const EXTRA = "licences-extra.txt";
const SECTION = "\n\n=====\n\n";
const LICENCE_FILE = /^(un)?licen[cs]e|^copying|^copyright|^notice/i;

const libraries = new Map<string, { name: string; version: string }>();
const read = (path: string) => readFileSync(path, "utf8").replace(/\r\n/g, "\n").trim();

function run(...command: string[]): string {
	const result = Bun.spawnSync(command, { stderr: "inherit", maxBuffer: 2 ** 28 });
	if (!result.success) throw new Error(`${command.join(" ")} failed`);
	return result.stdout.toString().trim();
}

function addPackages(folder: string): void {
	const { dependencies = {} } = JSON.parse(read(join(folder, "package.json")));
	for (const name of Object.keys(dependencies)) {
		let from = folder;
		while (!existsSync(join(from, "node_modules", name))) {
			if (from === dirname(from)) throw new Error(`${name} of ${folder} is not installed`);
			from = dirname(from);
		}
		const found = realpathSync(join(from, "node_modules", name));
		if (libraries.has(found)) continue;
		const { version } = JSON.parse(read(join(found, "package.json")));
		if (!name.startsWith("@mica/")) libraries.set(found, { name, version });
		addPackages(found);
	}
}

type Metadata = {
	packages: {
		id: string;
		name: string;
		version: string;
		source: string | null;
		manifest_path: string;
	}[];
	resolve: {
		root: string;
		nodes: { id: string; deps: { pkg: string; dep_kinds: { kind: string | null }[] }[] }[];
	};
};

function addCrates(manifest: string, platform: string): void {
	const options = ["--format-version=1", `--filter-platform=${platform}`];
	const metadata: Metadata = JSON.parse(
		run("cargo", "metadata", "--locked", ...options, `--manifest-path=${manifest}`),
	);
	const packages = new Map(metadata.packages.map((item) => [item.id, item]));
	const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));
	const inside = new Set([metadata.resolve.root]);
	// A loop over a set also comes to what is added meanwhile.
	for (const id of inside) {
		for (const { pkg, dep_kinds } of nodes.get(id)?.deps ?? [])
			if (dep_kinds.some(({ kind }) => kind === null)) inside.add(pkg);
		const crate = packages.get(id);
		if (crate?.source) libraries.set(dirname(crate.manifest_path), crate);
	}
}

const [target, pageOnly] = process.argv.slice(2);
if (!target) throw new Error("usage: bun licences.ts <file>");
addPackages(join(REPO, "packages", "ui"));
if (!pageOnly) {
	const platform = run("rustc", "--print", "host-tuple");
	for (const program of ["src-tauri", "runner"])
		addCrates(join(DESKTOP, program, "Cargo.toml"), platform);
}

const extra = read(join(DESKTOP, EXTRA));
const covered = new Set(
	extra.split(SECTION).flatMap((section) => section.split("\n\n")[0]?.split("\n")),
);
const texts = new Map<string, Set<string>>();
const missing: string[] = [];
for (const [folder, { name, version }] of libraries) {
	const files = readdirSync(folder, { withFileTypes: true }).filter(
		(file) => file.isFile() && LICENCE_FILE.test(file.name),
	);
	if (files.length === 0 && !covered.has(name)) missing.push(`${name} ${version}`);
	for (const file of files) {
		const text = read(join(folder, file.name));
		texts.set(text, (texts.get(text) ?? new Set()).add(`${name} ${version}`));
	}
}
if (missing.length > 0)
	throw new Error(`no licence text. Add the one of its repository to ${EXTRA}: ${missing}`);

const own = ["LICENSE", "NOTICE", "LICENSE-OpenChamber"].map((file) => read(join(REPO, file)));
const others = [...texts].map(([text, names]) => `${[...names].sort().join("\n")}\n\n${text}`);
const intro = pageOnly
	? "mica, and the libraries in its page. Their source is at https://www.npmjs.com/package/<name>."
	: `mica, and the libraries in the desktop app and mica-runner. Their source is at
https://www.npmjs.com/package/<name> and https://crates.io/crates/<name>.`;
writeFileSync(target, `${[intro, ...own, extra, ...others.sort()].join(SECTION)}\n`);
console.log(`licences of ${libraries.size} libraries in ${target}`);
