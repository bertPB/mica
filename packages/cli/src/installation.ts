import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { InstalledRelease } from "@mica/server";

/** Repo root, from `packages/cli/src/installation.ts`. */
export const ROOT = resolve(dirname(new URL(import.meta.url).pathname), "..", "..", "..");
export const UI_ROOT = join(ROOT, "packages", "ui", "dist");

/** `0.0.0` in everything but a release, whose build writes the number of the tag there. */
export const VERSION: string = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;

/**
 * The release this program came from, as a `.deb`. Nothing for any other way to run mica, and
 * nothing for a package somebody built himself.
 */
export function installedRelease(root = ROOT): InstalledRelease | undefined {
	const path = join(root, "manifest.json");
	if (!existsSync(path)) return undefined;
	const { version, deb } = JSON.parse(readFileSync(path, "utf8"));
	return deb && version !== "0.0.0" ? { version, ...deb } : undefined;
}
