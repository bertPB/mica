import { expect, test } from "bun:test";
import type { Project, SessionSummary } from "@mica/protocol";
import { placeFacet, placeKind, projectPlace } from "./places.ts";
import { repositoryOf } from "./sessions.ts";

const at = (repoRoot: string, createdAt: number): SessionSummary => ({
	id: `${repoRoot}-${createdAt}`,
	path: "",
	cwd: repoRoot,
	createdAt,
	modifiedAt: createdAt,
	messageCount: 1,
	sizeBytes: 1,
});

test("a project, a repository and a PC are told apart by their keys", () => {
	const onPc = { ...at("/a", 1), target: { deviceId: "desk", deviceName: "Desk" } };
	expect(placeKind(projectPlace({ id: "p1", name: "One" } as Project).key)).toBe("project");
	expect(placeKind(repositoryOf(at("/a", 1)).key)).toBe("folder");
	expect(placeKind(repositoryOf(onPc).key)).toBe("pc");
});

test("the first four repositories get four colours, and a new one leaves them alone", () => {
	const sessions = [at("/d", 4), at("/a", 1), at("/c", 3), at("/b", 2), at("/a", 9)];
	const keys = ["/a", "/b", "/c", "/d"];
	const colours = keys.map((key) => placeFacet({ sessions, projects: [] }, key));
	expect(new Set(colours).size).toBe(4);

	const later = [at("/new", 10), ...sessions];
	expect(keys.map((key) => placeFacet({ sessions: later, projects: [] }, key))).toEqual(colours);
});
