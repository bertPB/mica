import { z } from "zod";
import { ThreadReportSchema } from "./projects.ts";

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
	label: z.string(),
	status: GitHubWatchStatusSchema,
	detail: z.string().optional(),
	createdAt: z.number(),
	finishedAt: z.number().optional(),
	delivery: z.enum(["queued", "started", "stopping"]).optional(),
});
export type GitHubWatch = z.infer<typeof GitHubWatchSchema>;
export type GitHubWatchStatus = z.infer<typeof GitHubWatchStatusSchema>;

/** Its result will start another turn, so the session it belongs to is not done. */
export const isAwaited = ({ status, delivery }: GitHubWatch): boolean =>
	status === "pending" || delivery === "queued";
