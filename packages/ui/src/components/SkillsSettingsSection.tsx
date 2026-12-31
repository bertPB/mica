import type {
	SettingScope,
	SkillFile,
	SkillInfo,
	SkillListResult,
	SkillSaveResult,
} from "@mica/protocol";
import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useStore } from "../store.ts";
import { AddInlineGlyph, CaretDownGlyph, CaretRightGlyph } from "./icons.tsx";
import { SettingsSectionHead } from "./SettingsRows.tsx";
import { Button } from "./ui/button.tsx";
import { useConfirm } from "./ui/ConfirmDialog.tsx";

const SOURCE_LABEL: Record<SkillInfo["source"], string> = {
	local: "Local",
	configured: "Configured path",
	package: "Pi package",
	marketplace: "Claude Marketplace",
};
const TEMPLATE = '---\ndescription: ""\n---\n\n';
const NAME_PATTERN = "[a-z0-9]+(?:-[a-z0-9]+)*";

type Draft = { content: string } & (
	| { type: "create"; name: string }
	| { type: "edit"; skill: SkillInfo; original: SkillFile }
);

export function filterSkills(
	skills: readonly SkillInfo[],
	scope: SettingScope,
	query: string,
): SkillInfo[] {
	const needle = query.trim().toLowerCase();
	return skills.filter(
		(skill) =>
			skill.scope === scope &&
			[skill.name, skill.description, skill.path, SOURCE_LABEL[skill.source]].some((value) =>
				value?.toLowerCase().includes(needle),
			),
	);
}

type Props = {
	cwd: string | null;
	/** Chat keeps its own skills, which the server stores in Chat's project scope. */
	chat?: boolean;
	scope: SettingScope;
	query: string;
	onDirtyChange?: (dirty: boolean) => void;
	onClearQuery?: () => void;
};

