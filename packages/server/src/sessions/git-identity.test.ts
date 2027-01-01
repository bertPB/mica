import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitCommit, gitStage } from "./git-changes.ts";
import { runGit } from "./git-exec.ts";
import { getGitIdentity, setGitIdentity } from "./git-identity.ts";

let home: string;
let before: Record<string, string | undefined>;

beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "mica-git-identity-"));
	const replaced: Record<string, string | undefined> = {
		HOME: home,
		XDG_CONFIG_HOME: undefined,
		GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: undefined,
		GIT_AUTHOR_EMAIL: undefined,
		GIT_COMMITTER_NAME: undefined,
		GIT_COMMITTER_EMAIL: undefined,
		EMAIL: undefined,
	};
	before = Object.fromEntries(Object.keys(replaced).map((key) => [key, process.env[key]]));
	apply(replaced);
});

afterEach(async () => {
	apply(before);
	await rm(home, { recursive: true, force: true });
});

function apply(variables: Record<string, string | undefined>): void {
	for (const [key, value] of Object.entries(variables)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

const email = "ada@example.com";

test("a new server has no identity, and keeps the one it is given", async () => {
	expect(await getGitIdentity()).toEqual({ fixed: false });
	const ada = { name: "Ada", email, fixed: false };
	expect(await setGitIdentity({ name: " Ada ", email: `${email} ` })).toEqual(ada);
	expect(await getGitIdentity()).toEqual(ada);
	expect(await readFile(join(home, ".gitconfig"), "utf8")).toContain(`email = ${email}`);
});

test("names reach the configuration as they are", async () => {
	for (const name of [`Zoë "Zo" O'Brien`, "-rf", "--list", "$(touch x) `id` \\ # ;", "名前"]) {
		expect(await setGitIdentity({ name, email })).toEqual({ name, email, fixed: false });
	}
});

test("replaces every value of a configuration that has several", async () => {
	await writeFile(join(home, ".gitconfig"), "[user]\n\tname = One\n\tname = Two\n");
	expect(await getGitIdentity()).toEqual({ name: "Two", fixed: false });
	expect(await setGitIdentity({ name: "Ada", email })).toMatchObject({ name: "Ada" });
});

test("two changes at once both succeed", async () => {
	await Promise.all(["One", "Two"].map((name) => setGitIdentity({ name, email })));
	expect(await getGitIdentity()).toMatchObject({ name: "Two" });
});

test("refuses empty values, line breaks and very long ones, and writes nothing", async () => {
	for (const bad of ["", "  ", "a\nb", "a\rb", "a\0b", "a".repeat(255)]) {
		await expect(setGitIdentity({ name: bad, email })).rejects.toMatchObject({
			code: "invalid_request",
		});
		await expect(setGitIdentity({ name: "Ada", email: bad })).rejects.toMatchObject({
			code: "invalid_request",
		});
	}
	expect(await getGitIdentity()).toEqual({ fixed: false });
});

test("the environment wins over the configuration and cannot be changed", async () => {
	await setGitIdentity({ name: "Ada", email });
	process.env.GIT_AUTHOR_NAME = "From the environment";
	const fixed = { name: "From the environment", email, fixed: true };
	expect(await getGitIdentity()).toEqual(fixed);
	await expect(setGitIdentity({ name: "Eve", email })).rejects.toMatchObject({
		code: "invalid_state",
	});
	process.env.GIT_AUTHOR_NAME = "";
	expect(await getGitIdentity()).toEqual({ email, fixed: true });
	delete process.env.GIT_AUTHOR_NAME;
	process.env.GIT_COMMITTER_EMAIL = "server@example.com";
	expect(await getGitIdentity()).toEqual({
		name: "Ada",
		email: "server@example.com",
		fixed: true,
	});
});

test("a commit without an identity says where to set one, and works after that", async () => {
	// Git guesses an address where the machine has a full host name; here it must not.
	await writeFile(join(home, ".gitconfig"), "[user]\n\tuseConfigOnly = true\n");
	const repository = join(home, "repository");
	await runGit(home, ["init", "-q", repository]);
	await writeFile(join(repository, "file.txt"), "text\n");
	await gitStage(repository, ["file.txt"]);
	await expect(gitCommit(repository, "first")).rejects.toThrow(
		"Settings > General > Git commits on the server",
	);

	process.env.GIT_AUTHOR_NAME = "Ada";
	await expect(gitCommit(repository, "first")).rejects.toThrow("in the server's environment");
	delete process.env.GIT_AUTHOR_NAME;

	await setGitIdentity({ name: "-Zoë", email });
	await gitCommit(repository, "first");
	expect(await runGit(repository, ["log", "-1", "--format=%an <%ae> %cn"])).toBe(
		`-Zoë <${email}> -Zoë\n`,
	);

	await writeFile(
		join(repository, ".git", "hooks", "pre-commit"),
		"#!/bin/sh\necho no >&2; exit 1\n",
		{
			mode: 0o755,
		},
	);
	await writeFile(join(repository, "file.txt"), "changed\n");
	await gitStage(repository, ["file.txt"]);
	await expect(gitCommit(repository, "second")).rejects.toThrow("no");
});
