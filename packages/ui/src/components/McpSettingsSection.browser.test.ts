import { afterAll, beforeAll, expect, test } from "bun:test";
import { setupChromium } from "../../tests/chromium-harness.ts";

const suite = setupChromium();
beforeAll(() => suite.start(), 60_000);
afterAll(() => suite.stop(), 60_000);

test("MCP management imports and adds without a conversation, retains failed drafts and ignores old directories", async () => {
	const page = await suite.browser.newPage();
	try {
		await page.route(suite.origin, (route) =>
			route.fulfill({
				contentType: "text/html",
				body: '<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div>',
			}),
		);
		await page.goto(suite.origin);
		await page.evaluate(async () => {
			const load = (url: string) => import(url);
			const refresh = (await load("/@react-refresh")).default;
			refresh.injectIntoGlobalHook(window);
			Object.assign(window, {
				$RefreshReg$: () => {},
				$RefreshSig$: () => (type: unknown) => type,
				__vite_plugin_react_preamble_installed__: true,
			});
			const React = (await load("/node_modules/.vite/deps/react.js")).default;
			const { createRoot } = (await load("/node_modules/.vite/deps/react-dom_client.js")).default;
			const { McpSettingsSection } = await load("/src/components/McpSettingsSection.tsx");
			const inventory = {
				config: {},
				entries: [
					{ name: "retained", status: "ok", effective: { command: "example" }, occurrences: [] },
				],
				candidates: [
					{
						id: "claude",
						label: "Claude",
						path: "/claude.json",
						scope: "global",
						occurrences: [
							{
								name: "discovered-server",
								raw: { command: "example" },
								path: "/claude.json",
								layer: "claude",
							},
						],
					},
				],
				problems: [],
				revision: "new",
			};
			let resolveOld: (value: unknown) => void;
			const addCommands: unknown[] = [];
			let addedEntry: { name: string; effective: { url: string } } | undefined;
			const client = {
				send: async (command: {
					command: string;
					cwd?: string;
					id?: string;
					source?: { label?: string; text?: string };
				}) => {
					(window as unknown as { lastMcpCommand: unknown }).lastMcpCommand = command;
					if (command.command === "getMcpInventory") {
						if (command.cwd === "/old")
							return new Promise((resolve) => {
								resolveOld = resolve;
							});
						return inventory;
					}
					if (
						command.command === "previewMcpImport" &&
						command.source?.label === "Added in Settings"
					) {
						addCommands.push(command);
						const entries = JSON.parse(command.source.text ?? "").mcpServers;
						const name = Object.keys(entries)[0];
						if (!name) throw new Error("Expected a server definition");
						addedEntry = { name, effective: { url: entries[name].url } };
						return {
							id: "00000000-0000-4000-8000-000000000002",
							previewRevision: "add-preview",
							entries,
							destinationPath: "/project/.pi/settings.json",
							collisions: name === "duplicate" ? [name] : [],
							resultingPrecedence: [{ name, wins: true }],
						};
					}
					if (command.command === "previewMcpImport")
						return {
							id: "00000000-0000-4000-8000-000000000001",
							previewRevision: "new",
							entries: { imported: { command: "example" } },
							destinationPath: "/project/.pi/settings.json",
							collisions: [],
							resultingPrecedence: [{ name: "imported", wins: true }],
						};
					if (
						command.command === "commitMcpImport" &&
						command.id === "00000000-0000-4000-8000-000000000002"
					) {
						addCommands.push(command);
						return {
							...inventory,
							entries: [...inventory.entries, { ...addedEntry, status: "ok", occurrences: [] }],
						};
					}
					if (command.command === "commitMcpImport")
						return {
							...inventory,
							entries: [
								...inventory.entries,
								{
									name: "imported",
									status: "ok",
									effective: { command: "example" },
									occurrences: [],
								},
							],
						};
					if (command.command === "saveMcpOverride") throw new Error("Save rejected");
					return {};
				},
			};
			const root = createRoot(document.getElementById("root"));
			const render = (extra = {}) =>
				root.render(
					React.createElement(McpSettingsSection, {
						client,
						cwd: "/project",
						scope: "project",
						...extra,
					}),
				);
			Object.assign(window, {
				mcpAddCommands: addCommands,
				mcpRender: render,
				mcpResolveOld: () =>
					resolveOld({ ...inventory, entries: [{ name: "stale", status: "ok", occurrences: [] }] }),
			});
			render();
		});
		await page.getByRole("button", { name: "Import servers", exact: true }).click();
		await page.getByRole("button", { name: "Discovered", exact: true }).click();
		await page.getByLabel("Discovered source").selectOption("claude");
		await page.getByRole("checkbox", { name: "discovered-server", exact: true }).check();
		await page.getByRole("button", { name: "Paste", exact: true }).click();
		await page
			.getByRole("textbox", { name: "MCP JSON", exact: true })
			.fill('{"mcpServers":{"imported":{"command":"example"}}}');
		await page.getByRole("checkbox", { name: "imported", exact: true }).check();
		expect(
			await page.getByRole("checkbox", { name: "discovered-server", exact: true }).count(),
		).toBe(0);
		await page.getByRole("button", { name: "Preview", exact: true }).click();
		await page.getByText("/project/.pi/settings.json", { exact: true }).waitFor();
		await page.getByRole("button", { name: "Import 1 server", exact: true }).click();
		await page.getByRole("button", { name: /imported.*Configured/ }).waitFor();
		await page.getByRole("button", { name: "Add server", exact: true }).click();
		await page.getByRole("heading", { name: "Add MCP server", exact: true }).waitFor();
		const serverName = page.getByLabel("Server name", { exact: true });
		const serverUrl = page.getByLabel("Server URL", { exact: true });
		const token = page.getByLabel("Bearer token (optional)", { exact: true });
		const form = page.locator("form").filter({ has: serverName });
		const submit = form.getByRole("button", { name: "Add server", exact: true });
		const addCommands = () =>
			page.evaluate(() => (window as unknown as { mcpAddCommands: unknown[] }).mcpAddCommands);
		const preview = (name: string) => ({
			command: "previewMcpImport",
			cwd: "/project",
			scope: "project",
			source: {
				kind: "paste",
				label: "Added in Settings",
				text: JSON.stringify({
					mcpServers: { [name]: { url: "https://example.test/mcp", bearerToken: "test-token" } },
				}),
			},
		});
		expect(await token.getAttribute("type")).toBe("password");
		await form.getByLabel("Scope", { exact: true }).selectOption("project");
		await serverName.fill("duplicate");
		await token.fill(" test-token ");
		await serverUrl.fill("ftp://example.test/mcp");
		await submit.click();
		await page.getByText("Enter an HTTP or HTTPS URL.", { exact: true }).waitFor();
		expect(await addCommands()).toEqual([]);
		await serverUrl.fill(" https://example.test/mcp ");
		await submit.click();
		await page.getByText("This server name is already in use.", { exact: true }).waitFor();
		expect(await addCommands()).toEqual([preview("duplicate")]);
		await serverName.fill(" remote-server ");
		await submit.click();
		await page.getByRole("button", { name: /remote-server.*Configured/ }).waitFor();
		await form.waitFor({ state: "hidden" });
		expect(await addCommands()).toEqual([
			preview("duplicate"),
			preview("remote-server"),
			{
				command: "commitMcpImport",
				id: "00000000-0000-4000-8000-000000000002",
				previewRevision: "add-preview",
			},
		]);
		await page.evaluate(() =>
			(window as unknown as { mcpRender: (value: unknown) => void }).mcpRender({
				sessionId: "session",
				running: true,
				status: {
					configRevision: "old",
					servers: [
						{
							name: "runtime",
							status: "connected",
							toolCount: 1,
							disabled: false,
							listenState: "active",
						},
					],
				},
			}),
		);
		await page.getByRole("button", { name: /retained.*Configured/ }).waitFor();
		await page.getByRole("button", { name: /runtime.*Configured/ }).waitFor();
		expect(await page.getByRole("button", { name: "Reload conversation tools" }).isDisabled()).toBe(
			true,
		);
		await page.getByText("Available when the current turn ends.", { exact: true }).waitFor();
		await page.getByRole("button", { name: /retained.*Configured/ }).click();
		await page.getByRole("button", { name: "Edit configuration", exact: true }).click();
		expect(await page.getByRole("button", { name: "Sign in", exact: true }).count()).toBe(0);
		expect(await page.getByRole("button", { name: "Reset override", exact: true }).count()).toBe(0);
		expect(await page.getByLabel("command", { exact: true }).getAttribute("placeholder")).toBe(
			"example",
		);
		await page.getByLabel("command", { exact: true }).fill("draft-command");
		await page.getByRole("button", { name: "Save override", exact: true }).click();
		expect(
			await page.evaluate(() => (window as unknown as { lastMcpCommand: unknown }).lastMcpCommand),
		).toMatchObject({ patch: { command: "draft-command" } });
		await page.getByText("Error: Save rejected", { exact: true }).waitFor();
		expect(await page.getByLabel("command", { exact: true }).inputValue()).toBe("draft-command");
		await page.getByRole("button", { name: "Disable", exact: true }).click();
		const discard = page.getByRole("dialog", { name: "Discard unsaved MCP edits?" });
		await discard.getByRole("button", { name: "Cancel", exact: true }).click();
		await discard.waitFor({ state: "detached" });
		expect(await page.getByLabel("command", { exact: true }).inputValue()).toBe("draft-command");
		await page.getByLabel("clientSecret", { exact: true }).fill("write-only-secret");
		await page.getByRole("button", { name: "Save override", exact: true }).click();
		await page.getByText("Error: Save rejected", { exact: true }).waitFor();
		const saved = await page.evaluate(
			() => (window as unknown as { lastMcpCommand: unknown }).lastMcpCommand,
		);
		expect(saved).toMatchObject({ patch: { oauth: { clientSecret: "write-only-secret" } } });
		expect((saved as { patch: Record<string, unknown> }).patch.clientSecret).toBeUndefined();
		await page.evaluate(() =>
			(window as unknown as { mcpRender: (value: unknown) => void }).mcpRender({ cwd: "/old" }),
		);
		await page.locator(".loading-line").waitFor({ state: "attached" });
		await page.evaluate(() => {
			const app = window as unknown as {
				mcpRender: (value: unknown) => void;
				mcpResolveOld: () => void;
			};
			app.mcpRender({ cwd: "/new" });
		});
		await page.getByRole("button", { name: /retained.*Configured/ }).waitFor();
		await page.evaluate(() => (window as unknown as { mcpResolveOld: () => void }).mcpResolveOld());
		expect(await page.getByText("stale", { exact: true }).count()).toBe(0);
		await page.evaluate(() =>
			(window as unknown as { mcpRender: (value: unknown) => void }).mcpRender({
				experience: "chat",
			}),
		);
		await page.getByRole("button", { name: /retained.*Not enabled for Chat/ }).waitFor();
		await page.getByRole("button", { name: "Add server", exact: true }).click();
		await serverName.fill("chat-server");
		await serverUrl.fill("https://example.test/mcp");
		expect(await form.getByLabel("Scope", { exact: true }).count()).toBe(0);
		await submit.click();
		await page.getByRole("button", { name: /chat-server.*Not enabled for Chat/ }).waitFor();
		expect((await addCommands()).at(-2)).toEqual({
			command: "previewMcpImport",
			experience: "chat",
			scope: "global",
			source: {
				kind: "paste",
				label: "Added in Settings",
				text: '{"mcpServers":{"chat-server":{"url":"https://example.test/mcp"}}}',
			},
		});
	} finally {
		await page.close();
	}
}, 60_000);

