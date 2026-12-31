import { z } from "zod";
import { type SettingScope, SettingScopeSchema } from "./settings.ts";

export const GetMarketplaceInventorySchema = z.object({
	command: z.literal("getMarketplaceInventory"),
	cwd: z.string().min(1).optional(),
});

export const MarketplaceNameSchema = z
	.string()
	.regex(/^[\w.-]+$/)
	.refine((name) => name !== "." && name !== "..");
const marketplaceTarget = { scope: SettingScopeSchema, marketplace: MarketplaceNameSchema };
export const SyncMarketplaceSchema = GetMarketplaceInventorySchema.extend({
	command: z.literal("syncMarketplace"),
	target: z.discriminatedUnion("type", [
		z.object({ type: z.literal("due") }),
		z.object({ type: z.literal("catalog"), ...marketplaceTarget }),
		z.object({ type: z.literal("plugin"), ...marketplaceTarget, plugin: MarketplaceNameSchema }),
	]),
});

export type MarketplacePlugin = {
	name: string;
	installed?: boolean;
	enabled?: boolean;
	version?: string;
	installedAt?: string;
	updatedAt?: string;
	catalogVersion?: string;
	revision?: string;
	resources?: {
		skills: string[];
		commands: string[];
		agents: string[];
		mcpServers: string[];
		hooks: string[];
		hookDetailsUnavailable: boolean;
	};
	unsupported?: string[];
};

export type MarketplaceRecord = {
	name: string;
	scope: SettingScope;
	source?: string;
	checkedAt?: string;
	registered?: boolean;
	plugins: MarketplacePlugin[];
};

export type MarketplaceInventory = {
	marketplaces: MarketplaceRecord[];
	problems: { scope: SettingScope; message: string }[];
	unreadableScopes?: SettingScope[];
};

export type MarketplaceSyncResult = {
	inventory: MarketplaceInventory;
	problems: MarketplaceInventory["problems"];
	changedPlugins: boolean;
};
