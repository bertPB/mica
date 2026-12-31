/**
 * Store one browser upload in a session's project directory.
 *
 * The caller supplies the directory from the session record. The file name is checked
 * here as well, so this helper cannot create a path from an unchecked browser value.
 */
import { randomUUID } from "node:crypto";
import { chmod, link, lstat, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type FileEntry, MAX_UPLOAD_BYTES, MicaError } from "@mica/protocol";

const MAX_UPLOAD_NAME_BYTES = 255;
const TEMP_FILE_PREFIX = ".mica-upload-";

type WriteUploadInput = {
	projectDir: string;
	name: string;
	data: Uint8Array;
	overwrite: boolean;
};

function codeOf(error: unknown): string | undefined {
	return typeof error === "object" && error !== null && "code" in error
		? typeof error.code === "string"
			? error.code
			: undefined
		: undefined;
}

function validateName(name: string): string {
	if (
		name.length === 0 ||
		name === "." ||
		name === ".." ||
		name.includes("/") ||
		name.includes("\\") ||
		name.includes("\0") ||
		Buffer.byteLength(name, "utf8") > MAX_UPLOAD_NAME_BYTES
	) {
		throw new MicaError("invalid_request", `invalid upload file name: ${name}`);
	}
	return name;
}

async function canonicalProjectDir(projectDir: string): Promise<string> {
	try {
		const directory = await realpath(projectDir);
		const info = await stat(directory);
		if (!info.isDirectory()) {
			throw new MicaError("invalid_request", `project path is not a directory: ${projectDir}`);
		}
		return directory;
	} catch (error) {
		if (error instanceof MicaError) throw error;
		throw new MicaError("invalid_request", `project directory is not available: ${projectDir}`, {
			cause: error,
		});
	}
}

async function targetInfo(path: string) {
	try {
		return await lstat(path);
	} catch (error) {
		if (codeOf(error) === "ENOENT") return undefined;
		throw new MicaError("internal", `could not inspect upload target: ${path}`, {
			cause: error,
		});
	}
}

/** Store one file and return the entry that the file tree can render. */
export async function writeUploadedFile(input: WriteUploadInput): Promise<FileEntry> {
	const name = validateName(input.name);
	if (input.data.byteLength > MAX_UPLOAD_BYTES) {
		throw new MicaError(
			"invalid_request",
			`file is larger than ${MAX_UPLOAD_BYTES / (1024 * 1024)} MiB: ${name}`,
		);
	}

	const directory = await canonicalProjectDir(input.projectDir);
	const destination = join(directory, name);
	const existing = await targetInfo(destination);

	if (existing) {
		if (existing.isSymbolicLink() || !existing.isFile()) {
			throw new MicaError("invalid_request", `upload target is not a regular file: ${name}`);
		}
		if (!input.overwrite) {
			throw new MicaError("confirmation_required", `file already exists: ${name}`, {
				retryable: true,
			});
		}
	}

	const temporary = join(directory, `${TEMP_FILE_PREFIX}${randomUUID()}`);
	let temporaryExists = true;
	try {
		await writeFile(temporary, input.data, { flag: "wx", mode: 0o666 });

		if (existing) {
			await chmod(temporary, existing.mode & 0o7777);
			await rename(temporary, destination);
			temporaryExists = false;
		} else {
			try {
				await link(temporary, destination);
			} catch (error) {
				if (codeOf(error) !== "EEXIST" || !input.overwrite) throw error;
				const racedTarget = await targetInfo(destination);
				if (!racedTarget || racedTarget.isSymbolicLink() || !racedTarget.isFile()) {
					throw new MicaError("invalid_request", `upload target is not a regular file: ${name}`);
				}
				await chmod(temporary, racedTarget.mode & 0o7777);
				await rename(temporary, destination);
				temporaryExists = false;
			}
			if (temporaryExists) {
				await unlink(temporary);
				temporaryExists = false;
			}
		}
	} catch (error) {
		if (temporaryExists) await unlink(temporary).catch(() => undefined);
		if (codeOf(error) === "EEXIST" && !input.overwrite) {
			throw new MicaError("confirmation_required", `file already exists: ${name}`, {
				retryable: true,
			});
		}
		if (error instanceof MicaError) throw error;
		throw new MicaError("internal", `could not write uploaded file: ${name}`, {
			cause: error,
		});
	}

	try {
		const info = await stat(destination);
		return {
			name,
			path: destination,
			kind: "file",
			size: info.size,
			modifiedAt: info.mtimeMs,
		};
	} catch (error) {
		throw new MicaError("internal", `could not stat uploaded file: ${name}`, { cause: error });
	}
}