export function SkillsSettingsSection({
	cwd,
	chat = false,
	scope,
	query,
	onDirtyChange,
	onClearQuery,
}: Props) {
	const client = useStore((state) => state.client);
	const sendPrompt = useStore((state) => state.sendPrompt);
	const reloadSessionId = useStore(
		(state) =>
			state.sessions.find(
				(session) =>
					session.id === state.selectedSessionId &&
					(chat ? session.experience === "chat" : cwd !== null && session.cwd === cwd),
			)?.id,
	);
	const location = useMemo(
		() => (chat ? { experience: "chat" as const } : cwd ? { cwd } : {}),
		[chat, cwd],
	);
	const [inventory, setInventory] = useState<SkillListResult | null>(null);
	const [selectedPath, setSelectedPath] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [status, setStatus] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [draft, setDraft] = useState<Draft | null>(null);
	const markdownId = useId();
	const dirty =
		draft?.type === "create"
			? draft.name !== "" || draft.content !== TEMPLATE
			: draft?.type === "edit" && draft.content !== draft.original.content;
	const nameField = useRef<HTMLInputElement>(null);
	const markdownField = useRef<HTMLTextAreaElement>(null);
	const editorType = draft?.type;
	const generation = useRef(0);
	const [ask, confirmation] = useConfirm();

	const load = useCallback(
		async (sessionId?: string, refreshed = false) => {
			const request = ++generation.current;
			setError(null);
			if (!client) {
				setInventory(null);
				setBusy(false);
				setStatus("Connect to load skills.");
				return;
			}
			setBusy(true);
			setStatus(sessionId ? "Reloading session skills…" : "Loading skills…");
			try {
				if (sessionId) await sendPrompt("/reload", [], sessionId);
				if (request !== generation.current) return;
				const result = await client.send<SkillListResult>({
					command: "listSkillsForDirectory",
					...location,
				});
				if (request !== generation.current) return;
				setInventory(result);
				setStatus(
					sessionId
						? "Session skills reloaded. List refreshed."
						: refreshed
							? "Skill list refreshed. Runtime reload not requested."
							: "",
				);
			} catch (cause) {
				if (request !== generation.current) return;
				setStatus("");
				setError(cause instanceof Error ? cause.message : "Could not load skills.");
			} finally {
				if (request === generation.current) setBusy(false);
			}
		},
		[client, location, sendPrompt],
	);

	useEffect(() => {
		setInventory(null);
		setDraft(null);
		setSelectedPath(null);
		void load();
		return () => {
			generation.current++;
		};
	}, [load]);

	const directory = inventory?.directories?.[scope];
	const shown = useMemo(
		() => filterSkills(inventory?.skills ?? [], scope, query),
		[inventory, scope, query],
	);
	const selected = shown.find((skill) => skill.path === selectedPath) ?? shown[0];
	useEffect(() => {
		onDirtyChange?.(dirty);
		return () => onDirtyChange?.(false);
	}, [onDirtyChange, dirty]);
	useEffect(() => {
		if (editorType === "create") nameField.current?.focus();
		if (editorType === "edit") markdownField.current?.focus();
	}, [editorType]);

	const openEditor = async (skill: SkillInfo) => {
		if (!client) return;
		const request = ++generation.current;
		setBusy(true);
		setError(null);
		setStatus("");
		try {
			const file = await client.send<SkillFile>({
				command: "readSkillForDirectory",
				...location,
				scope,
				path: skill.path,
			});
			if (request === generation.current) {
				setDraft({ type: "edit", skill, original: file, content: file.content });
			}
		} catch (cause) {
			if (request === generation.current) {
				setError(cause instanceof Error ? cause.message : "Could not open skill.");
			}
		} finally {
			if (request === generation.current) setBusy(false);
		}
	};

	const save = async () => {
		if (!client || !draft || busy) return;
		const request = ++generation.current;
		setBusy(true);
		setError(null);
		try {
			const result = await client.send<SkillSaveResult>({
				command: "saveSkillForDirectory",
				...location,
				scope,
				content: draft.content,
				target:
					draft.type === "create"
						? { type: "create", name: draft.name }
						: { type: "edit", path: draft.skill.path, revision: draft.original.revision },
			});
			if (request !== generation.current) return;
			setDraft(null);
			setSelectedPath(result.path);
			onClearQuery?.();
			if (result.inventory) {
				setInventory(result.inventory);
				const entry = result.inventory.skills.find((skill) => skill.path === result.path);
				if (!entry) setStatus(`Saved to ${result.path}, but Pi did not discover the skill.`);
				else if (!entry.editable || entry.scope !== scope)
					setStatus(`Saved to ${result.path}, but it is read-only in this scope.`);
			} else {
				setError(`Saved to ${result.path}, but the skill list could not be refreshed.`);
			}
		} catch (cause) {
			if (request === generation.current) {
				setError(cause instanceof Error ? cause.message : "Could not save skill.");
			}
		} finally {
			if (request === generation.current) setBusy(false);
		}
	};

	if (draft) {
		const separator =
			directory?.startsWith("\\\\") || /^[A-Za-z]:\\/.test(directory ?? "") ? "\\" : "/";
		const path =
			draft.type === "edit"
				? draft.skill.path
				: [directory, draft.name || "<name>", "SKILL.md"].join(separator);
		return (
			<form
				className="settings-dialog__skills settings-editor"
				onSubmit={(event) => {
					event.preventDefault();
					void save();
				}}
			>
				<SettingsSectionHead
					title={draft.type === "create" ? "New skill" : `Edit ${draft.skill.name}`}
					description={<code>{path}</code>}
				/>
				{draft.type === "create" ? (
					<label className="settings-field">
						<span>Name</span>
						<span className="field settings-field__machine">
							<input
								ref={nameField}
								value={draft.name}
								onChange={(event) => setDraft({ ...draft, name: event.target.value })}
								placeholder="my-skill"
								title="Lowercase letters, digits, and single hyphens between words"
								pattern={NAME_PATTERN}
								maxLength={64}
								spellCheck={false}
								disabled={busy}
								required
							/>
						</span>
					</label>
				) : null}
				<div className="settings-field">
					<label htmlFor={markdownId}>Markdown</label>
					<span className="field field--area settings-field__machine">
						<textarea
							id={markdownId}
							ref={markdownField}
							rows={12}
							value={draft.content}
							onChange={(event) => setDraft({ ...draft, content: event.target.value })}
							spellCheck={false}
							disabled={busy}
							required
						/>
					</span>
				</div>
				{error ? <p className="settings-dialog__error">{error}</p> : null}
				{confirmation}
				<div className="settings-editor__actions">
					<Button
						type="button"
						size="sm"
						variant="dismiss"
						disabled={busy}
						onClick={async () => {
							if (
								dirty &&
								!(await ask({ title: "Discard unsaved skill edits?", action: "Discard" }))
							)
								return;
							setDraft(null);
							setError(null);
						}}
					>
						Cancel
					</Button>
					<Button type="submit" size="sm" variant="commit" disabled={busy || !dirty}>
						{busy ? "Saving…" : "Save skill"}
					</Button>
				</div>
			</form>
		);
	}

	return (
		<section className="settings-dialog__skills">
			<SettingsSectionHead
				title="Skills"
				description={
					directory ? (
						<>
							New skills go in <code>{directory}</code>
						</>
					) : undefined
				}
				actions={
					scope === "global" || cwd || chat ? (
						<>
							<Button
								size="sm"
								variant="dismiss"
								disabled={busy || !client}
								onClick={() => void load(reloadSessionId, true)}
							>
								{reloadSessionId ? "Reload skills" : "Refresh skills"}
							</Button>
							<Button
								size="sm"
								disabled={busy || !directory}
								onClick={() => {
									setError(null);
									setStatus("");
									setDraft({ type: "create", name: "", content: TEMPLATE });
								}}
							>
								<AddInlineGlyph />
								New skill
							</Button>
						</>
					) : undefined
				}
			/>
			<p className="settings-dialog__skills-status">{status}</p>
			{error ? <p className="settings-dialog__error">{error}</p> : null}
			{client && scope === "project" && !cwd && !chat ? (
				<p className="settings-dialog__empty">Choose a repository to manage its skills.</p>
			) : null}
			{!busy && !error && inventory && (scope === "global" || cwd || chat) && shown.length === 0 ? (
				<p className="settings-dialog__empty">
					{query.trim()
						? "Nothing matches."
						: `No ${chat ? "Chat" : scope === "project" ? "repository" : scope} skills found.`}
				</p>
			) : null}
			{shown.map((skill) => {
				const expanded = selected?.path === skill.path;
				return (
					<Fragment key={skill.path}>
						<button
							type="button"
							className="settings-item settings-item--button"
							aria-pressed={expanded}
							onClick={() => setSelectedPath(skill.path)}
						>
							<span className="settings-item__main">
								<span className="settings-item__title settings-item__title--machine">
									{skill.name}
								</span>
								<span className="settings-item__sub">{skill.description}</span>
							</span>
							<span className="settings-item__side">
								<span className="settings-badge">{SOURCE_LABEL[skill.source]}</span>
								{expanded ? <CaretDownGlyph size={14} /> : <CaretRightGlyph size={14} />}
							</span>
						</button>
						{expanded ? (
							<div className="settings-well">
								<dl className="settings-facts">
									<div>
										<dt>File</dt>
										<dd>
											<code>{skill.path}</code>
										</dd>
									</div>
									<div>
										<dt>Invocation</dt>
										<dd>
											<code>/skill:{skill.name}</code>
											{skill.disableModelInvocation ? <span>Manual only</span> : null}
										</dd>
									</div>
								</dl>
								{skill.editable ? (
									<Button
										type="button"
										size="sm"
										disabled={busy}
										onClick={() => void openEditor(skill)}
									>
										Edit skill
									</Button>
								) : (
									<span className="settings-badge">Read-only</span>
								)}
							</div>
						) : null}
					</Fragment>
				);
			})}
		</section>
	);
}
