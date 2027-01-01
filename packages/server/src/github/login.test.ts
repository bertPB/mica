import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { GITHUB_SIGN_IN_NEEDED, type GitHubLogin } from "@mica/protocol";
import { GitCommandError, gitMessage } from "../sessions/git-exec.ts";
import { setGitIdentity } from "../sessions/git-identity.ts";
import { GitHubClient } from "./client.ts";
import { GitHubLogins } from "./login.ts";

/*
 * Says what gh 2.108 says. `login` waits for a file named `approve` or `fail`; the login is the
 * file `account`. Every call is written down with its arguments.
 */
const FAKE_GH = `#!/bin/sh
cd "$FAKE_GH_DIR" || exit 9
echo "$*" >>calls
case "$1 $2" in
"auth status")
	if [ -f old ]; then echo 'unknown flag: --json' >&2; exit 1; fi
	if mv hold held 2>/dev/null; then while [ -f held ]; do sleep 0.02; done; fi
	if [ -n "\${GH_TOKEN:-}" ]; then
		echo '{"hosts":{"github.com":[{"state":"success","active":true,"host":"github.com","login":"robot","tokenSource":"GH_TOKEN"}]}}'
	elif [ -f account ]; then
		printf '{"hosts":{"github.com":[{"state":"%s","error":"%s","login":"%s","tokenSource":"/h/hosts.yml"}]}}' \\
			"$([ -f status-error ] && echo error || echo success)" "$(cat status-error 2>/dev/null)" "$(cat account)"
	else
		echo "You are not logged into any GitHub hosts." >&2
		echo '{"hosts":{}}'
	fi ;;
"auth login")
	if [ -f offline ]; then
		echo 'failed to authenticate via web browser: Post "https://github.com/login/device/code": dial tcp: lookup github.com: no such host' >&2
		exit 1
	fi
	echo >&2
	echo '! First copy your one-time code: AB12-CD34' >&2
	echo 'Open this URL to continue in your web browser: https://github.com/login/device' >&2
	while [ ! -f approve ]; do
		if [ -f fail ]; then cat fail >&2; exit 1; fi
		sleep 0.02
	done
	rm approve
	echo ada >account
	echo 'Logged in as ada, gho_secret' >&2 ;;
"auth logout")
	if [ -f offline ]; then echo 'failed to revoke gho_secret' >&2; exit 1; fi
	rm account ;;
"auth setup-git") [ ! -f no-setup ] || exit 1 ;;
"api "*)
	[ -f account ] || { echo 'To get started with GitHub CLI, please run:  gh auth login' >&2; exit 4; }
	cat user ;;
esac
`;

let dir: string;
let before: Record<string, string | undefined>;
let published: GitHubLogin[];
let logins: GitHubLogins;

const put = (name: string, text = "") => writeFile(join(dir, name), text);
const calls = async () => (await readFile(join(dir, "calls"), "utf8")).trim().split("\n");
const gitConfig = () => readFile(join(dir, ".gitconfig"), "utf8").catch(() => "");

async function until(done: () => boolean): Promise<void> {
	while (!done()) await Bun.sleep(5);
}

function apply(variables: Record<string, string | undefined>): void {
	for (const [key, value] of Object.entries(variables)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "mica-github-login-"));
	await put("gh", FAKE_GH);
	await chmod(join(dir, "gh"), 0o755);
	await put("user", '{"id":7,"login":"ada","name":"Ada Lovelace","email":null}');
	const replaced: Record<string, string | undefined> = {
		PATH: `${dir}${delimiter}${process.env.PATH}`,
		FAKE_GH_DIR: dir,
		HOME: dir,
		XDG_CONFIG_HOME: undefined,
		GIT_CONFIG_GLOBAL: join(dir, ".gitconfig"),
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: undefined,
		GIT_AUTHOR_EMAIL: undefined,
		GIT_COMMITTER_NAME: undefined,
		GIT_COMMITTER_EMAIL: undefined,
		GH_TOKEN: undefined,
		GITHUB_TOKEN: undefined,
		MICA_GH_LOGIN_MOUNTED: undefined,
	};
	before = Object.fromEntries(Object.keys(replaced).map((key) => [key, process.env[key]]));
	apply(replaced);
	published = [];
	logins = new GitHubLogins((login) => published.push(login));
});

afterEach(async () => {
	await logins.stop();
	apply(before);
	await rm(dir, { recursive: true, force: true });
});

const nobody = { signedIn: false, fixed: false };
const ada = { signedIn: true, account: "ada", fixed: false };
const waiting = {
	...nobody,
	signIn: { code: "AB12-CD34", url: "https://github.com/login/device" },
};

test("signs in with one code for every page, sets up git and fills the commit name", async () => {
	expect(await logins.status()).toEqual(nobody);
	expect(await Promise.all([logins.start(), logins.start()])).toEqual([waiting, waiting]);
	expect(await logins.start()).toEqual(waiting);
	expect(await logins.status()).toEqual(waiting);
	expect((await calls()).filter((call) => call.startsWith("auth login"))).toEqual([
		"auth login --hostname github.com --git-protocol https --web --scopes workflow --no-expiring --clipboard=false",
	]);

	await put("approve");
	await until(() => published.at(-1)?.signedIn === true);
	expect(published.at(-1)).toEqual(ada);
	expect(await calls()).toContain("auth setup-git --hostname github.com");
	expect(await gitConfig()).toContain("name = Ada Lovelace");
	expect(await gitConfig()).toMatch(/email = 7\+ada@users\.noreply\.github\.com$/mu);
	expect(JSON.stringify(published)).not.toContain("gho_");
	expect(await logins.start()).toEqual(ada);

	expect(await logins.signOut()).toEqual(nobody);
	expect(published.at(-1)).toEqual(nobody);
	expect(await calls()).toContain("auth logout --hostname github.com --user ada");
});

