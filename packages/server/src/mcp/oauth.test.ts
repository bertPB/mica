import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mcpFixture } from "./fixture.ts";
import { McpManagement } from "./manager.ts";

test.each([false, true])(
	"remote OAuth callbacks (rejected: %p)",
	async (rejectCode) => {
		const fixture = mcpFixture();
		const previousStore = process.env.PI_MCP_ADAPTER_TEST_AUTH_STORE;
		process.env.PI_MCP_ADAPTER_TEST_AUTH_STORE = "memory";
		let origin = "";
		let challenge = "";
		let tokenRequests = 0;
		const code = crypto.randomUUID();
		const accessToken = crypto.randomUUID();
		const callbackListener = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => new Response(),
		});
		const clientId = `http://localhost:${callbackListener.port}/`;
		const redirectUri = `${clientId}callback`;
		await callbackListener.stop(true);
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const url = new URL(request.url);
				if (url.pathname === "/.well-known/oauth-protected-resource")
					return Response.json({ resource: origin, authorization_servers: [origin] });
				if (url.pathname === "/.well-known/oauth-authorization-server")
					return Response.json({
						issuer: origin,
						authorization_endpoint: `${origin}/auth/authorize`,
						token_endpoint: `${origin}/auth/token`,
						grant_types_supported: ["authorization_code", "refresh_token"],
						token_endpoint_auth_methods_supported: ["none"],
						client_id_metadata_document_supported: true,
						code_challenge_methods_supported: ["S256"],
						response_types_supported: ["code"],
					});
				if (url.pathname === "/auth/authorize") {
					expect(url.searchParams.get("client_id")).toBe(clientId);
					expect(url.searchParams.get("redirect_uri")).toBe(redirectUri);
					expect(url.searchParams.get("code_challenge_method")).toBe("S256");
					challenge = url.searchParams.get("code_challenge") ?? "";
					const callback = new URL(redirectUri);
					callback.searchParams.set("code", code);
					callback.searchParams.set("state", url.searchParams.get("state") ?? "");
					return Response.redirect(callback.toString(), 302);
				}
				if (url.pathname === "/auth/token") {
					tokenRequests++;
					const form = new URLSearchParams(await request.text());
					expect(form.get("grant_type")).toBe("authorization_code");
					expect(form.get("client_id")).toBe(clientId);
					expect(form.get("redirect_uri")).toBe(redirectUri);
					expect(form.get("code")).toBe(code);
					expect(
						createHash("sha256")
							.update(form.get("code_verifier") ?? "")
							.digest("base64url"),
					).toBe(challenge);
					if (rejectCode)
						return Response.json(
							{ error: "invalid_grant", error_description: "private provider detail" },
							{ status: 400 },
						);
					return Response.json({
						access_token: accessToken,
						refresh_token: "fixture-refresh-token",
						token_type: "Bearer",
						expires_in: 3600,
					});
				}
				if (url.pathname === "/api/mcp") {
					if (request.method !== "POST") return new Response(null, { status: 405 });
					if (request.headers.get("authorization") !== `Bearer ${accessToken}`)
						return new Response(null, {
							status: 401,
							headers: {
								"WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
							},
						});
					const message = (await request.json()) as {
						id?: number;
						method: string;
						params?: { protocolVersion: string };
					};
					if (message.id === undefined) return new Response(null, { status: 202 });
					const result =
						message.method === "initialize"
							? {
									protocolVersion: message.params?.protocolVersion,
									capabilities: { tools: {} },
									serverInfo: { name: "fixture", version: "1" },
								}
							: {
									tools: [
										{
											name: "read_state",
											description: "Read fixture state",
											inputSchema: { type: "object" },
										},
									],
								};
					return Response.json({ jsonrpc: "2.0", id: message.id, result });
				}
				return new Response(null, { status: 404 });
			},
		});
		origin = server.url.origin;
		fixture.write({ url: `${origin}/api/mcp`, oauth: { clientId, redirectUri } });
		const manager = new McpManagement(fixture.agentDir);
		try {
			const owner = {};
			const flow = await manager.start(fixture.root, "demo", undefined, owner);
			if (flow.status !== "pending") throw new Error("Expected authorization link");
			const response = await fetch(flow.authorizationUrl, { redirect: "manual" });
			expect(response.status).toBe(302);
			const callback = response.headers.get("location");
			if (!callback) throw new Error("Expected callback URL");
			for (const invalid of ["not a URL", redirectUri, `${redirectUri}?code=${code}`]) {
				await expect(manager.submit(flow.flowId, invalid, owner)).rejects.toMatchObject({
					code: "invalid_request",
				});
			}
			const stale = new URL(callback);
			stale.searchParams.set("state", "old-sign-in-attempt");
			await expect(manager.submit(flow.flowId, stale.toString(), owner)).rejects.toMatchObject({
				code: "invalid_request",
			});
			expect(tokenRequests).toBe(0);
			if (rejectCode) {
				await expect(manager.submit(flow.flowId, callback, owner)).rejects.toMatchObject({
					code: "invalid_state",
					message:
						"The authorization code was rejected or expired. Start sign-in again to get a new code.",
				});
				expect(tokenRequests).toBeGreaterThan(0);
				const attempted = tokenRequests;
				await expect(manager.submit(flow.flowId, callback, owner)).rejects.toThrow(
					"no longer active",
				);
				expect(tokenRequests).toBe(attempted);
				return;
			}
			const completed = await manager.submit(flow.flowId, callback, owner);
			expect(completed.status).toBe("complete");
			expect(tokenRequests).toBe(1);
			const connected = await manager.check(fixture.root, "demo", undefined, owner);
			expect(connected).toMatchObject({ status: "connected", toolCount: 1 });
		} finally {
			await manager.stop();
			await server.stop(true);
			fixture.cleanup();
			if (previousStore === undefined) delete process.env.PI_MCP_ADAPTER_TEST_AUTH_STORE;
			else process.env.PI_MCP_ADAPTER_TEST_AUTH_STORE = previousStore;
		}
	},
	15_000,
);
