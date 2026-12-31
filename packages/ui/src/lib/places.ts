import type { Project, SessionSummary } from "@mica/protocol";
import { projectOf } from "./projects.ts";
import { repositoryOf } from "./sessions.ts";

/** What a session belongs to: a project, a repository or a PC. Its key picks its mark. */
export type Place = { key: string; name: string };

/** A repository's key is the path of its folder, and the others say what they are. */
export function placeKind(key: string): "project" | "pc" | "folder" {
	if (key.startsWith("project:")) return "project";
	return key.startsWith("pc:") ? "pc" : "folder";
}

export const projectPlace = (project: Project): Place => ({
	key: `project:${project.id}`,
	name: project.name,
});

/** A chat outside a project belongs to nothing. */
export function placeOf(session: SessionSummary, projects: readonly Project[]): Place | undefined {
	const project = projectOf(projects, session.id)?.project;
	if (project) return projectPlace(project);
	if (session.experience === "chat") return undefined;
	const { key, label } = repositoryOf(session);
	return { key, name: label };
}

/* Straw is left out: it means something waits on the user. */
const PLACE_FACETS = ["copper", "rose", "teal", "indigo"] as const;

export type PlaceFacet = (typeof PLACE_FACETS)[number];

type PlaceSource = { sessions: readonly SessionSummary[]; projects: readonly Project[] };

let held: (PlaceSource & { facets: Map<string, PlaceFacet> }) | undefined;

/**
 * The facet a place's mark is coloured with.
 *
 * Handed out in the order places first appeared, so four repositories get four colours and a
 * new one never recolours the ones before it.
 */
export function placeFacet({ sessions, projects }: PlaceSource, key: string): PlaceFacet {
	if (held?.sessions !== sessions || held.projects !== projects) {
		const since = new Map<string, number>();
		const seen = (place: string, at: number) =>
			since.set(place, Math.min(at, since.get(place) ?? at));
		for (const project of projects) seen(projectPlace(project).key, project.createdAt);
		for (const session of sessions)
			if (session.experience !== "chat") seen(repositoryOf(session).key, session.createdAt);
		const ordered = [...since].sort(([a, from], [b, to]) => from - to || (a < b ? -1 : 1));
		held = {
			sessions,
			projects,
			facets: new Map(
				ordered.map(([place], index) => [
					place,
					PLACE_FACETS[index % PLACE_FACETS.length] ?? PLACE_FACETS[0],
				]),
			),
		};
	}
	return held.facets.get(key) ?? PLACE_FACETS[0];
}
