import { z } from "zod";
import { ThreadReportSchema } from "./projects.ts";

/** About a server that was installed from a package, which its user updates himself. */
export const ServerUpdateSchema = z.object({
	version: z.string(),
	newer: z.object({ version: z.string(), url: z.string(), command: z.string() }).optional(),
});
export type ServerUpdate = z.infer<typeof ServerUpdateSchema>;

/** Where GitHub takes the one-time code of a sign-in. */
export const GITHUB_DEVICE_URL = "https://github.com/login/device";

/** Who the server is signed in as at github.com, for git, `gh` and the agents. */
export const GitHubLoginSchema = z.object({
	signedIn: z.boolean(),
	/** Missing when the login is a token whose account GitHub could not be asked for. */
	account: z.string().optional(),
	/** GitHub no longer accepts the stored login. */
	rejected: z.boolean().optional(),
	/** The server is given its login at every start, so it cannot be changed here. */
	fixed: z.boolean(),
	/** A sign-in that waits for the user to enter the code. */
	signIn: z.object({ code: z.string(), url: z.string() }).optional(),
	/** Why the last sign-in failed. */
	error: z.string().optional(),
});
export type GitHubLogin = z.infer<typeof GitHubLoginSchema>;

export const GITHUB_SIGN_IN_NEEDED =
	"GitHub needs a sign-in on this server: Settings > General > GitHub.";

/** Whether git or `gh` failed because the server has no login that GitHub accepts. */
export const gitHubAsksForSignIn = (output: string): boolean =>
	/please run: {1,2}gh auth login|could not read Username for 'https:\/\/github\.com|Authentication failed for 'https:\/\/github\.com\//u.test(
		output,
	);

export const GitHubRefSchema = z.object({
	owner: z.string().regex(/^[a-z0-9][a-z0-9-]{0,38}$/),
	repo: z
		.string()
		.regex(/^[a-z0-9_.-]{1,100}$/)
		.refine((repo) => repo !== "." && repo !== ".."),
	kind: z.enum(["pull", "issues"]),
	number: z.int().positive(),
});
export type GitHubRef = z.infer<typeof GitHubRefSchema>;

export const GitHubSummarySchema = GitHubRefSchema.extend({
	title: z.string(),
	state: z.enum(["open", "closed", "merged", "draft"]),
});
export type GitHubSummary = z.infer<typeof GitHubSummarySchema>;

export const GitHubDetailsSchema = GitHubSummarySchema.extend({
	author: z.string().nullable(),
	head: z.string().optional(),
	base: z.string().optional(),
	additions: z.int().nonnegative().optional(),
	deletions: z.int().nonnegative().optional(),
	checks: z
		.array(
			z.object({
				name: z.string(),
				bucket: z.enum(["pass", "fail", "pending", "skipping", "cancel"]),
			}),
		)
		.optional(),
	review: z
		.object({
			state: z.enum(["approved", "changes_requested", "pending"]),
			by: z.string().optional(),
			/** Review threads nobody has resolved yet. Absent when there are none. */
			unresolved: z.int().positive().optional(),
		})
		.nullable()
		.optional(),
});
export type GitHubDetails = z.infer<typeof GitHubDetailsSchema>;
export const GitHubDetailsResultSchema = z.object({
	details: z.array(GitHubDetailsSchema.nullable()).max(30),
});

export function parseGitHubRef(value: string): GitHubRef | undefined {
	const match =
		/^https:\/\/github\.com\/([^/?#]+)\/([^/?#]+)\/(pull|issues)\/([1-9][0-9]*)(?=\/|[?#]|$)/i.exec(
			value,
		);
	if (!match || /[\s\\]/.test(value)) return undefined;
	const result = GitHubRefSchema.safeParse({
		owner: match[1]?.toLowerCase(),
		repo: match[2]?.toLowerCase(),
		kind: match[3]?.toLowerCase(),
		number: Number(match[4]),
	});
	return result.success ? result.data : undefined;
}

export function gitHubRefUrl(ref: GitHubRef): string {
	return `https://github.com/${ref.owner}/${ref.repo}/${ref.kind}/${ref.number}`;
}

export const GitHubWatchStatusSchema = z.enum([
	"pending",
	"passed",
	"failed",
	"cancelled",
	"neutral",
	"superseded",
	"unavailable",
	"timed_out",
	"stopped",
]);
export const GitHubWatchSchema = z.object({
	id: z.string(),
	url: z.string().optional(),
	command: z.string().optional(),
	job: z.literal(true).optional(),
	/** A project thread reporting to its coordinator, which travels through the watch queue. */
	thread: ThreadReportSchema.optional(),
	/** The job still runs and has printed nothing since then. Travels the same way. */
	silent: z.object({ serviceId: z.string(), since: z.number() }).optional(),
	label: z.string(),
	status: GitHubWatchStatusSchema,
	detail: z.string().optional(),
	createdAt: z.number(),
	finishedAt: z.number().optional(),
	delivery: z.enum(["queued", "started", "stopping"]).optional(),
});
export type GitHubWatch = z.infer<typeof GitHubWatchSchema>;
export type GitHubWatchStatus = z.infer<typeof GitHubWatchStatusSchema>;

/** The result of a watch or a job, as recorded in the transcript of the session that waited for it. */
export const WATCH_MESSAGE_TYPE = "mica:github-watch-completion";
export const WatchNoticeSchema = GitHubWatchSchema.pick({
	label: true,
	status: true,
	job: true,
	silent: true,
});
export type WatchNotice = z.infer<typeof WatchNoticeSchema>;

/** Its result will start another turn, so the session it belongs to is not done. */
export const isAwaited = ({ status, delivery }: GitHubWatch): boolean =>
	status === "pending" || delivery === "queued";
