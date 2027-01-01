import { homedir } from "node:os";
import { type GitIdentity, MicaError } from "@mica/protocol";
import { GitCommandError, runGit, withGitErrors, withIndexLock } from "./git-exec.ts";

const MAX_LENGTH = 254;

const IDENTITY_VARIABLES = [
	"GIT_AUTHOR_NAME",
	"GIT_AUTHOR_EMAIL",
	"GIT_COMMITTER_NAME",
	"GIT_COMMITTER_EMAIL",
];

/** An empty variable counts too, because git takes it over the configuration. */
export const identityIsFixed = (): boolean =>
	IDENTITY_VARIABLES.some((name) => process.env[name] !== undefined);

async function readGlobal(key: string): Promise<string | undefined> {
	try {
		const output = await runGit(homedir(), ["config", "--global", "--includes", "--get", key]);
		return output.replace(/\n$/u, "");
	} catch (error) {
		if (error instanceof GitCommandError && error.exitCode === 1) return undefined;
		throw error;
	}
}

/** The name and email address of commits made on this server, outside a repository's own. */
export function getGitIdentity(): Promise<GitIdentity> {
	return withGitErrors("could not read the git configuration", async () => {
		const { env } = process;
		const name = env.GIT_AUTHOR_NAME ?? env.GIT_COMMITTER_NAME ?? (await readGlobal("user.name"));
		const email =
			env.GIT_AUTHOR_EMAIL ?? env.GIT_COMMITTER_EMAIL ?? (await readGlobal("user.email"));
		return { ...(name ? { name } : {}), ...(email ? { email } : {}), fixed: identityIsFixed() };
	});
}

function checked(label: string, input: string): string {
	const value = input.trim();
	if (!value) throw new MicaError("invalid_request", `The ${label} is empty`);
	if (/[\r\n\0]/u.test(value))
		throw new MicaError("invalid_request", `The ${label} must be on one line`);
	if (value.length > MAX_LENGTH)
		throw new MicaError("invalid_request", `The ${label} is longer than ${MAX_LENGTH} characters`);
	return value;
}

/** Git refuses a second writer of the same file instead of waiting for the first. */
export const withGlobalConfig = <T>(run: () => Promise<T>): Promise<T> =>
	withIndexLock("git config --global", run);

export function setGitIdentity(
	input: { name: string; email: string },
	{ onlyIfUnset = false } = {},
): Promise<GitIdentity> {
	return withGitErrors("could not write the git configuration", async () => {
		const name = checked("name", input.name);
		const email = checked("email address", input.email);
		if (identityIsFixed())
			throw new MicaError(
				"invalid_state",
				"The server's environment sets the name and email address of commits",
			);
		return withGlobalConfig(async () => {
			if (onlyIfUnset) {
				const current = await getGitIdentity();
				if (current.name || current.email) return current;
			}
			for (const [key, value] of [
				["user.name", name],
				["user.email", email],
			] as const)
				await runGit(homedir(), ["config", "--global", "--replace-all", key, value]);
			return getGitIdentity();
		});
	});
}
