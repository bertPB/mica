import type {
	ClientCommand,
	MarketplaceInventory,
	MarketplacePlugin,
	MarketplaceSyncResult,
} from "@mica/protocol";
import { CaretRightIcon } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { useStore } from "../store.ts";
import { RefreshGlyph } from "./icons.tsx";
import { SettingsSectionHead } from "./SettingsRows.tsx";
import { Button } from "./ui/button.tsx";
import { LoadingLine } from "./ui/LoadingLine.tsx";

const SCOPE_LABEL = { global: "Global", project: "Repository" } as const;
const DATE = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const RESOURCE_LABELS = {
	skills: "Skills",
	commands: "Commands",
	agents: "Agents",
	mcpServers: "MCP servers",
	hooks: "Hooks",
} as const;
const RESOURCE_KINDS = Object.keys(RESOURCE_LABELS) as (keyof typeof RESOURCE_LABELS)[];

type SyncTarget = Extract<ClientCommand, { command: "syncMarketplace" }>["target"];
type Request = Exclude<SyncTarget, { type: "due" }> | { type: "load" };

function Timestamp({ value }: { value?: string }) {
	if (!value) return null;
	const date = new Date(value);
	if (!Number.isFinite(date.getTime())) return null;
	return <time dateTime={value}>{DATE.format(date)}</time>;
}

function pluginStatus(plugin: MarketplacePlugin): string | undefined {
	if (plugin.installed === false) return "Not installed";
	if (!plugin.installed) return "Configured";
	if (plugin.enabled === false) return "Disabled";
	if (plugin.unsupported?.length) return "Partially installed";
	return plugin.enabled === true ? "Enabled" : undefined;
}

function PluginRow({
	plugin,
	update,
}: {
	plugin: MarketplacePlugin;
	update?: { busy: boolean; disabled: boolean; run: () => void };
}) {
	const resources = RESOURCE_KINDS.filter((kind) => plugin.resources?.[kind].length);
	const hasDetails = Boolean(
		update ||
			plugin.resources?.hookDetailsUnavailable ||
			plugin.installedAt ||
			plugin.updatedAt ||
			plugin.revision ||
			resources.length ||
			plugin.unsupported?.length,
	);
	const status = pluginStatus(plugin);
	const columns = (
		<>
			<span className="settings-item__main">
				<code className="settings-item__title settings-item__title--machine">{plugin.name}</code>
				<span className="marketplace-settings__version settings-item__sub">
					{plugin.version ? <code>{plugin.version}</code> : null}
					{plugin.catalogVersion ? (
						<span className="marketplace-settings__catalog-version">
							Catalog: <code>{plugin.catalogVersion}</code>
						</span>
					) : null}
				</span>
			</span>
			<span className="settings-item__side">
				{status ? (
					<span className="marketplace-settings__status settings-badge">{status}</span>
				) : null}
			</span>
		</>
	);
	if (!hasDetails) return <div className="marketplace-settings__row settings-item">{columns}</div>;
	return (
		<details className="marketplace-settings__plugin" name="marketplace-plugin">
			<summary className="marketplace-settings__row settings-item settings-item--button">
				{columns}
				<CaretRightIcon size={14} />
			</summary>
			<div className="settings-well">
				<dl className="settings-facts">
					{plugin.installedAt ? (
						<div>
							<dt>First installed</dt>
							<dd>
								<Timestamp value={plugin.installedAt} />
							</dd>
						</div>
					) : null}
					{plugin.updatedAt ? (
						<div>
							<dt>Updated</dt>
							<dd>
								<Timestamp value={plugin.updatedAt} />
							</dd>
						</div>
					) : null}
					{plugin.revision ? (
						<div>
							<dt>Commit</dt>
							<dd>
								<code>{plugin.revision}</code>
							</dd>
						</div>
					) : null}
					{resources.map((kind) => (
						<div key={kind}>
							<dt>{RESOURCE_LABELS[kind]}</dt>
							<dd>
								<ul>
									{plugin.resources?.[kind].map((name) => (
										<li key={name}>
											<code>{name}</code>
										</li>
									))}
								</ul>
							</dd>
						</div>
					))}
					{plugin.resources?.hookDetailsUnavailable ? (
						<div>
							<dt>Hooks</dt>
							<dd>Entries not recorded</dd>
						</div>
					) : null}
					{plugin.unsupported?.length ? (
						<div>
							<dt>Unsupported</dt>
							<dd>
								<ul>
									{plugin.unsupported.map((name) => (
										<li key={name}>{name}</li>
									))}
								</ul>
							</dd>
						</div>
					) : null}
				</dl>
				{update ? (
					<Button size="sm" disabled={update.disabled} onClick={update.run}>
						{update.busy ? "Updating…" : "Update plugin"}
					</Button>
				) : null}
			</div>
		</details>
	);
}

