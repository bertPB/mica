import type {
	McpConfigContext,
	McpImportPreviewResult,
	McpInventoryResult,
	SettingScope,
} from "@mica/protocol";
import { type FormEvent, useEffect, useRef, useState } from "react";
import type { MicaClient } from "../lib/client.ts";
import { SettingsSelect } from "./SettingsRows.tsx";
import { Button } from "./ui/button.tsx";

type Props = {
	client: MicaClient;
	context: McpConfigContext;
	scope: SettingScope;
	onAdded: (inventory: McpInventoryResult) => void;
	onClose: () => void;
};

export function McpAddServerForm({ client, context, scope, onAdded, onClose }: Props) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const alive = useRef(true);
	const nameField = useRef<HTMLInputElement>(null);
	useEffect(() => {
		alive.current = true;
		nameField.current?.focus();
		return () => {
			alive.current = false;
		};
	}, []);

	const chat = context.experience === "chat";
	async function add(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy) return;
		const data = new FormData(event.currentTarget);
		const name = String(data.get("name")).trim();
		const url = String(data.get("url")).trim();
		const bearerToken = String(data.get("bearerToken")).trim();
		if (!name) {
			setError("Enter a server name.");
			return;
		}
		if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) {
			setError("Enter an HTTP or HTTPS URL.");
			return;
		}
		setBusy(true);
		setError("");
		try {
			const preview = await client.send<McpImportPreviewResult>({
				command: "previewMcpImport",
				...context,
				scope: data.get("scope") === "project" ? "project" : "global",
				source: {
					kind: "paste",
					label: "Added in Settings",
					text: JSON.stringify({
						mcpServers: { [name]: { url, ...(bearerToken ? { bearerToken } : {}) } },
					}),
				},
			});
			if (!alive.current) return;
			if (preview.collisions.length) throw new Error("This server name is already in use.");
			const inventory = await client.send<McpInventoryResult>({
				command: "commitMcpImport",
				id: preview.id,
				previewRevision: preview.previewRevision,
			});
			if (alive.current) onAdded(inventory);
		} catch (cause) {
			if (alive.current) setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			if (alive.current) setBusy(false);
		}
	}

	return (
		<form className="settings-well settings-editor" onSubmit={(event) => void add(event)}>
			<h3 className="settings-editor__title">Add MCP server</h3>
			<div className="settings-editor__grid">
				<label className="settings-field">
					<span>Server name</span>
					<span className="field">
						<input ref={nameField} name="name" required maxLength={512} disabled={busy} />
					</span>
				</label>
				{chat ? null : (
					<div className="settings-field">
						<span>Scope</span>
						<SettingsSelect name="scope" aria-label="Scope" defaultValue={scope} disabled={busy}>
							<option value="global">Global</option>
							<option value="project">Repository</option>
						</SettingsSelect>
					</div>
				)}
				<label className="settings-field settings-field--wide">
					<span>Server URL</span>
					<span className="field settings-field__machine">
						<input
							name="url"
							type="url"
							required
							placeholder="https://example.com/mcp"
							disabled={busy}
						/>
					</span>
				</label>
				<label className="settings-field settings-field--wide">
					<span>Bearer token (optional)</span>
					<span className="field">
						<input name="bearerToken" type="password" autoComplete="off" disabled={busy} />
					</span>
				</label>
			</div>
			{error ? <p className="settings-dialog__error">{error}</p> : null}
			<div className="settings-editor__actions">
				<Button type="button" size="sm" variant="dismiss" disabled={busy} onClick={onClose}>
					Cancel
				</Button>
				<Button type="submit" size="sm" variant="commit" disabled={busy}>
					{busy ? "Adding…" : "Add server"}
				</Button>
			</div>
		</form>
	);
}
