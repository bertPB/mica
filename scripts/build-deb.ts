#!/usr/bin/env bun
/**
 * Builds the package for Ubuntu and Debian. See docs/linux-package.md.
 *
 *   bun scripts/build-deb.ts <directory>
 *
 * Needs unzip, xz-utils and dpkg, and no root.
 */
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	BUILD,
	buildServer,
	checkTree,
	download,
	downloadLicence,
	fail,
	PACKAGE,
	REPO,
	run,
	size,
} from "./server-bundle.ts";

/** The same in every release, so that a link to the latest one keeps working. */
const FILE = "mica-amd64.deb";
/** Older than 2.80 or so, as in these distributions, `gh` cannot sign in from mica's settings. */
const GH = {
	version: "2.108.0",
	sha256: "09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e",
};
const DEPENDS = [
	"ca-certificates",
	"git",
	"init-system-helpers",
	"libc6 (>= 2.35)",
	"libpam-systemd",
	"libstdc++6 (>= 12)",
	// Lets an account turn on lingering for itself. A server without a desktop may have none.
	"polkitd | policykit-1",
	"procps",
	"systemd",
];
/** What agents expect on a computer for development. Node also runs the code navigation. */
const RECOMMENDS = ["curl", "jq", "nodejs", "openssh-client", "python3", "unzip", "xdg-utils"];

const DEB = join(REPO, "deb");

async function addPage(root: string): Promise<void> {
	const from = join(REPO, "packages", "ui");
	const to = join(root, "packages", "ui");
	run(REPO, process.execPath, "install", "--frozen-lockfile");
	run(from, process.execPath, "run", "build");
	for (const file of ["package.json", "dist", "src/static-assets.ts"])
		cpSync(join(from, file), join(to, file), { recursive: true });
	symlinkSync("../../../ui", join(root, "packages", "cli", "node_modules", "@mica", "ui"));
	cpSync(join(REPO, "LICENSE-OpenChamber"), join(root, "LICENSE-OpenChamber"));
	const licences = join(REPO, "packages", "desktop", "licences.ts");
	run(REPO, process.execPath, licences, join(root, "licences", "page.txt"), "--page-only");
}

async function addGh(work: string, root: string): Promise<void> {
	const name = `gh_${GH.version}_linux_amd64`;
	const from = `https://github.com/cli/cli/releases/download/v${GH.version}/${name}.tar.gz`;
	await download(from, GH.sha256, join(work, "gh.tar.gz"));
	run(work, "tar", "-xzf", "gh.tar.gz", `${name}/bin/gh`);
	cpSync(join(work, name, "bin", "gh"), join(root, "bin", "gh"));
	await downloadLicence(
		`https://raw.githubusercontent.com/cli/cli/v${GH.version}/LICENSE`,
		join(root, "licences", "gh"),
	);
}

function addSystemFiles(tree: string): void {
	const put = (from: string, to: string) => cpSync(from, join(tree, to), { recursive: true });
	const page = join(REPO, "packages", "ui", "public");
	put(join(DEB, "mica"), "usr/bin/mica");
	put(join(DEB, "each-account"), "usr/lib/mica/each-account");
	for (const program of ["usr/bin/mica", "usr/lib/mica/each-account"])
		chmodSync(join(tree, program), 0o755);
	put(join(DEB, "mica.service"), "usr/lib/systemd/user/mica.service");
	put(join(DEB, "mica.desktop"), "usr/share/applications/mica.desktop");
	put(join(page, "favicon.svg"), "usr/share/icons/hicolor/scalable/apps/mica.svg");
	for (const pixels of [192, 512])
		put(
			join(page, `icon-${pixels}.png`),
			`usr/share/icons/hicolor/${pixels}x${pixels}/apps/mica.png`,
		);
	mkdirSync(join(tree, "usr/share/doc/mica"), { recursive: true });
	writeFileSync(
		join(tree, "usr/share/doc/mica/copyright"),
		`${readFileSync(join(REPO, "LICENSE"), "utf8")}
The licences of everything else in this package are in /usr/lib/mica/licences, in the LICENSE files and
NOTICE in /usr/lib/mica, and in the folder of each package below /usr/lib/mica/node_modules.
`,
	);
}

function addControl(tree: string): void {
	const control = join(tree, "DEBIAN");
	mkdirSync(control);
	const kilobytes = run(tree, "du", "-sk", "--apparent-size", "usr").split("\t")[0];
	const version = PACKAGE.version === "0.0.0" ? `0.0.0+${BUILD}` : PACKAGE.version;
	writeFileSync(
		join(control, "control"),
		`Package: mica
Version: ${version}
Architecture: amd64
Maintainer: mica <https://github.com/bertPB/mica/issues>
Homepage: https://github.com/bertPB/mica
Section: devel
Priority: optional
Installed-Size: ${kilobytes}
Depends: ${DEPENDS.join(", ")}
Recommends: ${RECOMMENDS.join(", ")}
Suggests: chromium, libnotify-bin
Description: ${PACKAGE.description}
 The agents run on this computer, as the account that starts mica. You work with
 them from a browser here or on another device.
 .
 Open it from the menu, or run "mica".
`,
	);
	for (const script of ["postinst", "prerm", "postrm"]) {
		cpSync(join(DEB, script), join(control, script));
		chmodSync(join(control, script), 0o755);
	}
}

const [target, ...rest] = process.argv.slice(2);
if (!target || rest.length > 0) fail("usage: bun scripts/build-deb.ts <directory>");
checkTree();
const out = resolve(target);
if (existsSync(join(out, FILE))) fail(`${join(out, FILE)} already exists`);
mkdirSync(out, { recursive: true });

const work = mkdtempSync(join(tmpdir(), "mica-deb-"));
const tree = join(work, "tree");
const root = join(tree, "usr", "lib", "mica");
await buildServer(work, root);
await addPage(root);
await addGh(work, root);
const tauri = join(REPO, "packages", "desktop", "src-tauri", "tauri.conf.json");
const releases = JSON.parse(readFileSync(tauri, "utf8")).plugins.releases.url;
const manifest = { version: PACKAGE.version, build: BUILD, deb: { releases, file: FILE } };
writeFileSync(join(root, "manifest.json"), `${JSON.stringify(manifest, null, "\t")}\n`);
addSystemFiles(tree);
// The modes of a checkout depend on the umask of whoever made it.
run(tree, "chmod", "-R", "u=rwX,go=rX", ".");
addControl(tree);
run(work, "dpkg-deb", "--root-owner-group", "-Zxz", "-z9", "--build", tree, join(out, FILE));
console.log(`${FILE}: ${size(join(out, FILE))}`);
rmSync(work, { recursive: true, force: true });
