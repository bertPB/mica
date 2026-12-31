import { describe, expect, test } from "bun:test";
import type { ServiceInfo } from "@mica/protocol";
import {
	byRecency,
	endedAgo,
	formatDuration,
	hasLivePort,
	headerMark,
	primaryPort,
	statusLabel,
	statusTone,
	visibleServices,
} from "./services.ts";

const service = (overrides: Partial<ServiceInfo> = {}): ServiceInfo => ({
	id: "svc-1",
	kind: "service",
	sessionId: "session-1",
	name: "vite dev",
	command: "bun run dev",
	cwd: "/work",
	status: "running",
	ports: [3000],
	output: "",
	truncated: false,
	startedAt: 1_000,
	...overrides,
});

describe("headerMark", () => {
	test("collapses when nothing runs and nothing crashed", () => {
		expect(headerMark([], new Map())).toBeNull();
		expect(headerMark([service({ status: "stopped", ports: [] })], new Map())).toBeNull();
		expect(
			headerMark([service({ status: "exited", exitCode: 0, ports: [] })], new Map()),
		).toBeNull();
		expect(headerMark([service({ ports: [] })], new Map())).toBeNull();
	});

	test("lists live ports, a forwarded one first with its local port", () => {
		const services = [
			service({ id: "a", ports: [3000, 24678], startedAt: 1 }),
			service({ id: "b", ports: [4000], startedAt: 2 }),
		];
		expect(headerMark(services, new Map([["b", 4001]]))).toEqual({
			ports: [
				{ port: 4001, forwarded: true },
				{ port: 3000, forwarded: false },
			],
			extra: 0,
			crashed: [],
		});
	});

	test("counts the ports past three", () => {
		const services = [1, 2, 3, 4, 5].map((n) =>
			service({ id: `s${n}`, ports: [3000 + n], startedAt: n }),
		);
		expect(headerMark(services, new Map())?.extra).toBe(2);
	});

	test("names a crashed service, but not a failed job or an interruption", () => {
		const services = [
			service({ id: "web", ports: [3000] }),
			service({ id: "w", name: "worker", status: "failed", exitCode: 1, ports: [] }),
			service({ id: "j", kind: "job", name: "pytest", status: "failed", exitCode: 1, ports: [] }),
			service({ id: "i", name: "api", status: "interrupted", ports: [] }),
		];
		expect(headerMark(services, new Map())?.crashed).toEqual(["worker"]);
	});
});

describe("rows", () => {
	test("statusLabel says what a row ended as", () => {
		expect(statusLabel(service())).toBe("Ready");
		expect(statusLabel(service({ ports: [] }))).toBe("Running");
		expect(statusLabel(service({ kind: "job", ports: [] }))).toBe("Running");
		expect(statusLabel(service({ status: "starting" }))).toBe("Starting");
		expect(statusLabel(service({ status: "exited", exitCode: 0 }))).toBe("Exit 0");
		expect(statusLabel(service({ status: "failed", exitCode: 1 }))).toBe("Exit 1");
		expect(statusLabel(service({ status: "failed" }))).toBe("Failed");
		expect(statusLabel(service({ status: "interrupted" }))).toBe("Interrupted");
		expect(statusLabel(service({ status: "stopped" }))).toBe("Stopped");
	});

	test("statusTone keeps red for failures and green for a clean exit", () => {
		expect(statusTone(service())).toBe("live");
		expect(statusTone(service({ status: "exited", exitCode: 0 }))).toBe("settled");
		expect(statusTone(service({ status: "exited", exitCode: 2 }))).toBe("failed");
		expect(statusTone(service({ status: "failed" }))).toBe("failed");
		expect(statusTone(service({ status: "interrupted" }))).toBe("idle");
		expect(statusTone(service({ status: "stopped" }))).toBe("idle");
	});

	test("byRecency puts live rows first, oldest first, then the newest finished", () => {
		const rows = byRecency([
			service({ id: "old-done", status: "exited", startedAt: 1, finishedAt: 10 }),
			service({ id: "live-b", startedAt: 5 }),
			service({ id: "new-done", status: "failed", startedAt: 2, finishedAt: 20 }),
			service({ id: "live-a", startedAt: 3 }),
		]);
		expect(rows.map((row) => row.id)).toEqual(["live-a", "live-b", "new-done", "old-done"]);
	});

	test("visibleServices takes the session's own work and its project's", () => {
		const all = {
			mine: service({ id: "mine", projectId: "p1" }),
			peer: service({ id: "peer", sessionId: "session-2", projectId: "p1" }),
			other: service({ id: "other", sessionId: "session-3", projectId: "p2" }),
		};
		expect(
			visibleServices(all, "session-1", "p1")
				.map((row) => row.id)
				.sort(),
		).toEqual(["mine", "peer"]);
		expect(visibleServices(all, "session-1", undefined).map((row) => row.id)).toEqual(["mine"]);
		expect(visibleServices(all, "session-9", "p2").map((row) => row.id)).toEqual(["other"]);
		expect(visibleServices(all, null, "p1")).toEqual([]);
	});
});

describe("ports", () => {
	test("primaryPort is the lowest", () => {
		expect(primaryPort(service({ ports: [3000, 3001] }))).toBe(3000);
		expect(primaryPort(service({ ports: [] }))).toBeUndefined();
	});

	test("hasLivePort needs a live process that owns the port", () => {
		expect(hasLivePort(service(), 3000)).toBe(true);
		expect(hasLivePort(service(), 3001)).toBe(false);
		expect(hasLivePort(service({ status: "failed" }), 3000)).toBe(false);
	});
});

describe("time", () => {
	test("formatDuration picks the shortest legible form", () => {
		expect(formatDuration(40_000)).toBe("40s");
		expect(formatDuration(12 * 60_000)).toBe("12m");
		expect(formatDuration(65 * 60_000)).toBe("1h 05m");
		expect(formatDuration(27 * 3_600_000)).toBe("1d 3h");
		expect(formatDuration(48 * 3_600_000)).toBe("2d");
		expect(formatDuration(-5)).toBe("0s");
	});

	test("endedAgo reads from the finish time", () => {
		const stopped = service({ status: "stopped", startedAt: 0, finishedAt: 8 * 60_000 });
		expect(endedAgo(stopped, 14 * 60_000)).toBe("6m ago");
	});
});
