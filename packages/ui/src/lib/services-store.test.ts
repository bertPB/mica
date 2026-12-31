import { beforeEach, expect, test } from "bun:test";
import type { ServiceInfo } from "@mica/protocol";
import type { MicaClient } from "./client.ts";
import { useServicesStore } from "./services-store.ts";

const service = (overrides: Partial<ServiceInfo> = {}): ServiceInfo => ({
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
	startedAt: 1,
	...overrides,
});

let revision = 100;
let answer: (value: unknown) => void = () => undefined;
const client = {
	send: () =>
		new Promise((resolve) => {
			answer = resolve;
		}),
} as unknown as MicaClient;

beforeEach(() => {
	revision += 1;
	useServicesStore.getState().bind(client, revision, false);
});

test("a list answer does not overwrite an event that arrived while it was out", async () => {
	const store = useServicesStore.getState();
	const loading = store.load("s1");
	store.receive(service({ status: "failed", exitCode: 1, ports: [] }));
	store.receive(service({ id: "new", name: "api" }));
	answer({ services: [service(), service({ id: "old", name: "gone soon" })], projectId: "p1" });
	await loading;
	const { services, projects } = useServicesStore.getState();
	expect(services.web?.status).toBe("failed");
	expect(services.new?.name).toBe("api");
	expect(services.old?.name).toBe("gone soon");
	expect(projects.s1).toBe("p1");
});

test("a session's list sweeps the records of its project it no longer reports", async () => {
	const store = useServicesStore.getState();
	store.receive(service({ id: "swept" }));
	store.receive(service({ id: "elsewhere", projectId: "p2", sessionId: "s9" }));
	const loading = store.load("s1");
	answer({ services: [service()], projectId: "p1" });
	await loading;
	expect(Object.keys(useServicesStore.getState().services).sort()).toEqual(["elsewhere", "web"]);
});
