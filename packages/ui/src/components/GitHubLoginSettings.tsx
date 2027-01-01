/* Settings > GitHub: the account that git, `gh` and the agents on the server use. */

import type { GitHubLogin } from "@mica/protocol";
import { useEffect, useState } from "react";
import { openInBrowser } from "../lib/open-in-browser.ts";
import { useStore } from "../store.ts";
import { CheckGlyph, CopyGlyph } from "./icons.tsx";
import { SettingsRow } from "./SettingsRows.tsx";
import { Button } from "./ui/button.tsx";
import { useConfirm } from "./ui/ConfirmDialog.tsx";

/** What the connected server answers, or nothing when it is too old to say. */
export function useGitHubLogin(): GitHubLogin | null {
	const client = useStore((state) => state.client);
	const open = useStore((state) => state.status === "open");
	const login = useStore((state) => state.githubLogin);
	useEffect(() => {
		if (!client || !open) return;
		void client
			.send<GitHubLogin>({ command: "getGitHubLogin" })
			.then((githubLogin) => {
				if (useStore.getState().client === client) useStore.setState({ githubLogin });
			})
			.catch(() => undefined);
	}, [client, open]);
	return login;
}

export function gitHubLoginDescription(login: GitHubLogin): string | undefined {
	if (login.fixed) return "Set when the server starts, so it cannot be changed here.";
	if (login.signedIn && !login.rejected) return undefined;
	return "After you sign in, agents on this server can read and change everything your GitHub account can, in every repository.";
}

export function GitHubLoginRows({ login }: { login: GitHubLogin }) {
	const client = useStore((state) => state.client);
	const [busy, setBusy] = useState(false);
	// A failure is about the login it was shown with, and goes when a newer one arrives.
	const [failure, setFailure] = useState<{ login: GitHubLogin; message: string } | null>(null);
	const [copied, setCopied] = useState<string | null>(null);
	const [ask, confirmation] = useConfirm();
	const { account, signIn, signedIn, rejected, fixed } = login;

	const run = async (
		command: "startGitHubSignIn" | "cancelGitHubSignIn" | "signOutOfGitHub",
	): Promise<void> => {
		if (!client) return;
		setBusy(true);
		setFailure(null);
		try {
			const githubLogin = await client.send<GitHubLogin>({ command });
			if (useStore.getState().client === client) useStore.setState({ githubLogin });
		} catch (cause) {
			setFailure({ login, message: cause instanceof Error ? cause.message : String(cause) });
		} finally {
			setBusy(false);
		}
	};
	const signOut = async (): Promise<void> => {
		const confirmed = await ask({
			title: "Sign out of GitHub?",
			label: account,
			detail:
				"Agents on this server can then no longer push or open private repositories. GitHub also ends this login wherever it was copied to.",
			action: "Sign out",
		});
		if (confirmed) await run("signOutOfGitHub");
	};

	const problem =
		(failure?.login === login ? failure.message : undefined) ??
		login.error ??
		(rejected && !signIn ? "GitHub no longer accepts this login." : undefined);
	return (
		<>
			{signIn ? (
				<SettingsRow label="Enter this code on GitHub">
					<div className="github-login">
						<code className="github-login__code">{signIn.code}</code>
						<Button
							size="sm"
							variant="outline"
							onClick={() =>
								void navigator.clipboard?.writeText(signIn.code).then(
									() => setCopied(signIn.code),
									() => undefined,
								)
							}
						>
							{copied === signIn.code ? <CheckGlyph /> : <CopyGlyph />}
							Copy code
						</Button>
						<Button
							size="sm"
							variant="commit"
							onClick={() => void openInBrowser(async () => signIn.url).catch(() => undefined)}
						>
							Open github.com
						</Button>
						<Button
							size="sm"
							variant="dismiss"
							disabled={busy}
							onClick={() => void run("cancelGitHubSignIn")}
						>
							Cancel
						</Button>
					</div>
				</SettingsRow>
			) : (
				<SettingsRow label={signedIn ? "Signed in" : "Not signed in"}>
					{account ? <span className="settings-row__value">{account}</span> : null}
					{fixed ? null : signedIn && !rejected ? (
						<Button size="sm" variant="dismiss" disabled={busy} onClick={() => void signOut()}>
							Sign out
						</Button>
					) : (
						<Button
							size="sm"
							variant="commit"
							disabled={busy}
							onClick={() => void run("startGitHubSignIn")}
						>
							{rejected ? "Sign in again" : "Sign in to GitHub"}
						</Button>
					)}
				</SettingsRow>
			)}
			{problem ? <p className="settings-dialog__error">{problem}</p> : null}
			{confirmation}
		</>
	);
}
