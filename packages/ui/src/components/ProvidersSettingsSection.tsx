import type { ProviderAuthProvider } from "@mica/protocol";
import { AnimatePresence } from "motion/react";
import * as m from "motion/react-m";
import { useState } from "react";
import { motionTransition } from "../lib/motion.ts";
import { openInBrowser } from "../lib/open-in-browser.ts";
import { useStore } from "../store.ts";
import { AddInlineGlyph, CloseGlyph, SearchGlyph } from "./icons.tsx";
import { SettingsSectionHead } from "./SettingsRows.tsx";
import { Button } from "./ui/button.tsx";
import { useConfirm } from "./ui/ConfirmDialog.tsx";

export function matchesProviderQuery(provider: ProviderAuthProvider, query: string): boolean {
	const needle = query.trim().toLowerCase();
	if (needle.length === 0) return true;
	return [
		provider.id,
		provider.name,
		...provider.accounts.flatMap((account) => [account.email, account.accountId, account.orgName]),
		...provider.disabledAccounts.flatMap((account) => [
			account.email,
			account.accountId,
			account.orgName,
		]),
	]
		.filter((value): value is string => value !== undefined)
		.some((value) => value.toLowerCase().includes(needle));
}

function accountLabel(account: { email?: string; accountId?: string; orgName?: string }) {
	return [account.email ?? account.accountId, account.orgName].filter(Boolean).join(", ");
}

/**
 * One provider. `candidate` draws it in the Add provider list, where the only thing to
 * do is sign in.
 */
function ProviderRow({
	provider,
	candidate = false,
}: {
	provider: ProviderAuthProvider;
	candidate?: boolean;
}) {
	const startProviderLogin = useStore((state) => state.startProviderLogin);
	const submitProviderLogin = useStore((state) => state.submitProviderLogin);
	const cancelProviderLogin = useStore((state) => state.cancelProviderLogin);
	const setProviderAuthLoginInput = useStore((state) => state.setProviderAuthLoginInput);
	const removeProvider = useStore((state) => state.removeProvider);
	const providerAuthLogin = useStore((state) => state.providerAuthLogin);
	const login = providerAuthLogin?.provider === provider.id ? providerAuthLogin : null;
	const [removing, setRemoving] = useState(false);
	const [ask, confirmation] = useConfirm();

	const remove = async (): Promise<void> => {
		const confirmed = await ask({
			title: `Remove ${provider.name}?`,
			detail: "Its stored sign-in is deleted from this machine.",
			action: "Remove",
		});
		if (!confirmed) return;
		setRemoving(true);
		try {
			await removeProvider(provider.id);
		} finally {
			setRemoving(false);
		}
	};

	// The store shows a failed request, and a page that did not open is also a link below.
	const beginLogin = (): Promise<void> =>
		openInBrowser(async () => (await startProviderLogin(provider.id)).url).catch(() => undefined);

	const submitLogin = async (): Promise<void> => {
		if (!login || login.flowId === "starting" || login.flowId === "failed") return;
		const flowId = login.flowId;
		const input = login.input.trim();
		const inputRequired = login.prompt !== undefined && !login.prompt.allowEmpty;
		if (inputRequired && !input) return;
		try {
			await submitProviderLogin(flowId, input);
		} catch {
			// The store keeps the error visible after the request fails.
		}
	};

	const cancelLogin = async (): Promise<void> => {
		const flowId = login?.flowId;
		if (!flowId || flowId === "starting" || flowId === "failed") return;
		await cancelProviderLogin(flowId).catch(() => undefined);
	};

	const signedIn = provider.accounts.length > 0;
	const disabled = provider.disabledAccounts.length;
	const accounts = provider.accounts.map(accountLabel).filter(Boolean);
	const reauth =
		disabled && signedIn
			? `${disabled} previous account${disabled === 1 ? " needs" : "s need"} sign-in again`
			: undefined;
	const badge = signedIn
		? { tone: "good", label: "Signed in" }
		: provider.configured
			? { tone: undefined, label: "Configured" }
			: disabled
				? { tone: "warn", label: "Sign in required" }
				: undefined;
	const loginDisabled =
		!provider.available || login?.busy === true || (providerAuthLogin !== null && !login);

	const head = candidate ? (
		<div className="settings-candidate">
			<span className="settings-candidate__name">{provider.name}</span>
			<span className="settings-candidate__id">{provider.id}</span>
			<Button size="sm" onClick={() => void beginLogin()} disabled={loginDisabled}>
				Sign in
			</Button>
		</div>
	) : (
		<div className="settings-item">
			<span className="settings-item__main">
				<span className="settings-item__title">{provider.name}</span>
				{accounts.map((account) => (
					<span key={account} className="settings-item__sub">
						{account}
					</span>
				))}
				{reauth ? <span className="settings-item__sub">{reauth}</span> : null}
			</span>
			<span className="settings-item__side">
				{badge ? (
					<span className="settings-badge" data-tone={badge.tone}>
						{badge.label}
					</span>
				) : null}
				<Button
					size="sm"
					variant="dismiss"
					onClick={() => void beginLogin()}
					disabled={loginDisabled}
				>
					{signedIn ? "Sign in again" : "Sign in"}
				</Button>
				{signedIn ? (
					<Button
						size="sm"
						variant="destroy"
						onClick={() => void remove()}
						disabled={removing || (login !== null && login.flowId !== "failed")}
					>
						Remove
					</Button>
				) : null}
			</span>
		</div>
	);

	return (
		<>
			{head}
			{confirmation}
			{login ? (
				<div className="settings-well settings-login">
					{login.url ? (
						<a href={login.url} target="_blank" rel="noreferrer">
							Open sign-in page
						</a>
					) : null}
					<p>
						{login.prompt?.message ?? "After sign-in, paste the final redirect URL or code here."}
					</p>
					{login.instructions ? <p>{login.instructions}</p> : null}
					<label className="field">
						<input
							value={login.input}
							onChange={(event) => setProviderAuthLoginInput(event.target.value)}
							placeholder={login.prompt ? login.prompt.placeholder : "Paste redirect URL or code"}
							disabled={login.busy || login.flowId === "starting" || login.flowId === "failed"}
						/>
					</label>
					<div className="settings-login__actions">
						<Button
							size="sm"
							variant="dismiss"
							onClick={() => void cancelLogin()}
							disabled={login.flowId === "starting" || login.flowId === "failed"}
						>
							Cancel
						</Button>
						<Button
							size="sm"
							variant="commit"
							onClick={() => void submitLogin()}
							disabled={
								login.busy ||
								(login.prompt !== undefined &&
									!login.prompt.allowEmpty &&
									login.input.trim().length === 0)
							}
						>
							Finish sign-in
						</Button>
					</div>
					{login.error ? <p className="settings-dialog__error">{login.error}</p> : null}
				</div>
			) : null}
		</>
	);
}

