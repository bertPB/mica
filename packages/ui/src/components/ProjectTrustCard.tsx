import type { ProjectTrustPart, ProjectTrustQuestion } from "@mica/protocol";
import { clsx } from "clsx";
import { useState } from "react";
import { Button } from "./ui/button.tsx";

const LABELS: Record<ProjectTrustPart["kind"], string> = {
	extensions: "Extensions",
	packages: "Packages",
	mcpServers: "MCP servers",
	plugins: "Plugins",
	agents: "Agents",
	workflows: "Workflows",
	skills: "Skills",
	prompts: "Prompts",
	settings: "Settings",
};

/** Unlike an approval, the agent does not wait for this one. */
export function ProjectTrustCard({
	question,
	onDecide,
}: {
	question: ProjectTrustQuestion;
	onDecide: (trusted: boolean) => Promise<void>;
}) {
	const [submitted, setSubmitted] = useState(false);
	const decide = (trusted: boolean) => {
		setSubmitted(true);
		void onDecide(trusted).finally(() => setSubmitted(false));
	};

	return (
		<section className={clsx("approval-card", submitted && "approval-card--submitted")}>
			<div className="approval-card__head">
				<span className="approval-card__title">Trust this repository?</span>
			</div>
			<p className="approval-card__reference">{question.repository}</p>
			{question.parts.length > 0 ? (
				<>
					<dl className="trust-parts">
						{question.parts.map(({ kind, items, more }) => (
							<div key={kind}>
								<dt>{LABELS[kind]}</dt>
								<dd>
									{items.map(({ name, runs }, index) => (
										// biome-ignore lint/suspicious/noArrayIndexKey: two folders can hold the same name
										<span key={`${name}:${index}`}>
											{name}
											{runs ? <span className="trust-parts__runs"> {runs}</span> : null}
										</span>
									))}
									{more ? <span className="trust-parts__runs">{more} more</span> : null}
								</dd>
							</div>
						))}
					</dl>
					<p className="approval-card__unavailable">
						This loads only if you trust it. Extensions and MCP servers can run any code on the
						server.
					</p>
				</>
			) : null}
			<div className="approval-card__actions">
				<Button size="sm" variant="commit" onClick={() => decide(true)} disabled={submitted}>
					Trust repository
				</Button>
				<Button size="sm" variant="outline" onClick={() => decide(false)} disabled={submitted}>
					Don’t trust
				</Button>
			</div>
		</section>
	);
}
