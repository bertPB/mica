import { expect, test } from "bun:test";
import { PcAccessService } from "./access.ts";

const target = { kind: "pc", deviceId: "device", deviceName: "PC", cwd: "C:\\work" } as const;
const host = {
	deviceId: target.deviceId,
	name: target.deviceName,
	account: "user",
	allowed: true,
	home: target.cwd,
	roots: [],
};
const operation = { op: "read", path: target.cwd } as const;
const subject = { id: "session", title: "Session" };

function setup() {
	const events: string[] = [];
	const frames: string[] = [];
	const service = new PcAccessService((event) => events.push(event.type));
	const socket = { send: (frame: string) => frames.push(frame) };
	service.register(socket, host, [], () => target);
	return { service, socket, frames, events };
}

test("denial is socket-bound and sticky until reset", async () => {
	const { service, socket, frames } = setup();
	const run = service.run(subject, target, operation);
	const ref = JSON.parse(frames[0] ?? "null");
	expect(service.resolveGrant({ send() {} }, ref, true)).toBe(false);
	expect(service.resolveGrant(socket, ref, false)).toBe(true);
	await expect(run).rejects.toThrow("denied on the PC");
	await expect(service.run(subject, target, operation)).rejects.toThrow("denied");
	expect(frames).toHaveLength(1);
	service.reset("session");
	const controller = new AbortController();
	const retry = service.run(subject, target, operation, controller.signal);
	controller.abort();
	await expect(retry).rejects.toThrow("canceled");
	expect(service.list().access.session).toBe("none");
	expect(JSON.parse(frames[2] ?? "null").kind).toBe("pc-grant-revoke");
});

test("a screen that is offered before its machine is known counts all the same", () => {
	let offers = 0;
	const service = new PcAccessService(
		() => {},
		() => offers++,
	);
	const socket = { send: () => {} };
	service.offerScreen(socket);
	service.register(socket, host, [], () => target);
	expect([service.offersScreen("device"), offers]).toEqual([true, 1]);
});

test("a screen is offered per machine, stays offered while it is away, and an older program is told", async () => {
	const frames: string[] = [];
	let offers = 0;
	const service = new PcAccessService(
		() => {},
		() => offers++,
	);
	const socket = { send: (frame: string) => frames.push(frame) };
	expect(service.offersScreen("device")).toBe(false);
	service.register(socket, host, [], () => target);
	service.offerScreen(socket);
	service.offerScreen(socket);
	expect([service.offersScreen("device"), service.offersScreen("other"), offers]).toEqual([
		true,
		false,
		1,
	]);
	service.disconnect(socket);
	expect(service.offersScreen("device")).toBe(true);

	const older = { send: (frame: string) => frames.push(frame) };
	service.register(older, host, [], () => target);
	frames.length = 0;
	const run = service.run(subject, target, { op: "screen-driver", thread: "a", args: ["x"] });
	service.resolveGrant(older, JSON.parse(frames[0] ?? "null"), true);
	expect(await run).toMatchObject({
		status: "error",
		message: expect.stringContaining("Setup-MicaVm.ps1"),
	});
	expect(frames).toHaveLength(1);
});

test("a new socket settles a running operation without replay, stops it on the PC, and keeps only a reported grant", async () => {
	const { service, socket, frames, events } = setup();
	const run = service.run(subject, target, operation);
	const ref = JSON.parse(frames[0] ?? "null");
	service.resolveGrant(socket, ref, true);
	await Promise.resolve();
	await Promise.resolve();
	expect(JSON.parse(frames[1] ?? "null").kind).toBe("pc-run-request");
	const replacementFrames: string[] = [];
	const replacement = { send: (frame: string) => replacementFrames.push(frame) };
	service.register(replacement, host, [ref], () => target);
	service.disconnect(socket);
	expect(await run).toMatchObject({
		status: "error",
		message: expect.stringContaining("The outcome is unknown"),
	});
	expect(service.list()).toEqual({ hosts: [host], access: { session: "granted" } });
	const { requestId } = JSON.parse(frames[1] ?? "null");
	expect(replacementFrames.map((frame) => JSON.parse(frame))).toEqual([
		{ kind: "pc-run-cancel", requestId },
	]);
	service.disconnect(replacement);
	expect(service.list().hosts).toEqual([]);
	service.register(socket, host, [], () => target);
	expect(service.access("session")).toBe("none");
	expect(events.at(-1)).toBe("pc.hosts.changed");
});
