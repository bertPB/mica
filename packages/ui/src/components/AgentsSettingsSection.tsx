import type {
	AgentDefinition,
	AgentDefinitionInput,
	AgentListResult,
	ModelInfo,
	SettingScope,
	ThinkingLevel,
} from "@mica/protocol";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useStore } from "../store.ts";
import { AddInlineGlyph, CaretRightGlyph } from "./icons.tsx";
import { SettingsSectionHead, SettingsSelect } from "./SettingsRows.tsx";
import { Button } from "./ui/button.tsx";
import { Checkbox } from "./ui/Checkbox.tsx";
import { useConfirm } from "./ui/ConfirmDialog.tsx";

const TOOL_NAMES = ["read", "bash", "grep", "find", "ls", "edit", "write"];
const THINKING_LEVELS: Array<ThinkingLevel | ""> = ["", "low", "medium", "high", "xhigh", "max"];

function blankAgent(): AgentDefinitionInput {
	return { name: "new-agent", tools: ["read", "grep"], prompt: "", enabled: true };
}

type Props = {
	cwd: string | null;
	scope: SettingScope;
	models: readonly ModelInfo[];
};

export function AgentsSettingsSection({ cwd, scope, models }: Props) {
	const client = useStore((state) => state.client);
	const [agents, setAgents] = useState<AgentDefinition[]>([]);
	const [selected, setSelected] = useState<string | null>(null);
	const [draft, setDraft] = useState<AgentDefinitionInput | null>(null);
	const [previousName, setPreviousName] = useState<string | undefined>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [ask, confirmation] = useConfirm();

	const load = useCallback(async () => {
		if (!client || !cwd) return;
		setError(null);
		try {
			const result = await client.send<AgentListResult>({
				command: "listAgentsForDirectory",
				cwd,
				scope,
			});
			setAgents(result.agents);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : "Could not load agents.");
		}
	}, [client, cwd, scope]);

	useEffect(() => {
		setSelected(null);
		setDraft(null);
		setPreviousName(undefined);
		void load();
	}, [load]);

	const modelOptions = useMemo(
		() => [...new Set(models.map((model) => `${model.provider}/${model.id}`))].sort(),
		[models],
	);

	const edit = (agent: AgentDefinition) => {
		if (agent.builtIn) return;
		setSelected(agent.name);
		setPreviousName(agent.name);
		setDraft({
			name: agent.name,
			...(agent.displayName ? { displayName: agent.displayName } : {}),
			...(agent.description ? { description: agent.description } : {}),
			...(agent.model ? { model: agent.model } : {}),
			...(agent.thinking ? { thinking: agent.thinking } : {}),
			tools: agent.tools,
			prompt: agent.prompt,
			enabled: agent.enabled,
		});
	};

	const save = async () => {
		if (!client || !cwd || !draft) return;
		setBusy(true);
		setError(null);
		try {
			const result = await client.send<AgentListResult>({
				command: "saveAgentForDirectory",
				cwd,
				scope,
				...(previousName ? { previousName } : {}),
				agent: draft,
			});
			setAgents(result.agents);
			setSelected(draft.name);
			setPreviousName(draft.name);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : "Could not save agent.");
		} finally {
			setBusy(false);
		}
	};

	const remove = async () => {
		if (!client || !cwd || !previousName) return;
		if (!(await ask({ title: `Delete ${previousName}?`, action: "Delete" }))) return;
		setBusy(true);
		setError(null);
		try {
			const result = await client.send<AgentListResult>({
				command: "deleteAgentForDirectory",
				cwd,
				scope,
				name: previousName,
			});
			setAgents(result.agents);
			setSelected(null);
			setDraft(null);
			setPreviousName(undefined);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : "Could not delete agent.");
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="settings-dialog__agents">
			<SettingsSectionHead
				title="Subagents"
				actions={
					<Button
						size="sm"
						onClick={() => {
							setSelected("new-agent");
							setPreviousName(undefined);
							setDraft(blankAgent());
						}}
					>
						<AddInlineGlyph />
						New subagent
					</Button>
				}
			/>
			{error ? <p className="settings-dialog__error">{error}</p> : null}
			{agents.length === 0 && !error ? (
				<p className="settings-dialog__empty">No {scope} subagents.</p>
			) : null}
			{agents.map((agent) => (
				<button
					type="button"
					key={`${agent.builtIn ? "builtin" : agent.path}:${agent.name}`}
					className="settings-item settings-item--button"
					aria-pressed={selected === agent.name}
					onClick={() => edit(agent)}
					disabled={agent.builtIn}
				>
					<span className="settings-item__main">
						<span className="settings-item__title">{agent.displayName ?? agent.name}</span>
						{agent.model ? (
							<span className="settings-item__sub settings-item__sub--machine">{agent.model}</span>
						) : null}
					</span>
					<span className="settings-item__side">
						{agent.thinking ? <span>{agent.thinking} effort</span> : null}
						<span>{agent.tools.includes("*") ? "All tools" : `${agent.tools.length} tools`}</span>
						{agent.builtIn ? null : <CaretRightGlyph size={14} />}
					</span>
				</button>
			))}

			{draft ? (
				<section className="settings-editor settings-editor--nested">
					<header className="settings-editor__head">
						<h3>{draft.displayName || draft.name}</h3>
						<code>
							{scope === "global" ? "agents/" : ".pi/agents/"}
							{draft.name}.md
						</code>
					</header>
					<div className="settings-editor__grid">
						<label className="settings-field">
							<span>Name</span>
							<span className="field settings-field__machine">
								<input
									value={draft.name}
									onChange={(event) => setDraft({ ...draft, name: event.target.value })}
								/>
							</span>
						</label>
						<label className="settings-field">
							<span>Display name</span>
							<span className="field">
								<input
									value={draft.displayName ?? ""}
									onChange={(event) => setDraft({ ...draft, displayName: event.target.value })}
								/>
							</span>
						</label>
						<label className="settings-field settings-field--wide">
							<span>Description</span>
							<span className="field">
								<input
									value={draft.description ?? ""}
									onChange={(event) => setDraft({ ...draft, description: event.target.value })}
								/>
							</span>
						</label>
						<div className="settings-field">
							<span>Model</span>
							<SettingsSelect
								className="settings-field__machine"
								aria-label="Model"
								value={draft.model ?? ""}
								onChange={(event) => setDraft({ ...draft, model: event.target.value || undefined })}
							>
								<option value="">inherit</option>
								{draft.model && !modelOptions.includes(draft.model) ? (
									<option value={draft.model}>{draft.model}</option>
								) : null}
								{modelOptions.map((value) => (
									<option key={value} value={value}>
										{value}
									</option>
								))}
							</SettingsSelect>
						</div>
						<div className="settings-field">
							<span>Thinking</span>
							<SettingsSelect
								aria-label="Thinking"
								value={draft.thinking ?? ""}
								onChange={(event) =>
									setDraft({
										...draft,
										thinking: (event.target.value || undefined) as ThinkingLevel | undefined,
									})
								}
							>
								{THINKING_LEVELS.map((value) => (
									<option key={value || "inherit"} value={value}>
										{value || "inherit"}
									</option>
								))}
							</SettingsSelect>
						</div>
						<div className="settings-field settings-field--wide">
							<span>Tools</span>
							<div className="settings-checks">
								{TOOL_NAMES.map((tool) => (
									<Checkbox
										key={tool}
										label={tool}
										checked={draft.tools.includes(tool)}
										onChange={(event) =>
											setDraft({
												...draft,
												tools: event.target.checked
													? [...draft.tools.filter((item) => item !== "*"), tool]
													: draft.tools.filter((item) => item !== tool),
											})
										}
									/>
								))}
							</div>
						</div>
						<label className="settings-field settings-field--wide">
							<span>Prompt</span>
							<span className="field field--area">
								<textarea
									rows={6}
									value={draft.prompt}
									onChange={(event) => setDraft({ ...draft, prompt: event.target.value })}
								/>
							</span>
						</label>
					</div>
					{confirmation}
					<footer className="settings-editor__actions">
						{previousName ? (
							<Button size="sm" variant="destroy" disabled={busy} onClick={() => void remove()}>
								Delete
							</Button>
						) : null}
						<Button
							size="sm"
							variant="dismiss"
							disabled={busy}
							onClick={() => {
								setSelected(null);
								setDraft(null);
							}}
						>
							Cancel
						</Button>
						<Button
							size="sm"
							variant="commit"
							disabled={busy || draft.name.trim().length === 0}
							onClick={() => void save()}
						>
							{previousName ? "Save" : "Create"}
						</Button>
					</footer>
				</section>
			) : null}
		</div>
	);
}
