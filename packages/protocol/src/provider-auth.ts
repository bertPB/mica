import { z } from "zod";

/** One account identity. Token values never cross this boundary. */
export const ProviderAuthAccountSchema = z
	.object({
		email: z.string().min(1).optional(),
		accountId: z.string().min(1).optional(),
		orgName: z.string().min(1).optional(),
		active: z.boolean(),
	})
	.strict();
export type ProviderAuthAccount = z.infer<typeof ProviderAuthAccountSchema>;

/** One disabled account identity. The disable reason stays private to the server. */
export const ProviderAuthDisabledAccountSchema = z
	.object({
		email: z.string().min(1).optional(),
		accountId: z.string().min(1).optional(),
		orgName: z.string().min(1).optional(),
		disabledAtMs: z.number().finite().nonnegative().optional(),
	})
	.strict();
export type ProviderAuthDisabledAccount = z.infer<typeof ProviderAuthDisabledAccountSchema>;

/** Provider account state shown in Settings. */
export const ProviderAuthProviderSchema = z
	.object({
		id: z.string().min(1),
		name: z.string().min(1),
		available: z.boolean(),
		configured: z.boolean(),
		accounts: z.array(ProviderAuthAccountSchema),
		disabledAccounts: z.array(ProviderAuthDisabledAccountSchema),
	})
	.strict();
export type ProviderAuthProvider = z.infer<typeof ProviderAuthProviderSchema>;

export const ProviderAuthListResultSchema = z
	.object({
		providers: z.array(ProviderAuthProviderSchema),
	})
	.strict();
export type ProviderAuthListResult = z.infer<typeof ProviderAuthListResultSchema>;

/** Prompt text and rules for the next value the provider needs. */
export const ProviderAuthPromptSchema = z
	.object({
		message: z.string().min(1),
		placeholder: z.string().optional(),
		allowEmpty: z.boolean().optional(),
	})
	.strict();
export type ProviderAuthPrompt = z.infer<typeof ProviderAuthPromptSchema>;

export const ProviderAuthStartResultSchema = z
	.object({
		flowId: z.uuid(),
		provider: z.string().min(1),
		name: z.string().min(1),
		complete: z.boolean(),
		url: z.string().url().optional(),
		instructions: z.string().min(1).optional(),
		prompt: ProviderAuthPromptSchema.optional(),
		type: z.enum(["oauth", "api_key"]).optional(),
		account: ProviderAuthAccountSchema.omit({ active: true }).optional(),
	})
	.strict();
export type ProviderAuthStartResult = z.infer<typeof ProviderAuthStartResultSchema>;

export const ProviderAuthSubmitResultSchema = z
	.object({
		provider: z.string().min(1),
		complete: z.boolean(),
		type: z.enum(["oauth", "api_key"]).optional(),
		account: ProviderAuthAccountSchema.omit({ active: true }).optional(),
		prompt: ProviderAuthPromptSchema.optional(),
		/*
		 * A submit can answer with the next authentication step rather than another
		 * question. Choosing a browser sign-in returns the URL to visit and no
		 * prompt, so a submit result carries the same two fields a start result does.
		 * The server always sent these. Leaving them undeclared meant the client
		 * could not read them, and the sign-in URL was dropped on the floor.
		 */
		url: z.string().url().optional(),
		instructions: z.string().min(1).optional(),
	})
	.strict();
export type ProviderAuthSubmitResult = z.infer<typeof ProviderAuthSubmitResultSchema>;

const ListProviderAuthSchema = z.object({
	command: z.literal("listProviderAuth"),
});

const StartProviderAuthSchema = z
	.object({
		command: z.literal("startProviderAuth"),
		provider: z.string().trim().min(1).max(200),
	})
	.strict();

const SubmitProviderAuthSchema = z.object({
	command: z.literal("submitProviderAuth"),
	flowId: z.uuid(),
	input: z.string().max(4096),
});

const CancelProviderAuthSchema = z.object({
	command: z.literal("cancelProviderAuth"),
	flowId: z.uuid(),
});

/** Delete the provider's stored credential. Environment and models.json configuration stay. */
const RemoveProviderAuthSchema = z
	.object({
		command: z.literal("removeProviderAuth"),
		provider: z.string().trim().min(1).max(200),
	})
	.strict();

export {
	CancelProviderAuthSchema,
	ListProviderAuthSchema,
	RemoveProviderAuthSchema,
	StartProviderAuthSchema,
	SubmitProviderAuthSchema,
};
