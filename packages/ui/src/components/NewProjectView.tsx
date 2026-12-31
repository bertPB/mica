import type { Project, ProjectFolder, SessionExperience } from "@mica/protocol";
import { useRef, useState } from "react";
import { createChatProject, createProject, uploadProjectFile } from "../lib/project-actions.ts";
import { FoldersField } from "./FoldersField.tsx";
import { DismissGlyph, FileGlyph, StageGlyph } from "./icons.tsx";
import { Button } from "./ui/button.tsx";

export function NewProjectView({
	experience,
	initialRepository,
	onCreated,
}: {
	experience: SessionExperience;
	initialRepository: string | undefined;
	onCreated: (project: Project) => void;
}) {
	const chat = experience === "chat";
	const [name, setName] = useState("");
	const [instructions, setInstructions] = useState("");
	const [repositories, setRepositories] = useState<ProjectFolder[]>(
		initialRepository ? [initialRepository] : [],
	);
	const [files, setFiles] = useState<File[]>([]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [created, setCreated] = useState<Project | null>(null);
	const fileInputRef = useRef<HTMLInputElement>(null);

	const submit = async (): Promise<void> => {
		setBusy(true);
		setError(null);
		let project = created;
		try {
			project ??= await (chat
				? createChatProject({ name, instructions })
				: createProject({ name, instructions, repositories }));
			setCreated(project);
			for (const file of files) {
				await uploadProjectFile(project.id, file, true);
				setFiles((current) => current.filter((item) => item !== file));
			}
			onCreated(project);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	};

	return (
		<form
			className="new-project"
			onSubmit={(event) => {
				event.preventDefault();
				void submit();
			}}
		>
			<div className="new-project__content">
				<fieldset className="project-form" disabled={busy || created !== null}>
					<label className="project-form__field">
						<span className="project-form__label">Name</span>
						<span className="field">
							<input
								value={name}
								maxLength={80}
								autoFocus
								onChange={(event) => setName(event.target.value)}
							/>
						</span>
					</label>
					<label className="project-form__field">
						<span className="project-form__label">
							Instructions for every {chat ? "chat" : "thread"}
						</span>
						<span className="field field--area">
							<textarea
								rows={6}
								value={instructions}
								placeholder={
									chat
										? "Goal, background, how answers should be written"
										: "Goal, branch to start from, how to check the work, what needs your approval"
								}
								onChange={(event) => setInstructions(event.target.value)}
							/>
						</span>
					</label>
					{chat ? null : <FoldersField value={repositories} onChange={setRepositories} />}
				</fieldset>
				<div className="project-form__field">
					<span className="project-form__label">Files</span>
					<div className="project-form__list">
						{files.map((file) => (
							<div key={file.name} className="project-form__item">
								<FileGlyph />
								<span className="project-form__item-name">{file.name}</span>
								<button
									type="button"
									className="icon-btn icon-btn--row"
									aria-label={`Remove ${file.name}`}
									disabled={busy}
									onClick={() => setFiles(files.filter((item) => item !== file))}
								>
									<DismissGlyph />
								</button>
							</div>
						))}
						<button
							type="button"
							className="project-form__item project-form__add"
							disabled={busy}
							onClick={() => fileInputRef.current?.click()}
						>
							<StageGlyph />
							Add files
						</button>
					</div>
					<input
						ref={fileInputRef}
						type="file"
						multiple
						hidden
						onChange={(event) => {
							const added = [...(event.target.files ?? [])];
							event.target.value = "";
							setFiles((current) => [
								...current.filter((item) => !added.some((file) => file.name === item.name)),
								...added,
							]);
						}}
					/>
				</div>
				{error ? (
					<p className="project-form__error">
						{created && files[0] ? `Could not add ${files[0].name}: ${error}` : error}
					</p>
				) : null}
				<div>
					<Button
						type="submit"
						variant="commit"
						disabled={busy || !name.trim() || (!chat && repositories.length === 0)}
					>
						{created ? "Open project" : "Create project"}
					</Button>
				</div>
			</div>
		</form>
	);
}