test("MCP sign-in keeps correctable callbacks and replaces expired flows", async () => {
	const page = await suite.browser.newPage();
	try {
		await page.route(suite.origin, (route) =>
			route.fulfill({
				contentType: "text/html",
				body: '<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div>',
			}),
		);
		await page.goto(suite.origin);
		await page.evaluate(async () => {
			const load = (url: string) => import(url);
			const refresh = (await load("/@react-refresh")).default;
			refresh.injectIntoGlobalHook(window);
			Object.assign(window, {
				$RefreshReg$: () => {},
				$RefreshSig$: () => (type: unknown) => type,
				__vite_plugin_react_preamble_installed__: true,
			});
			const React = (await load("/node_modules/.vite/deps/react.js")).default;
			const { createRoot } = (await load("/node_modules/.vite/deps/react-dom_client.js")).default;
			const { CommandError } = await load("/src/lib/client.ts");
			const { McpSettingsSection } = await load("/src/components/McpSettingsSection.tsx");
			const inventory = {
				config: {},
				candidates: [],
				problems: [],
				revision: "revision",
				entries: [
					{
						name: "home-assistant",
						status: "ok",
						effective: { url: "https://example.test/api/mcp" },
						occurrences: [],
					},
				],
			};
			let attempts = 0;
			const submissions: unknown[] = [];
			const client = {
				send: async (command: { command: string; flowId?: string; callbackUrl?: string }) => {
					if (command.command === "getMcpInventory") return inventory;
					if (command.command === "startMcpAuth")
						return {
							flowId: `flow-${++attempts}`,
							revision: "revision",
							status: "pending",
							authorizationUrl: "https://example.test/authorize",
							instructions:
								"Paste the entire redirected address, including code and state, even if localhost cannot load.",
						};
					if (command.command === "submitMcpAuth") {
						submissions.push(command);
						if (!command.callbackUrl?.includes("state="))
							throw new CommandError({
								code: "invalid_request",
								message: "The callback URL is missing code or state.",
								retryable: false,
							});
						if (command.callbackUrl.includes("expired"))
							throw new CommandError({
								code: "invalid_state",
								message:
									"The authorization code was rejected or expired. Start sign-in again to get a new code.",
								retryable: false,
							});
						return { flowId: command.flowId, revision: "revision", status: "complete" };
					}
					return {};
				},
			};
			Object.assign(window, { oauthSubmissions: submissions });
			createRoot(document.getElementById("root")).render(
				React.createElement(McpSettingsSection, { client, experience: "chat", scope: "global" }),
			);
		});
		await page.getByRole("button", { name: /home-assistant.*Configured/ }).click();
		await page.getByRole("button", { name: "Sign in", exact: true }).click();
		const callback = page.getByLabel("Full callback URL", { exact: true });
		await callback.fill("http://localhost:19876/callback");
		await page.getByRole("button", { name: "Complete sign in", exact: true }).click();
		await page.getByText(/The callback URL is missing code or state/).waitFor();
		expect(await callback.inputValue()).toBe("http://localhost:19876/callback");
		expect(await page.getByRole("link", { name: "Open authorization link" }).count()).toBe(1);
		await callback.fill("http://localhost:19876/callback?code=expired&state=current");
		await page.getByRole("button", { name: "Complete sign in", exact: true }).click();
		await page.getByText(/The authorization code was rejected or expired/).waitFor();
		expect(await callback.count()).toBe(0);
		expect(await page.getByRole("link", { name: "Open authorization link" }).count()).toBe(0);
		await page.getByRole("button", { name: "Sign in", exact: true }).click();
		expect(await callback.inputValue()).toBe("");
		await callback.fill("http://localhost:19876/callback?code=accepted&state=current");
		await page.getByRole("button", { name: "Complete sign in", exact: true }).click();
		await page.getByText("Signed in.", { exact: true }).waitFor();
		expect(await callback.count()).toBe(0);
		expect(
			await page.evaluate(
				() => (window as unknown as { oauthSubmissions: unknown[] }).oauthSubmissions,
			),
		).toMatchObject([{ flowId: "flow-1" }, { flowId: "flow-1" }, { flowId: "flow-2" }]);
	} finally {
		await page.close();
	}
}, 60_000);

