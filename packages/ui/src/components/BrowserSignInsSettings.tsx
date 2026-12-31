/*
 * Settings > Browser sign-ins: sites the agents' browsers start signed in to. SSO with
 * two-factor cannot be done in the agent's browser, so the sign-in is exported from a
 * tab in the person's own browser and pasted here.
 */

import type { BrowserSignInsResult } from "@mica/protocol";
import { useEffect, useState } from "react";
import { useStore } from "../store.ts";
import { CloseGlyph, CopyGlyph } from "./icons.tsx";
import { SettingsRow, SettingsSectionHead } from "./SettingsRows.tsx";
import { Button } from "./ui/button.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

/*
 * Run in the DevTools console, where `copy` puts the result on the clipboard. Chrome
 * drops `copy` from scope after the first `await`, so it is passed in before that. The
 * shape is Playwright's storage state for one origin, so the server stores it as it comes.
 */
const EXPORT_SCRIPT = `(async (put) => {
  const done = (r) => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
  const path = (p) => (typeof p === "string" ? { keyPath: p } : Array.isArray(p) ? { keyPathArray: p } : {});
  const databases = [];
  for (const info of await indexedDB.databases()) {
    if (!info.name) continue;
    const db = await done(indexedDB.open(info.name));
    const names = [...db.objectStoreNames];
    const tx = names.length ? db.transaction(names, "readonly") : null;
    const stores = await Promise.all(names.map(async (name) => {
      const store = tx.objectStore(name);
      const [keys, values] = await Promise.all([done(store.getAllKeys()), done(store.getAll())]);
      return {
        name, autoIncrement: store.autoIncrement, ...path(store.keyPath),
        indexes: [...store.indexNames].map((n) => { const i = store.index(n); return { name: n, ...path(i.keyPath), multiEntry: i.multiEntry, unique: i.unique }; }),
        records: values.map((value, i) => (store.keyPath === null ? { key: keys[i], value } : { value })),
      };
    }));
    databases.push({ name: info.name, version: db.version, stores });
    db.close();
  }
  put(JSON.stringify({ origin: location.origin, localStorage: Object.entries(localStorage).map(([name, value]) => ({ name, value })), indexedDB: databases }));
  console.log("Sign-in copied");
})(copy);`;

export function BrowserSignInsSection() {
	const client = useStore((state) => state.client);
	const [signIns, setSignIns] = useState<BrowserSignInsResult["signIns"]>([]);
	const [data, setData] = useState("");
	/*
	 * Not filled from the export: the site it comes from is rarely the one the agents
	 * open, and a sign-in filed under the deployed site never reached the dev server.
	 */
	const [target, setTarget] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (!client) return;
		let cancelled = false;
		void client
			.send<BrowserSignInsResult>({ command: "listBrowserSignIns" })
			.then((result) => {
				if (!cancelled) setSignIns(result.signIns);
			})
			.catch((cause: unknown) => {
				if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
			});
		return () => {
			cancelled = true;
		};
	}, [client]);

	const run = async (work: () => Promise<BrowserSignInsResult>): Promise<boolean> => {
		setBusy(true);
		setError(null);
		try {
			setSignIns((await work()).signIns);
			return true;
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
			return false;
		} finally {
			setBusy(false);
		}
	};

	if (!client) return null;
	const save = async (): Promise<void> => {
		const saved = await run(() =>
			client.send<BrowserSignInsResult>({ command: "saveBrowserSignIn", origin: target, data }),
		);
		if (saved) {
			setData("");
			setTarget("");
		}
	};
	const remove = (item: string): void =>
		void run(() =>
			client.send<BrowserSignInsResult>({ command: "removeBrowserSignIn", origin: item }),
		);

	return (
		<>
			<SettingsSectionHead
				title="Browser sign-ins"
				description="Agents' browsers start signed in to these sites. To add one, run the export script in the developer console of a tab where you are signed in, then paste what it copies."
				actions={
					<Button
						variant="outline"
						size="sm"
						onClick={() => void navigator.clipboard.writeText(EXPORT_SCRIPT)}
					>
						<CopyGlyph />
						Copy export script
					</Button>
				}
			/>
			{signIns.map((item) => (
				<div key={item.origin} className="settings-item">
					<span className="settings-item__main">
						<span className="settings-item__title settings-item__title--machine">
							{item.origin}
						</span>
					</span>
					<Tooltip content={`Remove ${item.origin}`} delay={200}>
						<button
							type="button"
							className="icon-btn"
							aria-label={`Remove ${item.origin}`}
							disabled={busy}
							onClick={() => remove(item.origin)}
						>
							<CloseGlyph size={14} />
						</button>
					</Tooltip>
				</div>
			))}
			<SettingsRow label="Export" stacked>
				<div className="field field--area">
					<textarea
						aria-label="Export"
						rows={3}
						spellCheck={false}
						value={data}
						disabled={busy}
						onChange={(event) => setData(event.target.value)}
					/>
				</div>
			</SettingsRow>
			<SettingsRow
				label="Save for"
				help="A Firebase sign-in from a deployed site also works on a local dev server of the same tenant."
			>
				<div className="field">
					<input
						aria-label="Save for"
						type="url"
						placeholder="http://localhost:3000"
						value={target}
						disabled={busy}
						onChange={(event) => setTarget(event.target.value)}
					/>
				</div>
				<Button
					variant="commit"
					size="sm"
					disabled={busy || !data.trim() || !target}
					onClick={() => void save()}
				>
					Save sign-in
				</Button>
			</SettingsRow>
			{error ? <p className="settings-dialog__error">{error}</p> : null}
		</>
	);
}