export function ProvidersSettingsSection({
	providers,
	showMatches = false,
}: {
	providers: readonly ProviderAuthProvider[];
	showMatches?: boolean;
}) {
	const [adding, setAdding] = useState(false);
	const [query, setQuery] = useState("");
	const known = providers
		.filter(
			(provider) =>
				showMatches ||
				provider.configured ||
				provider.accounts.length > 0 ||
				provider.disabledAccounts.length > 0,
		)
		.sort((a, b) => Number(b.accounts.length > 0) - Number(a.accounts.length > 0));
	const [knownCount, setKnownCount] = useState(known.length);
	if (known.length !== knownCount) {
		setKnownCount(known.length);
		// The provider just signed in to is listed above now, so the search for it is done.
		if (known.length > knownCount) {
			setAdding(false);
			setQuery("");
		}
	}
	const candidates = providers.filter(
		(provider) => !known.includes(provider) && matchesProviderQuery(provider, query),
	);
	const canAdd = !showMatches && known.length < providers.length;
	return (
		<>
			<SettingsSectionHead
				title="Providers"
				actions={
					canAdd ? (
						<Button size="sm" aria-expanded={adding} onClick={() => setAdding(!adding)}>
							{adding ? <CloseGlyph /> : <AddInlineGlyph />}
							{adding ? "Done" : "Add provider"}
						</Button>
					) : undefined
				}
			/>
			{known.map((provider) => (
				<ProviderRow key={provider.id} provider={provider} />
			))}
			<AnimatePresence initial={false}>
				{canAdd && adding ? (
					<m.div
						className="settings-add"
						initial={{ height: 0, opacity: 0 }}
						animate={{ height: "auto", opacity: 1 }}
						exit={{ height: 0, opacity: 0 }}
						transition={motionTransition("move")}
					>
						<div className="settings-well settings-add__panel">
							<label className="field">
								<SearchGlyph />
								<input
									autoFocus
									placeholder="Search providers"
									value={query}
									onChange={(event) => setQuery(event.target.value)}
								/>
							</label>
							<div className="settings-add__list">
								{candidates.map((provider) => (
									<ProviderRow key={provider.id} provider={provider} candidate />
								))}
								{candidates.length === 0 ? (
									<p className="settings-add__empty">Nothing matches.</p>
								) : null}
							</div>
						</div>
					</m.div>
				) : null}
			</AnimatePresence>
		</>
	);
}