test("leaves a commit name that is there alone", async () => {
	await setGitIdentity({ name: "Grace", email: "grace@example.com" });
	await logins.start();
	await put("approve");
	await until(() => published.at(-1)?.signedIn === true);
	expect(await gitConfig()).not.toContain("Ada");
});

test("says so when git could not be set up", async () => {
	await put("no-setup");
	await logins.start();
	await put("approve");
	await until(() => published.at(-1)?.signedIn === true);
	expect(published.at(-1)?.error).toContain("git on the server could not be set up");
});

test("a cancelled sign-in leaves nothing, and another can follow", async () => {
	await logins.start();
	expect(await logins.cancel()).toEqual(nobody);
	expect(published.at(-1)).toEqual(nobody);
	expect(await logins.cancel()).toEqual(nobody);
	expect(await logins.start()).toEqual(waiting);
});

test("the sign-in ends with the server, which tells nobody any more", async () => {
	await logins.start();
	published.length = 0;
	const before = await calls();
	await logins.stop();
	expect(published).toEqual([]);
	expect(await calls()).toEqual(before);
	await expect(logins.start()).rejects.toThrow("stopping");
});

test.each([
	["failed to authenticate via web browser: context deadline exceeded", "ran out"],
	["failed to authenticate via web browser: The code has expired. (expired_token)", "ran out"],
	["failed to authenticate via web browser: (access_denied) gho_secret", "refused"],
	["dial tcp: connection reset", "can reach github.com"],
])("a sign-in that ends with %p is explained until the next one", async (output, reason) => {
	await logins.start();
	await put("fail", output);
	await until(() => published.at(-1)?.error !== undefined);
	expect(published.at(-1)).toEqual({ ...nobody, error: expect.stringContaining(reason) });
	expect(published.at(-1)?.error).not.toContain("gho_");
	expect(await logins.status()).toMatchObject({ error: expect.stringContaining(reason) });
	await rm(join(dir, "fail"));
	expect(await logins.start()).toEqual(waiting);
});

test("without a connection neither a sign-in nor a sign-out happens", async () => {
	await put("offline");
	await expect(logins.start()).rejects.toThrow("can reach github.com");
	expect(await logins.status()).toEqual(nobody);
	await put("account", "ada");
	await put("status-error", "dial tcp: no such host");
	await expect(logins.signOut()).rejects.toThrow("still signed in");
	expect(await logins.status()).toEqual(ada);
});

test("a login that GitHub refuses can be replaced", async () => {
	await put("account", "ada");
	await put("status-error", "HTTP 401: Bad credentials");
	expect(await logins.status()).toEqual({ ...ada, rejected: true });
	expect(await logins.start()).toEqual(waiting);
});

test("a login from outside is shown and cannot be changed", async () => {
	await put("account", "ada");
	process.env.MICA_GH_LOGIN_MOUNTED = "1";
	expect(await logins.status()).toEqual({ ...ada, fixed: true });
	await expect(logins.signOut()).rejects.toThrow("when the server starts");
	await rm(join(dir, "account"));
	await expect(logins.start()).rejects.toThrow("when the server starts");

	delete process.env.MICA_GH_LOGIN_MOUNTED;
	process.env.GH_TOKEN = "ghp_secret";
	expect(await logins.status()).toEqual({ signedIn: true, account: "robot", fixed: true });
	await expect(logins.signOut()).rejects.toThrow("when the server starts");
	await expect(logins.start()).rejects.toThrow("when the server starts");
	expect((await calls()).every((call) => call.startsWith("auth status"))).toBe(true);
});

test("an answer that took long is not older than what happened meanwhile", async () => {
	await put("hold");
	const early = logins.status();
	await until(() => existsSync(join(dir, "held")));
	await logins.start();
	await rm(join(dir, "held"));
	expect(await early).toEqual(waiting);
});

test("a gh that cannot tell the login says so", async () => {
	await put("old");
	const error = expect.stringContaining("too old");
	expect(await logins.status()).toEqual({ ...nobody, error });
	await expect(logins.start()).rejects.toThrow("too old");
	await expect(logins.signOut()).rejects.toThrow("too old");
});

test("without gh there is nobody signed in, and a sign-in says what is missing", async () => {
	process.env.PATH = join(dir, "empty");
	expect(await logins.status()).toEqual(nobody);
	await expect(logins.start()).rejects.toThrow("not installed");
});

test("what needs GitHub names the place to sign in", async () => {
	await expect(
		new GitHubClient().inspect({ owner: "acme", repo: "app", kind: "pull", number: 1 }),
	).rejects.toThrow(GITHUB_SIGN_IN_NEEDED);
	const stderr = "fatal: could not read Username for 'https://github.com': No such device";
	expect(gitMessage(new GitCommandError("", stderr, "", 128), "")).toBe(GITHUB_SIGN_IN_NEEDED);
});