export function MarketplaceSettingsSection({ cwd, query }: { cwd: string | null; query: string }) {
	const client = useStore((state) => state.client);
	const [request, setRequest] = useState<{ client: typeof client; target: Request } | null>(null);
	const target = request?.client === client ? request?.target : undefined;
	const queue = (target: Request) => setRequest({ client, target });
	const [response, setResponse] = useState<{
		client: typeof client;
		request: typeof request;
		inventory?: MarketplaceInventory;
		checking?: boolean;
		error?: string;
		problems?: MarketplaceSyncResult["problems"];
		reloadNeeded?: boolean;
		noPluginUpdate?: boolean;
	} | null>(null);
	const current = response?.client === client ? response : null;
	const { inventory, error, problems, reloadNeeded, noPluginUpdate } = current ?? {};
	const busy = current?.request !== request || current?.checking === true;
	useEffect(() => {
		if (!client) return;
		let cancelled = false;
		const directory = cwd ? { cwd } : {};
		const run = async () => {
			if (!target || target.type === "load") {
				const inventory = await client.send<MarketplaceInventory>({
					command: "getMarketplaceInventory",
					...directory,
				});
				if (cancelled) return;
				setResponse({ client, request, inventory, checking: inventory.marketplaces.length > 0 });
				if (!inventory.marketplaces.length) return;
			}
			const result = await client.send<MarketplaceSyncResult>({
				command: "syncMarketplace",
				...directory,
				target: !target || target.type === "load" ? { type: "due" } : target,
			});
			if (!cancelled) {
				setResponse((previous) => {
					const prior = previous?.client === client ? previous : null;
					const { inventory, problems, changedPlugins } = result;
					return {
						client,
						request,
						inventory: {
							...inventory,
							marketplaces: (["global", "project"] as const).flatMap((scope) => {
								const cached = prior?.inventory?.marketplaces.filter(
									(market) => market.scope === scope,
								);
								return inventory.unreadableScopes?.includes(scope) && cached?.length
									? cached
									: inventory.marketplaces.filter((market) => market.scope === scope);
							}),
						},
						problems,
						reloadNeeded: changedPlugins || prior?.reloadNeeded,
						noPluginUpdate: target?.type === "plugin" && !changedPlugins && !problems.length,
					};
				});
			}
		};
		void run().catch(() => {
			if (cancelled) return;
			setResponse((previous) => {
				const data = previous?.client === client ? previous : null;
				return {
					...data,
					client,
					request,
					checking: false,
					problems: undefined,
					noPluginUpdate: false,
					error: data?.inventory ? "Could not sync marketplaces." : "Could not read marketplaces.",
				};
			});
		});
		return () => {
			cancelled = true;
		};
	}, [client, cwd, request, target]);

	const issues = new Map(
		[...(inventory?.problems ?? []), ...(!busy ? (problems ?? []) : [])].map((issue) => [
			`${issue.scope}:${issue.message}`,
			issue,
		]),
	);
	const needle = query.trim().toLowerCase();
	const marketplaces = inventory?.marketplaces.flatMap((market) => {
		if (
			!needle ||
			[market.name, market.source, SCOPE_LABEL[market.scope]].some((value) =>
				value?.toLowerCase().includes(needle),
			)
		)
			return [market];
		const plugins = market.plugins.filter((plugin) =>
			[
				plugin.name,
				plugin.version,
				plugin.catalogVersion,
				...RESOURCE_KINDS.flatMap((kind) => plugin.resources?.[kind] ?? []),
			].some((value) => value?.toLowerCase().includes(needle)),
		);
		return plugins.length ? [{ ...market, plugins }] : [];
	});

	return (
		<div className="marketplace-settings">
			<SettingsSectionHead
				title="Marketplace"
				actions={
					client && !inventory && error ? (
						<Button size="sm" disabled={busy} onClick={() => queue({ type: "load" })}>
							Retry
						</Button>
					) : undefined
				}
			/>
			{!client ? (
				<p className="settings-dialog__empty">Connect to a host to see its marketplaces.</p>
			) : null}
			{client && !inventory && busy ? <LoadingLine /> : null}
			{!busy && error ? <p className="settings-dialog__error">{error}</p> : null}
			{busy && current?.checking ? (
				<p className="settings-dialog__loading">Checking for updates…</p>
			) : null}
			{reloadNeeded ? (
				<p className="marketplace-settings__notice">Reload open sessions to use updated plugins.</p>
			) : null}
			{!busy && noPluginUpdate ? (
				<p className="marketplace-settings__notice">No plugin update applied.</p>
			) : null}
			{[...issues].map(([key, { scope, message }]) => (
				<p className="settings-dialog__error" key={key}>
					{SCOPE_LABEL[scope]}: {message}
				</p>
			))}
			{marketplaces?.length === 0 && !inventory?.problems.length ? (
				<p className="settings-dialog__empty">
					{needle ? "Nothing matches." : "No Claude marketplaces configured."}
				</p>
			) : null}
			{marketplaces?.map((market) => (
				<section className="marketplace-settings__group" key={`${market.scope}:${market.name}`}>
					<header className="marketplace-settings__header settings-item">
						<span className="settings-item__main">
							<h3 className="settings-item__title">{market.name}</h3>
							{market.source ? (
								<code className="settings-item__sub settings-item__sub--machine">
									{market.source}
								</code>
							) : null}
							{market.checkedAt ? (
								<span className="settings-item__sub">
									Catalog refreshed <Timestamp value={market.checkedAt} />
								</span>
							) : null}
						</span>
						<span className="settings-item__side">
							<span className="settings-badge">{SCOPE_LABEL[market.scope]}</span>
							{market.registered ? (
								<Button
									size="sm"
									variant="dismiss"
									disabled={busy}
									onClick={() =>
										queue({ type: "catalog", scope: market.scope, marketplace: market.name })
									}
								>
									<RefreshGlyph />
									{busy &&
									target?.type === "catalog" &&
									target.scope === market.scope &&
									target.marketplace === market.name
										? "Refreshing…"
										: "Refresh catalog"}
								</Button>
							) : null}
						</span>
					</header>
					{market.plugins.length ? (
						market.plugins.map((plugin) => (
							<PluginRow
								key={plugin.name}
								plugin={plugin}
								update={
									plugin.installed
										? {
												disabled: busy,
												busy:
													busy &&
													target?.type === "plugin" &&
													target.scope === market.scope &&
													target.marketplace === market.name &&
													target.plugin === plugin.name,
												run: () =>
													queue({
														type: "plugin",
														scope: market.scope,
														marketplace: market.name,
														plugin: plugin.name,
													}),
											}
										: undefined
								}
							/>
						))
					) : (
						<p className="settings-dialog__empty">No plugins installed or configured.</p>
					)}
				</section>
			))}
		</div>
	);
}
