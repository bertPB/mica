/**
 * Provider usage/quota reports.
 *
 * These schemas intentionally expose only normalized, display-safe fields. Provider
 * payloads (including auth, endpoint, and meter details) never cross this boundary.
 */
import { z } from "zod";

const FiniteNumberSchema = z.number().finite();

export const UsageUnitSchema = z.enum([
	"percent",
	"tokens",
	"requests",
	"usd",
	"minutes",
	"bytes",
	"unknown",
]);
export type UsageUnit = z.infer<typeof UsageUnitSchema>;

export const UsageStatusSchema = z.enum(["ok", "warning", "exhausted", "unknown"]);
export type UsageStatus = z.infer<typeof UsageStatusSchema>;

export const UsageWindowSchema = z
	.object({
		id: z.string(),
		label: z.string(),
		durationMs: FiniteNumberSchema.optional(),
		resetsAt: FiniteNumberSchema.optional(),
		resetLabel: z.string().optional(),
	})
	.strict();
export type UsageWindow = z.infer<typeof UsageWindowSchema>;

export const UsageAmountSchema = z
	.object({
		used: FiniteNumberSchema.optional(),
		limit: FiniteNumberSchema.optional(),
		remaining: FiniteNumberSchema.optional(),
		usedFraction: FiniteNumberSchema.optional(),
		remainingFraction: FiniteNumberSchema.optional(),
		unit: UsageUnitSchema,
	})
	.strict();
export type UsageAmount = z.infer<typeof UsageAmountSchema>;

export const UsageScopeSchema = z
	.object({
		provider: z.string(),
		accountId: z.string().optional(),
		projectId: z.string().optional(),
		orgId: z.string().optional(),
		modelId: z.string().optional(),
		tier: z.string().optional(),
		windowId: z.string().optional(),
		shared: z.boolean().optional(),
	})
	.strict();
export type UsageScope = z.infer<typeof UsageScopeSchema>;

export const UsageLimitSchema = z
	.object({
		id: z.string(),
		label: z.string(),
		scope: UsageScopeSchema,
		window: UsageWindowSchema.optional(),
		amount: UsageAmountSchema,
		status: UsageStatusSchema.optional(),
		notes: z.array(z.string()).optional(),
	})
	.strict();
export type UsageLimit = z.infer<typeof UsageLimitSchema>;

export const UsageResetCreditDetailSchema = z
	.object({
		grantedAt: z.string().optional(),
		expiresAt: z.string().optional(),
		status: z.string().optional(),
	})
	.strict();
export type UsageResetCreditDetail = z.infer<typeof UsageResetCreditDetailSchema>;

export const UsageResetCreditsSchema = z
	.object({
		availableCount: z.number().finite().int().nonnegative(),
		credits: z.array(UsageResetCreditDetailSchema).optional(),
	})
	.strict();
export type UsageResetCredits = z.infer<typeof UsageResetCreditsSchema>;

/** Metadata keys deliberately mirror the small, non-secret identity set clients render. */
export const UsageMetadataSchema = z
	.object({
		email: z.string().optional(),
		accountId: z.string().optional(),
		credentialFingerprint: z.string().optional(),
		projectId: z.string().optional(),
		orgId: z.string().optional(),
		orgName: z.string().optional(),
		plan: z.string().optional(),
		planType: z.string().optional(),
		source: z.string().optional(),
		currentTierId: z.string().optional(),
		currentTierName: z.string().optional(),
		period: z.string().optional(),
		quotaResetDate: z.string().optional(),
	})
	.strict();
export type UsageMetadata = z.infer<typeof UsageMetadataSchema>;

export const UsageReportSchema = z
	.object({
		provider: z.string(),
		fetchedAt: FiniteNumberSchema,
		limits: z.array(UsageLimitSchema),
		resetCredits: UsageResetCreditsSchema.optional(),
		notes: z.array(z.string()).optional(),
		metadata: UsageMetadataSchema.optional(),
	})
	.strict();
export type UsageReport = z.infer<typeof UsageReportSchema>;

/**
 * One reading of one limit, kept so a series can be built from many of them.
 *
 * Narrower than `UsageLimit` on purpose. A sample is stored on every poll and read
 * back in bulk, so it holds what a series needs and nothing that only a live gauge
 * uses. `resetsAt` is here because a window resetting is what makes a drop in
 * `usedFraction` legitimate rather than a reading to distrust.
 */
export const QuotaSampleLimitSchema = z
	.object({
		id: z.string(),
		label: z.string(),
		usedFraction: FiniteNumberSchema.optional(),
		resetsAt: FiniteNumberSchema.optional(),
	})
	.strict();
export type QuotaSampleLimit = z.infer<typeof QuotaSampleLimitSchema>;

/**
 * What one provider reported at one moment.
 *
 * A poll that failed writes nothing at all. A gap in the series says the reading is
 * unknown, where a repeated previous value would claim the account had not moved.
 */
export const QuotaSampleSchema = z
	.object({
		at: FiniteNumberSchema,
		provider: z.string(),
		limits: z.array(QuotaSampleLimitSchema),
	})
	.strict();
export type QuotaSample = z.infer<typeof QuotaSampleSchema>;