test("Chat MCP access is explicit, shared, and reloadable without changing Code controls", async () => {
	const page = await suite.browser.newPage();
	try {
		await page.route(suite.origin, (route) =>
			route.fulfill({
				contentType: "text/html",
				body: '<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div>',
			}),
		);
		await page.goto(suite.origin);
		await page.evaluate(async () => {
			const load = (url: string) => import(url);
			const refresh = (await load("/@react-refresh")).default;
			refresh.injectIntoGlobalHook(window);
			Object.assign(window, {
				$RefreshReg$: () => {},
				$RefreshSig$: () => (type: unknown) => type,
				__vite_plugin_react_preamble_installed__: true,
			});
			const React = (await load("/node_modules/.vite/deps/react.js")).default;
			const { createRoot } = (await load("/node_modules/.vite/deps/react-dom_client.js")).default;
			const { McpSettingsSection } = await load("/src/components/McpSettingsSection.tsx");
			let inventory = {
				config: {},
				candidates: [],
				problems: [],
				revision: "before",
				chatMcpTools: {} as Record<string, string[]>,
				entries: [
					{
						name: "home-assistant",
						status: "ok",
						effective: { url: "https://example.test/api/mcp" },
						occurrences: [],
					},
				],
			};
			const commands: unknown[] = [];
			let failSave = true;
			const client = {
				send: async (command: { command: string; tools?: string[] }) => {
					commands.push(command);
					if (command.command === "setChatMcpTools") {
						if (failSave) {
							failSave = false;
							throw new Error("Chat selection save failed");
						}
						inventory = {
							...inventory,
							revision: command.tools?.length ? "enabled" : "disabled",
							chatMcpTools: command.tools?.length ? { "home-assistant": command.tools } : {},
						};
					}
					return inventory;
				},
			};
			const root = createRoot(document.getElementById("root"));
			const render = (extra = {}) =>
				root.render(
					React.createElement(McpSettingsSection, {
						client,
						experience: "chat",
						scope: "global",
						onReconnect: async () => {},
						...extra,
					}),
				);
			Object.assign(window, { chatAccessCommands: commands, renderChatAccess: render });
			render();
		});
		await page.getByRole("button", { name: /home-assistant.*Configured/ }).click();
		expect(await page.getByRole("button", { name: "Reconnect", exact: true }).isDisabled()).toBe(
			true,
		);
		await page.getByRole("button", { name: "Enable for Chat", exact: true }).click();
		await page.getByText(/Chat selection save failed/).waitFor();
		expect(await page.getByRole("button", { name: "Enable for Chat", exact: true }).count()).toBe(
			1,
		);
		await page.getByRole("button", { name: "Enable for Chat", exact: true }).click();
		await page.getByText("Enabled for all Chat conversations", { exact: true }).waitFor();
		await page.evaluate(() =>
			(window as unknown as { renderChatAccess: (extra: unknown) => void }).renderChatAccess({
				sessionId: "chat-session",
			}),
		);
		await page.getByRole("button", { name: "Reload conversation tools", exact: true }).click();
		await page.getByRole("button", { name: "Disable for Chat", exact: true }).click();
		await page.getByRole("button", { name: "Enable for Chat", exact: true }).waitFor();
		const commands = await page.evaluate(
			() => (window as unknown as { chatAccessCommands: unknown[] }).chatAccessCommands,
		);
		expect(commands).toContainEqual({
			command: "setChatMcpTools",
			name: "home-assistant",
			tools: ["*"],
			expectedRevision: "before",
		});
		expect(commands).toContainEqual({
			command: "applyMcpConfig",
			experience: "chat",
			sessionId: "chat-session",
		});
		expect(commands).toContainEqual({
			command: "setChatMcpTools",
			name: "home-assistant",
			tools: [],
			expectedRevision: "enabled",
		});
		await page.evaluate(() =>
			(window as unknown as { renderChatAccess: (extra: unknown) => void }).renderChatAccess({
				experience: "code",
				cwd: "/code-project",
			}),
		);
		await page
			.getByRole("button", { name: "Enable for Chat", exact: true })
			.waitFor({ state: "detached" });
		// The Code list starts collapsed, so the controls have to be opened to be compared.
		await page.getByRole("button", { name: /home-assistant.*Configured/ }).click();
		await page.getByRole("button", { name: "Edit configuration", exact: true }).waitFor();
		expect(await page.getByRole("button", { name: "Enable for Chat", exact: true }).count()).toBe(
			0,
		);
	} finally {
		await page.close();
	}
}, 60_000);
