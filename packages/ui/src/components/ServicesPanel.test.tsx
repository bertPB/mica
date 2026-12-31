import { afterEach, describe, expect, test } from "bun:test";
import type { ServiceInfo, SessionSummary } from "@mica/protocol";
import type { ReactElement } from "react";
import { renderToStaticMarkup as renderStatic } from "react-dom/server";
import { useServicesStore } from "../lib/services-store.ts";
import { useStore } from "../store.ts";
import { ServiceCard } from "./ServiceCard.tsx";
import { ServicesPanel } from "./ServicesPanel.tsx";

const now = Date.now();
const service = (overrides: Partial<ServiceInfo>): ServiceInfo => ({
	id: "web",
	kind: "service",
	projectId: "p1",
	sessionId: "s1",
	name: "web",
	command: "bun run dev",
	cwd: "/work",
	status: "running",
	ports: [3000],
	output: "",
	truncated: false,
	startedAt: now - 60_000,
	...overrides,
});
const session = (id: string, title: string) =>
	({
		id,
		title,
		cwd: "/work",
		path: `/s/${id}.jsonl`,
		createdAt: 0,
		modifiedAt: 0,
	}) as SessionSummary;

/* Zustand's server snapshot is a store's initial state, so render with the current one in its place. */
function renderToStaticMarkup(element: ReactElement): string {
	const stores = [useServicesStore, useStore] as const;
	const saved = stores.map((store) => ({ ...store.getInitialState() }));
	for (const store of stores) Object.assign(store.getInitialState(), store.getState());
	try {
		return renderStatic(element);
	} finally {
		for (const [index, store] of stores.entries())
			Object.assign(store.getInitialState(), saved[index]);
	}
}

afterEach(() => {
	useServicesStore.setState({ services: {}, projects: {}, selectedId: null });
	useStore.setState({ sessions: [], serviceDefinitions: {} });
});

function seed(services: ServiceInfo[]) {
	useServicesStore.setState({
		services: Object.fromEntries(services.map((entry) => [entry.id, entry])),
		projects: { s1: "p1" },
	});
	useStore.setState({ sessions: [session("s1", "Inbox rules UI"), session("s2", "Migration")] });
}

describe("Services pane", () => {
	test("groups the project's work and links rows another session owns", () => {
		seed([
			service({}),
			service({ id: "w", name: "worker", sessionId: "s2", status: "failed", exitCode: 1 }),
			service({ id: "j", kind: "job", name: "pytest", status: "exited", exitCode: 0 }),
			service({ id: "x", name: "elsewhere", projectId: "p2", sessionId: "s3" }),
		]);
		useStore.setState({
			serviceDefinitions: {
				s1: [{ id: "8c2f4c36-6f35-4fc8-b8ad-e4aa6468c8d7", name: "api", command: "uv run api" }],
			},
		});
		const html = renderToStaticMarkup(
			<ServicesPanel
				sessionId="s1"
				onClose={() => undefined}
				onSelectSession={() => undefined}
				onOpenTerminal={() => undefined}
			/>,
		);
		for (const label of ["Services", "Jobs", "Saved", "Ready", "Exit 1", "Exit 0", ":3000"])
			expect(html).toContain(label);
		expect(html).not.toContain("elsewhere");
		expect(html).toMatch(/class="text-btn github-item__session"[^>]*>Migration</);
		expect(html).not.toMatch(/github-item__session"[^>]*>Inbox rules UI</);
		expect(html).toContain(">Start</button>");
		expect(html).toMatch(/aria-label="Edit api"/);
		expect(html).toMatch(/aria-label="Delete api"/);
	});

	test("shows the selected row's log with only the actions its state allows", () => {
		seed([
			service({
				id: "j",
				kind: "job",
				name: "pytest",
				status: "running",
				ports: [],
				terminalId: "t1",
			}),
		]);
		useServicesStore.setState({ selectedId: "j" });
		const html = renderToStaticMarkup(
			<ServicesPanel
				sessionId="s1"
				onClose={() => undefined}
				onSelectSession={() => undefined}
				onOpenTerminal={() => undefined}
			/>,
		);
		expect(html).toContain('aria-label="pytest log"');
		expect(html).toContain('aria-label="Stop"');
		expect(html).toContain('aria-label="Open terminal"');
		expect(html).not.toContain('aria-label="Restart"');
		expect(html).toContain('aria-label="Search log"');
	});

	test("a job names its machine only when the session does not work there", () => {
		const place = (deviceId: string) => ({ deviceId, deviceName: deviceId.toUpperCase() });
		const job: Partial<ServiceInfo> = { kind: "job", ports: [], projectId: undefined };
		seed([
			service({ ...job, id: "a", pc: place("desk") }),
			service({ ...job, id: "b", pc: place("vm") }),
		]);
		const target = { kind: "pc", ...place("desk"), cwd: "C:\\app" } as const;
		useStore.setState({ sessions: [{ ...session("s1", "Build"), target }] });
		const html = renderToStaticMarkup(
			<ServicesPanel
				sessionId="s1"
				onClose={() => undefined}
				onSelectSession={() => undefined}
				onOpenTerminal={() => undefined}
			/>,
		);
		expect(html.match(/<span>VM<\/span>/g)).toHaveLength(1);
		expect(html).not.toContain("<span>DESK</span>");
	});

	test("an empty project says so", () => {
		seed([]);
		const html = renderToStaticMarkup(
			<ServicesPanel
				sessionId="s1"
				onClose={() => undefined}
				onSelectSession={() => undefined}
				onOpenTerminal={() => undefined}
			/>,
		);
		expect(html).toContain("Nothing has run in this repository");
	});
});

describe("transcript row", () => {
	test("says what the call did and where the process stands", () => {
		const job = service({ id: "j", kind: "job", name: "pytest", ports: [] });
		useServicesStore.setState({ services: { j: job } });
		expect(renderToStaticMarkup(<ServiceCard service={job} reused={false} />)).toMatch(
			/Started.*pytest.*Running/,
		);
		const web = service({});
		expect(renderToStaticMarkup(<ServiceCard service={web} reused />)).toMatch(
			/Reused.*web.*Ready/,
		);
	});
});
