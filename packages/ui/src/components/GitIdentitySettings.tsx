/* Settings > Git commits on the server: the name and email address those commits get. */

import type { GitIdentity } from "@mica/protocol";
import { type FocusEvent, useEffect, useRef, useState } from "react";
import type { MicaClient } from "../lib/client.ts";
import { useStore } from "../store.ts";
import { SettingsRow } from "./SettingsRows.tsx";

type Loaded = { client: MicaClient; identity: GitIdentity };

/**
 * What the connected server has, or nothing when it is too old to say. Read again for another
 * `account`, because a sign-in to GitHub fills in an identity that is missing.
 */
export function useGitIdentity(account: string | undefined) {
	const client = useStore((state) => state.client);
	const open = useStore((state) => state.status === "open");
	const [loaded, setLoaded] = useState<Loaded>();
	// biome-ignore lint/correctness/useExhaustiveDependencies: see above.
	useEffect(() => {
		if (!client || !open) return;
		let current = true;
		void client
			.send<GitIdentity>({ command: "getGitIdentity" })
			.then((identity) => {
				if (current) setLoaded({ client, identity });
			})
			.catch(() => undefined);
		return () => {
			current = false;
		};
	}, [client, open, account]);
	if (!loaded || loaded.client !== client) return null;
	return {
		identity: loaded.identity,
		save: async (name: string, email: string): Promise<void> => {
			const identity = await loaded.client.send<GitIdentity>({
				command: "setGitIdentity",
				name,
				email,
			});
			if (useStore.getState().client === loaded.client)
				setLoaded({ client: loaded.client, identity });
		},
	};
}

export function GitIdentityRows({
	identity,
	save,
}: NonNullable<ReturnType<typeof useGitIdentity>>) {
	const nameRef = useRef<HTMLInputElement>(null);
	const emailRef = useRef<HTMLInputElement>(null);
	const [error, setError] = useState<string | null>(null);

	const leave = (event: FocusEvent<HTMLInputElement>): void => {
		const name = nameRef.current?.value.trim() ?? "";
		const email = emailRef.current?.value.trim() ?? "";
		if (name === (identity.name ?? "") && email === (identity.email ?? "")) {
			setError(null);
		} else if (name && email) {
			save(name, email).then(
				() => setError(null),
				(cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
			);
		} else if (
			![nameRef.current, emailRef.current].some((input) => input === event.relatedTarget)
		) {
			setError("Commits need both a name and an email address.");
		}
	};

	return (
		<>
			{(
				[
					["Name", identity.name, nameRef],
					["Email", identity.email, emailRef],
				] as const
			).map(([label, value, ref]) => (
				<SettingsRow key={label} label={label}>
					{identity.fixed ? (
						<span className="settings-row__value">{value ?? "Not set"}</span>
					) : (
						<div className="field settings-row__field">
							<input
								key={value}
								ref={ref}
								aria-label={label}
								defaultValue={value}
								placeholder="Not set"
								spellCheck={false}
								onBlur={leave}
							/>
						</div>
					)}
				</SettingsRow>
			))}
			{error ? <p className="settings-dialog__error">{error}</p> : null}
		</>
	);
}
