import { describe, expect, test } from "bun:test";
import type { ClientCommand } from "@mica/protocol";
import { type DispatchContext, dispatch } from "./dispatch.ts";

describe("provider authentication dispatch", () => {
	test("forwards the caller socket with a provider login submit", async () => {
		const owner = { send: () => {} };
		let receivedOwner: object | undefined;
		const context = {
			providerLogin: {
				submit: async (_flowId: string, _input: string, caller?: object) => {
					receivedOwner = caller;
					return {
						provider: "anthropic",
						complete: true,
						type: "oauth",
						account: { email: "you@example.com" },
					};
				},
			},
			socket: owner,
		} as unknown as DispatchContext;

		await expect(
			dispatch(
				{
					command: "submitProviderAuth",
					flowId: "00000000-0000-4000-8000-000000000001",
					input: "callback",
				} satisfies ClientCommand,
				context,
			),
		).resolves.toEqual({
			provider: "anthropic",
			complete: true,
			type: "oauth",
			account: { email: "you@example.com" },
		});
		expect(receivedOwner).toBe(owner);
	});
});
