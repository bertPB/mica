import { describe, expect, test } from "bun:test";
import {
	type ForwardingMapping,
	type ForwardingStart,
	forwardWithFallback,
	isPortTakenError,
} from "./forwarding.ts";

function bridgeWithTaken(taken: ReadonlySet<number>) {
	const attempts: number[] = [];
	return {
		attempts,
		start: async (options: ForwardingStart): Promise<ForwardingMapping> => {
			const port = options.localPort ?? options.remotePort;
			attempts.push(port);
			if (taken.has(port))
				throw new Error(`Cannot bind 127.0.0.1:${port}. Stop the service using that port`);
			return { requestId: `req-${port}`, localPort: port, url: `http://localhost:${port}` };
		},
	};
}

const start = { serverUrl: "https://host", credential: "c", serviceId: "svc", remotePort: 3000 };

describe("forwardWithFallback", () => {
	test("takes the same number when it is free", async () => {
		const bridge = bridgeWithTaken(new Set());
		const mapping = await forwardWithFallback(bridge, start);
		expect(mapping).toEqual({
			requestId: "req-3000",
			localPort: 3000,
			url: "http://localhost:3000",
			remotePort: 3000,
			requestedPort: 3000,
		});
		expect(bridge.attempts).toEqual([3000]);
	});

	test("walks up to the next free number and remembers what was asked for", async () => {
		const bridge = bridgeWithTaken(new Set([3000, 3001]));
		const mapping = await forwardWithFallback(bridge, start);
		expect(mapping.localPort).toBe(3002);
		expect(mapping.requestedPort).toBe(3000);
		expect(bridge.attempts).toEqual([3000, 3001, 3002]);
	});

	test("gives up after the attempt budget with the shell's own message", async () => {
		const bridge = bridgeWithTaken(new Set([3000, 3001, 3002]));
		await expect(forwardWithFallback(bridge, start, 3)).rejects.toThrow(/Cannot bind .*3002/);
		expect(bridge.attempts).toEqual([3000, 3001, 3002]);
	});

	test("does not retry a failure that is not a taken port", async () => {
		const bridge = {
			calls: 0,
			start: async (): Promise<ForwardingMapping> => {
				bridge.calls += 1;
				throw new Error("Preview authentication was refused");
			},
		};
		await expect(forwardWithFallback(bridge, start)).rejects.toThrow(/authentication/);
		expect(bridge.calls).toBe(1);
	});

	test("never asks for a port above the range", async () => {
		const bridge = bridgeWithTaken(new Set([65_534, 65_535]));
		await expect(forwardWithFallback(bridge, { ...start, remotePort: 65_534 })).rejects.toThrow(
			/Cannot bind/,
		);
		expect(bridge.attempts).toEqual([65_534, 65_535]);
	});
});

describe("isPortTakenError", () => {
	test("recognises the shell's bind failure and nothing else", () => {
		expect(isPortTakenError(new Error("Cannot bind [::1]:3000. Stop the service"))).toBe(true);
		expect(isPortTakenError("cannot bind 127.0.0.1:1")).toBe(true);
		expect(isPortTakenError(new Error("Preview tunnel capacity is full"))).toBe(false);
	});
});
