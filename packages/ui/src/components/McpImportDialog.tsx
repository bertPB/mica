import type {
	ClientCommand,
	McpConfigContext,
	McpImportPreviewResult,
	McpInventoryResult,
	SettingScope,
} from "@mica/protocol";
import { Fragment, useEffect, useRef, useState } from "react";
import type { MicaClient } from "../lib/client.ts";
import { SettingsSelect } from "./SettingsRows.tsx";
import { Button } from "./ui/button.tsx";
import { Checkbox } from "./ui/Checkbox.tsx";
import { SegmentedControl } from "./ui/SegmentedControl.tsx";

type Props = {
	client: MicaClient;
	context: McpConfigContext;
	scope: SettingScope;
	inventory: McpInventoryResult;
	onImported: (value: McpInventoryResult) => void;
	onClose: () => void;
};
export function McpImportDialog({
	client,
	context: configContext,
	scope,
	inventory,
	onImported,
	onClose,
}: Props) {
	const [mode, setMode] = useState<"paste" | "upload" | "discovered">("paste");
	const [text, setText] = useState("");
	const [candidate, setCandidate] = useState("");
	const [selected, setSelected] = useState<string[]>([]);
	const [target, setTarget] = useState(scope);
	const [preview, setPreview] = useState<McpImportPreviewResult>();
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const alive = useRef(true);
	const context = JSON.stringify([mode, text, candidate, selected, target]);
	const latestContext = useRef(context);
	latestContext.current = context;
	useEffect(() => {
		alive.current = true;
		return () => {
			alive.current = false;
		};
	}, []);
	const source =
		mode === "discovered"
			? inventory.candidates.find((value) => value.id === candidate)
			: undefined;
	const names = source
		? source.occurrences.map((value) => value.name)
		: (() => {
				try {
					return Object.keys(JSON.parse(text).mcpServers ?? {});
				} catch {
					return [];
				}
			})();
	function updateText(value: string) {
		setText(value);
		setPreview(undefined);
	}
	async function run(commit: boolean) {
		const startedContext = context;
		setBusy(true);
		setError("");
		try {
			if (commit && preview) {
				const result = await client.send<McpInventoryResult>({
					command: "commitMcpImport",
					id: preview.id,
					previewRevision: preview.previewRevision,
				});
				if (alive.current && latestContext.current === startedContext) {
					onImported(result);
					onClose();
				}
			} else {
				let request: ClientCommand;
				if (mode === "discovered" && source)
					request = {
						command: "previewMcpImport",
						...configContext,
						scope: target,
						source: {
							kind: "discovered",
							source: {
								path: source.path,
								projectSelector: source.occurrences[0]?.projectSelector,
							},
							names: selected,
						},
					};
				else {
					const document = JSON.parse(text);
					document.mcpServers = Object.fromEntries(
						Object.entries(document.mcpServers ?? {}).filter(([name]) => selected.includes(name)),
					);
					request = {
						command: "previewMcpImport",
						...configContext,
						scope: target,
						source: {
							kind: mode === "upload" ? "upload" : "paste",
							text: JSON.stringify(document),
						},
					};
				}
				const result = await client.send<McpImportPreviewResult>(request);
				if (alive.current && latestContext.current === startedContext) setPreview(result);
			}
		} catch (cause) {
			if (alive.current && latestContext.current === startedContext) {
				setError(String(cause));
				if (commit) setPreview(undefined);
			}
		} finally {
			if (alive.current) setBusy(false);
		}
	}
	return (
		<section className="settings-well settings-editor">
			<h3 className="settings-editor__title">Import MCP servers</h3>
			<p className="settings-editor__note">
				{mode === "discovered"
					? "Discovered files stay linked. Repairs are saved only in mica."
					: "Pasted and uploaded configurations are kept as snapshots, not links to files in this browser."}
			</p>
			<div className="settings-editor__grid">
				<SegmentedControl
					options={
						[
							{ value: "paste", label: "Paste" },
							{ value: "upload", label: "Upload" },
							{ value: "discovered", label: "Discovered" },
						] as const
					}
					value={mode}
					onChange={(value) => {
						setMode(value);
						setCandidate("");
						setPreview(undefined);
						setSelected([]);
					}}
				/>
				<SettingsSelect
					aria-label="Import scope"
					value={target}
					onChange={(event) => {
						setTarget(event.target.value as SettingScope);
						setPreview(undefined);
					}}
				>
					<option value="global">Global</option>
					{configContext.experience !== "chat" ? <option value="project">Repository</option> : null}
				</SettingsSelect>
			</div>
			{mode === "discovered" ? (
				<SettingsSelect
					aria-label="Discovered source"
					value={candidate}
					onChange={(event) => {
						setCandidate(event.target.value);
						setSelected([]);
						setPreview(undefined);
					}}
				>
					<option value="">Choose a source</option>
					{inventory.candidates.map((value) => (
						<option key={value.id} value={value.id}>
							{value.label} ({value.path})
						</option>
					))}
				</SettingsSelect>
			) : (
				<>
					{mode === "upload" ? (
						<input
							type="file"
							accept=".json,application/json"
							onChange={(event) => {
								const file = event.target.files?.[0];
								if (file)
									void file
										.text()
										.then(updateText)
										.catch((cause) => setError(String(cause)));
							}}
						/>
					) : null}
					<span className="field field--area settings-field__machine">
						<textarea
							aria-label="MCP JSON"
							rows={5}
							placeholder={'{"mcpServers": {...}}'}
							value={text}
							onChange={(event) => updateText(event.target.value)}
						/>
					</span>
				</>
			)}
			{names.length ? (
				<div className="settings-checks">
					{names.map((name) => (
						<Checkbox
							key={name}
							label={name}
							checked={selected.includes(name)}
							onChange={(event) => {
								setSelected(
									event.target.checked
										? [...selected, name]
										: selected.filter((value) => value !== name),
								);
								setPreview(undefined);
							}}
						/>
					))}
				</div>
			) : null}
			{preview ? (
				<>
					<dl className="settings-facts">
						<dt>Saves to</dt>
						<dd>
							<code>{preview.destinationPath}</code>
						</dd>
						{preview.collisions.length ? (
							<>
								<dt>Already defined, not replaced</dt>
								<dd>{preview.collisions.join(", ")}</dd>
							</>
						) : null}
						{preview.resultingPrecedence.map((value) => (
							<Fragment key={value.name}>
								<dt>{value.name}</dt>
								<dd>
									{value.wins
										? "Imported definition wins"
										: `Shadowed by ${value.shadowedBy?.path}`}
								</dd>
							</Fragment>
						))}
					</dl>
					<pre className="settings-editor__code">
						{JSON.stringify(
							preview.entries,
							(_key, value) =>
								value && typeof value === "object" && value.present === true ? "set" : value,
							2,
						)}
					</pre>
				</>
			) : null}
			{error ? (
				<p className="settings-dialog__error">{error} Refresh the preview before retrying.</p>
			) : null}
			<div className="settings-editor__actions">
				<Button size="sm" variant="dismiss" onClick={onClose}>
					Cancel import
				</Button>
				<Button
					size="sm"
					variant={!preview && selected.length ? "commit" : "outline"}
					disabled={busy || !selected.length}
					onClick={() => void run(false)}
				>
					Preview
				</Button>
				{preview ? (
					<Button size="sm" variant="commit" disabled={busy} onClick={() => void run(true)}>
						Import {Object.keys(preview.entries).length}{" "}
						{Object.keys(preview.entries).length === 1 ? "server" : "servers"}
					</Button>
				) : null}
			</div>
		</section>
	);
}
