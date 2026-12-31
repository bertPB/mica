import { useState } from "react";
import type { WebDetails, WebSource } from "../lib/web-output.ts";
import { Markdown } from "./Markdown.tsx";

/**
 * How many pages a search shows before the rest go behind a line.
 *
 * Eight is what omp settled on. Enough that the answer's own citations are all
 * visible for a normal query, few enough that a twenty-source call does not push
 * the reply it belongs to off the screen.
 */
const COLLAPSED_SOURCES = 8;

/**
 * One page, as its title over its address.
 *
 * A real anchor rather than a click handler: middle click, copy link, and open in a
 * new tab are all things a person expects from a search result and none of them
 * survive an `onClick`. `noreferrer` because the page an agent found is not somewhere
 * this app should introduce itself.
 */
function SourceRow({ source }: { source: WebSource }) {
	return (
		<li className="web-result__source">
			<a
				href={source.url}
				target="_blank"
				rel="noreferrer"
				className="web-result__source-link"
				title={source.url}
			>
				{source.title}
			</a>
			<span className="web-result__source-host">{source.host}</span>
		</li>
	);
}

function SourceList({ sources }: { sources: readonly WebSource[] }) {
	const [showAll, setShowAll] = useState(false);
	const hidden = sources.length - COLLAPSED_SOURCES;
	const shown = showAll || hidden <= 0 ? sources : sources.slice(0, COLLAPSED_SOURCES);

	return (
		<>
			<ul className="web-result__sources">
				{shown.map((source) => (
					<SourceRow key={source.url} source={source} />
				))}
			</ul>
			{hidden > 0 && !showAll ? (
				<button
					type="button"
					className="web-result__more"
					aria-expanded={false}
					onClick={() => setShowAll(true)}
				>
					{hidden} more {hidden === 1 ? "source" : "sources"}
				</button>
			) : null}
		</>
	);
}

/**
 * What a search or a fetch found, as pages rather than as prose.
 *
 * The written answer stays, because it is what the reader came for. Its own trailing
 * list of sources does not, because that list is these links, and printing both puts
 * every address on the page twice.
 */
export function WebResult({ details }: { details: WebDetails }) {
	if (details.kind === "fetch") {
		return (
			<div className="web-result">
				<SourceList sources={details.sources} />
			</div>
		);
	}

	/*
	 * A single query needs no heading: the row above already shows it. Several do,
	 * because otherwise the sources of one run into the sources of the next, and a
	 * batch of queries is the case this tool is built for.
	 */
	const labelled = details.queries.length > 1;

	return (
		<div className="web-result">
			{details.answer ? (
				<div className="web-result__answer font-prose">
					<Markdown text={details.answer} />
				</div>
			) : null}
			{details.queries.map((query) => (
				<div key={query.query} className="web-result__query">
					{labelled ? (
						<p className="web-result__query-head">
							<span className="web-result__query-text">{query.query}</span>
							{query.provider ? (
								<span className="web-result__provider">{query.provider}</span>
							) : null}
						</p>
					) : null}
					{query.sources.length > 0 ? (
						<SourceList sources={query.sources} />
					) : (
						<p className="web-result__empty">No sources</p>
					)}
				</div>
			))}
		</div>
	);
}
