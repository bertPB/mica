import { GITHUB_DEVICE_URL, type GitHubLogin, MicaError } from "@mica/protocol";
import { z } from "zod";
import { setGitIdentity, withGlobalConfig } from "../sessions/git-identity.ts";
import { ghEnvironment } from "./client.ts";

const CODE_TIMEOUT_MS = 30_000;
const ACCOUNT_TIMEOUT_MS = 5_000;
const MAX_OUTPUT = 64 * 1024;

const StatusSchema = z.object({
	hosts: z.record(
		z.string(),
		z.array(
			z.object({
				state: z.string(),
				error: z.string().optional(),
				login: z.string(),
				tokenSource: z.string(),
			}),
		),
	),
});

const UserSchema = z.object({
	id: z.number(),
	login: z.string(),
	name: z.string().nullish(),
	email: z.string().nullish(),
});

const ghIsMissing = () => Bun.which("gh", { PATH: process.env.PATH }) === null;

function spawnGh(args: string[], timeout?: number) {
	return Bun.spawn(["gh", ...args], {
		timeout,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: ghEnvironment(),
	});
}

/**
 * Without a `timeout`, because `gh` may be renewing an expiring login, which is lost when it is killed.
 * What it prints on failure stays here, because it is not written for the page.
 */
async function gh(args: string[], failure: string, timeout?: number): Promise<string> {
	const child = spawnGh(args, timeout);
	const [output, , exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (exitCode !== 0) throw new MicaError("invalid_state", failure);
	return output;
}

const UNREADABLE = "Could not read the GitHub login. The gh command on the server may be too old.";

async function readLogin(): Promise<GitHubLogin> {
	// Set by docker-entrypoint.sh, which puts the mounted login back at every start.
	const mounted = process.env.MICA_GH_LOGIN_MOUNTED === "1";
	if (ghIsMissing()) return { signedIn: false, fixed: mounted };
	let status: z.infer<typeof StatusSchema>;
	try {
		const output = await gh(
			["auth", "status", "--active", "--hostname", "github.com", "--json", "hosts"],
			"no status",
		);
		status = StatusSchema.parse(JSON.parse(output));
	} catch {
		return { signedIn: false, fixed: mounted, error: UNREADABLE };
	}
	const entry = status.hosts["github.com"]?.[0];
	if (!entry) return { signedIn: false, fixed: mounted };
	return {
		signedIn: true,
		...(entry.login ? { account: entry.login } : {}),
		// Without a connection the state is an error too, and then the login may well be good.
		...(entry.state === "refresh_expired" || entry.error?.includes("401")
			? { rejected: true }
			: {}),
		fixed: mounted || entry.tokenSource === "GH_TOKEN" || entry.tokenSource === "GITHUB_TOKEN",
	};
}

function failureOf(output: string): string {
	if (/expired_token|deadline exceeded/u.test(output))
		return "The code ran out before it was entered on GitHub.";
	if (/access_denied/u.test(output)) return "The sign-in was refused on GitHub.";
	if (/unknown flag/u.test(output)) return "The gh command on the server is too old to sign in.";
	return "The sign-in did not finish. Check that the server can reach github.com.";
}

/** Git uses the login only through `gh`, which `gh auth login` sets up in a terminal alone. */
async function setUpGit(): Promise<void> {
	await withGlobalConfig(() =>
		gh(
			["auth", "setup-git", "--hostname", "github.com"],
			"Signed in, but git on the server could not be set up to use it.",
		),
	);
}

async function fillGitIdentity(): Promise<void> {
	const user = UserSchema.parse(
		JSON.parse(
			await gh(["api", "--hostname", "github.com", "user"], "no account", ACCOUNT_TIMEOUT_MS),
		),
	);
	await setGitIdentity(
		{
			name: user.name || user.login,
			email: user.email || `${user.id}+${user.login}@users.noreply.github.com`,
		},
		{ onlyIfUnset: true },
	);
}

type SignIn = {
	child: ReturnType<typeof spawnGh>;
	code?: string;
	cancelled: boolean;
	ended: Promise<void>;
};

/** The login of the server's user at github.com, which git, `gh` and the agents share. */
export class GitHubLogins {
	#starting: Promise<GitHubLogin> | undefined;
	#signIn: SignIn | undefined;
	#error: string | undefined;
	#changes = 0;
	#stopped = false;

	constructor(private readonly publish: (login: GitHubLogin) => void) {}

	async status(): Promise<GitHubLogin> {
		if (this.#signIn?.code)
			return {
				signedIn: false,
				fixed: false,
				signIn: { code: this.#signIn.code, url: GITHUB_DEVICE_URL },
			};
		const before = this.#changes;
		const login = await readLogin();
		// Reading takes a moment, and a page must not get an older answer after a newer event.
		if (before !== this.#changes) return this.status();
		return { ...login, ...(this.#error ? { error: this.#error } : {}) };
	}

	/** A second page that asks gets the sign-in that is under way. */
	start(): Promise<GitHubLogin> {
		this.#starting ??= this.#start().finally(() => {
			this.#starting = undefined;
		});
		return this.#starting;
	}

	async #start(): Promise<GitHubLogin> {
		if (this.#signIn) return this.status();
		const login = await readLogin();
		if (login.fixed)
			throw new MicaError("invalid_state", "The GitHub login is set when the server starts.");
		if (login.error) throw new MicaError("invalid_state", login.error);
		// Somebody signed in from a terminal since the page asked.
		if (login.signedIn && !login.rejected) {
			this.#error = undefined;
			return this.status();
		}
		if (ghIsMissing())
			throw new MicaError("invalid_state", "The gh command is not installed on the server.");
		if (this.#stopped) throw new MicaError("invalid_state", "The server is stopping.");
		this.#error = undefined;

		const child = spawnGh([
			"auth",
			"login",
			"--hostname",
			"github.com",
			"--git-protocol",
			"https",
			"--web",
			// Without it a push that changes a workflow file is refused.
			"--scopes",
			"workflow",
			// An expiring login is lost when a `gh` that renews it is killed, as agents' commands are.
			"--no-expiring",
			"--clipboard=false",
		]);
		const shown = Promise.withResolvers<void>();
		const signIn: SignIn = { child, cancelled: false, ended: Promise.resolve() };
		signIn.ended = this.#finish(signIn, shown.resolve);
		this.#signIn = signIn;
		const timer = setTimeout(() => child.kill(), CODE_TIMEOUT_MS);
		await Promise.race([shown.promise, signIn.ended]);
		clearTimeout(timer);
		if (!signIn.code && this.#error) {
			const error = this.#error;
			this.#error = undefined;
			throw new MicaError("invalid_state", error);
		}
		const started = await this.status();
		this.publish(started);
		return started;
	}

	async #finish(signIn: SignIn, shown: () => void): Promise<void> {
		const drained = new Response(signIn.child.stdout).text();
		const decoder = new TextDecoder();
		let output = "";
		const reader = signIn.child.stderr.getReader();
		while (true) {
			const { done, value: chunk } = await reader.read();
			if (done) break;
			output = (output + decoder.decode(chunk, { stream: true })).slice(-MAX_OUTPUT);
			const code = /one-time code: ([A-Z0-9]{4}-[A-Z0-9]{4})\b/u.exec(output)?.[1];
			if (code && !signIn.code) {
				signIn.code = code;
				this.#changes++;
				shown();
			}
		}
		await drained;
		const exitCode = await signIn.child.exited;
		if (exitCode === 0) {
			await setUpGit().catch((error: Error) => {
				this.#error = error.message;
			});
			// The commit name is a convenience; a commit without one says where to set it.
			if (!this.#stopped) await fillGitIdentity().catch(() => undefined);
		} else if (!signIn.cancelled) this.#error = failureOf(output);
		this.#signIn = undefined;
		this.#changes++;
		if (signIn.code && !this.#stopped) this.publish(await this.status());
	}

	async #end(): Promise<void> {
		if (!this.#signIn) return;
		this.#signIn.cancelled = true;
		this.#signIn.child.kill();
		await this.#signIn.ended;
	}

	async cancel(): Promise<GitHubLogin> {
		await this.#end();
		return this.status();
	}

	async signOut(): Promise<GitHubLogin> {
		const { account, error, fixed } = await readLogin();
		if (error) throw new MicaError("invalid_state", error);
		if (fixed)
			throw new MicaError("invalid_state", "The GitHub login is set when the server starts.");
		if (account)
			await gh(
				["auth", "logout", "--hostname", "github.com", "--user", account],
				"GitHub did not confirm the sign-out, so the server is still signed in. Try again later.",
			);
		this.#error = undefined;
		this.#changes++;
		const login = await this.status();
		this.publish(login);
		return login;
	}

	stop(): Promise<void> {
		this.#stopped = true;
		return this.#end();
	}
}
