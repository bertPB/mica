import { afterAll, beforeAll, expect, test } from "bun:test";
import { setupChromium } from "../../tests/chromium-harness.ts";

const suite = setupChromium();
beforeAll(() => suite.start(), 60_000);
afterAll(() => suite.stop(), 60_000);

test("settings edit scoped skills and ask before an unsaved edit is lost", async () => {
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
			const { SettingsDialog } = await load("/src/components/SettingsDialog.tsx");
			const { useStore } = await load("/src/store.ts");
			const path = "/project/.pi/skills/review/SKILL.md";
			let content = "";
			const requests: Record<string, unknown>[] = [];
			Object.assign(window, { skillRequests: requests, settingsClosed: 0, providerLoads: 0 });
			const local = {
				name: "review",
				description: "Review changes",
				path,
				scope: "project",
				source: "local",
				editable: true,
			};
			const skillInventory = () => ({
				directories: { global: "/agent/skills", project: "/project/.pi/skills" },
				skills: [
					...Array.from({ length: 15 }, (_, index) => ({
						name: `skill-${index}`,
						description: "A skill",
						path: `/skills/${index}/SKILL.md`,
						scope: index < 13 ? "global" : "project",
						source: "marketplace",
						editable: false,
						disableModelInvocation: false,
					})),
					...(content ? [local] : []),
				],
			});
			useStore.setState({
				settingsCwd: "/project",
				selectedSessionId: "live",
				sessions: [{ id: "live", cwd: "/project" }],
				sendPrompt: async (prompt: string) => {
					requests.push({ prompt });
				},
				loadProviderAuth: async () => {
					(window as unknown as { providerLoads: number }).providerLoads++;
				},
				client: {
					send: async (request: Record<string, unknown>) => {
						requests.push(request);
						const { command } = request;
						if (command === "listAgentsForDirectory") return { agents: [] };
						if (command === "getMcpInventory")
							return {
								config: {},
								entries: [
									{
										name: "invalid",
										status: "invalid",
										occurrences: [
											{
												name: "invalid",
												raw: {},
												path: "/project/.mcp.json",
												layer: "project",
												scope: "project",
												winner: false,
												reason: "Invalid definition",
											},
										],
									},
								],
								candidates: [],
								problems: [],
								revision: "revision",
							};
						if (command === "listSkillsForDirectory") return skillInventory();
						if (command === "readSkillForDirectory") return { content, revision: "first-revision" };
						if (command === "saveSkillForDirectory") {
							if (request.content === "invalid")
								throw new Error("Add a description in the frontmatter.");
							content = String(request.content);
							return { path, inventory: skillInventory() };
						}
						throw new Error(`Unexpected command: ${command}`);
					},
				},
			});
			createRoot(document.getElementById("root")).render(
				React.createElement(SettingsDialog, {
					snapshot: null,
					error: null,
					onSet: () => {},
					onClose: () => {
						(window as unknown as { settingsClosed: number }).settingsClosed++;
					},
				}),
			);
		});
		const closed = () =>
			page.evaluate(() => (window as unknown as { settingsClosed: number }).settingsClosed);
		await page.getByRole("button", { name: "Extensions", exact: true }).waitFor();
		const loadsAfter = (status: string) =>
			page.evaluate(async (status) => {
				const load = (url: string) => import(url);
				(await load("/src/store.ts")).useStore.setState({ status });
				await new Promise((resolve) => setTimeout(resolve, 100));
				return (window as unknown as { providerLoads: number }).providerLoads;
			}, status);
		expect(await loadsAfter("connecting")).toBe(0);
		expect(await loadsAfter("open")).toBe(1);
		expect(await loadsAfter("closed")).toBe(1);
		expect(await loadsAfter("open")).toBe(2);
		expect(await page.locator(".settings-dialog__agents").count()).toBe(0);
		expect(await page.locator(".settings-dialog__skills").count()).toBe(0);
		await page.getByRole("button", { name: "Extensions", exact: true }).click();
		await page.getByText("/agent/skills", { exact: true }).waitFor();
		expect(await page.locator(".settings-dialog__skills .settings-item").count()).toBe(13);
		await page.getByRole("button", { name: /skill-0.*Claude Marketplace/ }).waitFor();
		await page.getByText("/skills/0/SKILL.md", { exact: true }).waitFor();
		expect(await page.getByRole("button", { name: "Edit skill", exact: true }).count()).toBe(0);
		await page.getByRole("button", { name: "project", exact: true }).click();
		await page.getByText("/project/.pi/skills", { exact: true }).waitFor();
		await page.getByRole("button", { name: "New skill", exact: true }).click();
		await page.getByLabel("Name", { exact: true }).fill("review");
		await page.getByText("/project/.pi/skills/review/SKILL.md", { exact: true }).waitFor();
		const markdown = page.getByLabel("Markdown", { exact: true });
		await markdown.fill("invalid");
		await page.getByRole("button", { name: "Save skill", exact: true }).click();
		await page.getByText("Add a description in the frontmatter.", { exact: true }).waitFor();
		expect(await markdown.inputValue()).toBe("invalid");
		const initial = "---\ndescription: Review changes\n---\n\nCheck the tests.\n";
		await markdown.fill(initial);
		await page.getByRole("button", { name: "Save skill", exact: true }).click();
		await page.getByRole("button", { name: "Edit skill", exact: true }).click();
		expect(await markdown.inputValue()).toBe(initial);
		const updated = initial.replace("tests", "diff");
		await markdown.fill(updated);
		const discard = page.getByRole("dialog", { name: "Discard unsaved skill edits?" });
		await page.getByRole("button", { name: "Global", exact: true }).click();
		await discard.getByRole("button", { name: "Cancel", exact: true }).click();
		await discard.waitFor({ state: "detached" });
		expect(await markdown.inputValue()).toBe(updated);
		expect(await page.getByText("/project/.pi/skills/review/SKILL.md").count()).toBe(1);
		await page.keyboard.press("Escape");
		await discard.waitFor();
		await page.keyboard.press("Escape");
		await discard.waitFor({ state: "detached" });
		expect(await closed()).toBe(0);
		expect(await markdown.inputValue()).toBe(updated);
		await page.getByRole("button", { name: "Save skill", exact: true }).click();
		await page.getByRole("button", { name: "Edit skill", exact: true }).waitFor();
		const requests = await page.evaluate(
			() => (window as unknown as { skillRequests: Record<string, unknown>[] }).skillRequests,
		);
		const saves = requests.filter(({ command }) => command === "saveSkillForDirectory");
		expect(saves.slice(-2)).toEqual([
			{
				command: "saveSkillForDirectory",
				cwd: "/project",
				scope: "project",
				content: initial,
				target: { type: "create", name: "review" },
			},
			{
				command: "saveSkillForDirectory",
				cwd: "/project",
				scope: "project",
				content: updated,
				target: {
					type: "edit",
					path: "/project/.pi/skills/review/SKILL.md",
					revision: "first-revision",
				},
			},
		]);
		expect(requests.some(({ prompt }) => prompt === "/reload")).toBe(false);
		await page.getByRole("heading", { name: "MCP servers", exact: true }).waitFor();
		const row = page.getByRole("button", { name: /invalid.*Invalid configuration/ });
		expect(await row.textContent()).toContain("/project/.mcp.json");
		expect(await row.textContent()).not.toContain("Conversation only");
		await page.getByRole("button", { name: "Edit skill", exact: true }).click();
		await markdown.fill(`${updated}More.\n`);
		// Cancelling hands the keyboard back to the search, and discarding drops the draft itself.
		const search = page.getByPlaceholder("Search settings");
		await search.focus();
		await page.keyboard.type("r");
		await discard.waitFor();
		await page.keyboard.press("Escape");
		await discard.waitFor({ state: "detached" });
		expect(await search.evaluate((element) => element === document.activeElement)).toBe(true);
		await page.keyboard.type("r");
		await discard.getByRole("button", { name: "Discard", exact: true }).click();
		await markdown.waitFor({ state: "detached" });
		await search.fill("");
		await page.getByRole("button", { name: /^review/ }).click();
		await page.getByRole("button", { name: "Edit skill", exact: true }).click();
		expect(await markdown.inputValue()).toBe(updated);
		await markdown.fill(`${updated}More.\n`);
		await page.getByRole("button", { name: "Close settings", exact: true }).click();
		await discard.waitFor();
		expect(await closed()).toBe(0);
		await discard.getByRole("button", { name: "Discard", exact: true }).click();
		await page.waitForFunction(
			() => (window as unknown as { settingsClosed: number }).settingsClosed === 1,
		);
	} finally {
		await page.close();
	}
}, 60_000);

test("Marketplace checks and updates scoped installs without reloading sessions", async () => {
	const page = await suite.browser.newPage();
	try {
		await page.route(suite.origin, (route) =>
			route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }),
		);
		await page.goto(suite.origin);
		await page.evaluate(async () => {
			const load = (url: string) => import(url);
			(await load("/@react-refresh")).default.injectIntoGlobalHook(window);
			Object.assign(window, {
				$RefreshReg$: () => {},
				$RefreshSig$: () => (type: unknown) => type,
				__vite_plugin_react_preamble_installed__: true,
			});
			const React = (await load("/node_modules/.vite/deps/react.js")).default;
			const { createRoot } = (await load("/node_modules/.vite/deps/react-dom_client.js")).default;
			const { SettingsDialog } = await load("/src/components/SettingsDialog.tsx");
			const { useStore } = await load("/src/store.ts");
			let reads = 0;
			let version = "1.2.0";
			let checkedAt: string | undefined;
			const targets: unknown[] = [];
			Object.assign(window, { marketplaceTargets: targets });
			const resources = {
				skills: ["tools-review"],
				commands: ["tools-check"],
				agents: [],
				mcpServers: ["toolbox"],
				hooks: ["PreToolUse (Read)"],
				hookDetailsUnavailable: false,
			};
			useStore.setState({
				settingsCwd: "/project",
				loadProviderAuth: async () => {},
				sendPrompt: async (prompt: string) => {
					targets.push(prompt);
				},
				client: {
					send: async ({
						command,
						cwd,
						target,
					}: {
						command: string;
						cwd?: string;
						target?: { type: string };
					}) => {
						if (command !== "getMarketplaceInventory" && command !== "syncMarketplace") {
							return {
								agents: [],
								skills: [],
								entries: [],
								candidates: [],
								problems: [],
								signIns: [],
							};
						}
						if (cwd !== "/project") throw new Error("Wrong project");
						if (command === "getMarketplaceInventory" && reads++ === 0) {
							throw new Error("Could not read marketplaces.");
						}
						if (target) targets.push(target);
						if (target?.type === "catalog" && checkedAt) {
							return {
								inventory: {
									marketplaces: [],
									unreadableScopes: ["project"],
									problems: [{ scope: "project", message: "Could not read installed plugins." }],
								},
								problems: [],
								changedPlugins: false,
							};
						}
						if (target?.type === "catalog") checkedAt = "2026-04-06T10:00:00Z";
						const changedPlugins = target?.type === "plugin" && version !== "1.4.0";
						if (changedPlugins) version = "1.4.0";
						const inventory = {
							problems: [],
							marketplaces: [
								{
									name: "team-catalog",
									registered: true,
									scope: "global",
									plugins: [{ name: "toolkit", version: "1.4.0", installed: true, enabled: true }],
								},
								{
									registered: true,
									name: "team-catalog",
									scope: "project",
									checkedAt,
									plugins: [
										{
											name: "toolkit",
											version,
											installed: true,
											enabled: false,
											catalogVersion: version === "1.2.0" ? "1.4.0" : undefined,
											installedAt: "2026-03-20T14:00:00Z",
											updatedAt: "2026-04-04T10:00:00Z",
											unsupported: ["LSP servers"],
											resources,
										},
										{ name: "reports", installed: false },
									],
								},
							],
						};
						return target ? { inventory, problems: [], changedPlugins } : inventory;
					},
				},
			});
			createRoot(document.getElementById("root")).render(
				React.createElement(SettingsDialog, { onSet: () => {}, onClose: () => {} }),
			);
		});
		await page.getByRole("button", { name: "Extensions", exact: true }).click();
		await page.getByText("Could not read marketplaces.", { exact: true }).waitFor();
		await page.getByRole("button", { name: "Retry", exact: true }).click();
		const groups = page.locator(".marketplace-settings__group");
		await groups.nth(1).waitFor();
		expect(await groups.count()).toBe(2);
		const project = groups.filter({ hasText: "Repository" });
		await project
			.locator(".marketplace-settings__status")
			.getByText("Not installed", { exact: true })
			.waitFor();
		const row = project.locator("summary");
		expect(await row.textContent()).toContain("Disabled");
		expect(await row.textContent()).toContain("1.2.0");
		expect(await row.textContent()).toContain("Catalog: 1.4.0");
		await row.click();
		for (const name of [
			"tools-review",
			"tools-check",
			"toolbox",
			"PreToolUse (Read)",
			"LSP servers",
		]) {
			await project.getByText(name, { exact: true }).waitFor();
		}
		expect(
			await project
				.locator("details > div time")
				.evaluateAll((times) => times.map((time) => time.getAttribute("datetime"))),
		).toEqual(["2026-03-20T14:00:00Z", "2026-04-04T10:00:00Z"]);
		await page.getByPlaceholder("Search settings").fill("tools-review");
		expect(await groups.count()).toBe(1);
		expect(await page.getByText("reports", { exact: true }).count()).toBe(0);
		await page.getByPlaceholder("Search settings").fill("reports");
		expect(await row.count()).toBe(0);
		await project.getByRole("button", { name: "Refresh catalog", exact: true }).click();
		await project.locator('header time[datetime="2026-04-06T10:00:00Z"]').waitFor();
		await page.getByPlaceholder("Search settings").fill("tools-review");
		await row.click();
		await project.getByRole("button", { name: "Update plugin", exact: true }).click();
		await page.getByText("Reload open sessions to use updated plugins.", { exact: true }).waitFor();
		expect(await row.textContent()).toContain("1.4.0");
		expect(await row.textContent()).not.toContain("1.2.0");
		await project.getByRole("button", { name: "Update plugin", exact: true }).click();
		await page.getByText("No plugin update applied.", { exact: true }).waitFor();
		await project.getByRole("button", { name: "Refresh catalog", exact: true }).click();
		await page
			.getByText("Repository: Could not read installed plugins.", { exact: true })
			.waitFor();
		expect(await row.textContent()).toContain("1.4.0");
		expect(
			await page.evaluate(
				() => (window as unknown as { marketplaceTargets: unknown[] }).marketplaceTargets,
			),
		).toEqual([
			{ type: "due" },
			{ type: "catalog", scope: "project", marketplace: "team-catalog" },
			{ type: "plugin", scope: "project", marketplace: "team-catalog", plugin: "toolkit" },
			{ type: "plugin", scope: "project", marketplace: "team-catalog", plugin: "toolkit" },
			{ type: "catalog", scope: "project", marketplace: "team-catalog" },
		]);
	} finally {
		await page.close();
	}
}, 60_000);

test("Chat MCP management is shared and available before a conversation exists", async () => {
	const page = await suite.browser.newPage();
	try {
		await page.route(suite.origin, (route) =>
			route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }),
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
			const { SettingsDialog } = await load("/src/components/SettingsDialog.tsx");
			const { useStore } = await load("/src/store.ts");
			const requests: Record<string, unknown>[] = [];
			Object.assign(window, { chatMcpRequests: requests, setMcpContext: useStore.setState });
			const inventory = {
				config: {},
				candidates: [],
				problems: [],
				revision: "revision",
				entries: [
					{
						name: "shared",
						status: "ok",
						effective: { command: "shared-server" },
						occurrences: [
							{
								name: "shared",
								raw: { command: "shared-server" },
								path: "/agent/settings.json",
								layer: "global",
								scope: "global",
								winner: true,
								reason: "Global configuration",
							},
						],
					},
				],
			};
			useStore.setState({
				settingsCwd: null,
				settingsExperience: "chat",
				selectedSessionId: null,
				sessions: [],
				mcpStatus: {},
				loadProviderAuth: async () => {},
				client: {
					send: async (command: Record<string, unknown>) => {
						requests.push(command);
						if (command.command === "getMcpInventory" || command.command === "saveMcpOverride")
							return inventory;
						if (command.command === "listAgentsForDirectory") return { agents: [] };
						if (command.command === "listSkillsForDirectory")
							return { skills: [], directories: { global: "/agent/skills" } };
						throw new Error(`Unexpected command: ${command.command}`);
					},
				},
			});
			createRoot(document.getElementById("root")).render(
				React.createElement(SettingsDialog, { onSet: () => {}, onClose: () => {} }),
			);
		});
		await page.getByRole("button", { name: "Extensions", exact: true }).click();
		const row = page.getByRole("button", { name: /shared.*Configured/ });
		await row.waitFor();
		expect(
			await page.getByText("Open a conversation to see the MCP servers it can reach.").count(),
		).toBe(0);
		expect(await page.getByRole("button", { name: "Reload conversation tools" }).count()).toBe(0);
		await row.click();
		await page.getByRole("button", { name: "Edit configuration", exact: true }).click();
		await page.getByLabel("command", { exact: true }).fill("updated-shared-server");
		await page.getByRole("button", { name: "Save override", exact: true }).click();
		await page.waitForFunction(() =>
			(window as unknown as { chatMcpRequests: { command: string }[] }).chatMcpRequests.some(
				(request) => request.command === "saveMcpOverride",
			),
		);
		const requests = await page.evaluate(
			() => (window as unknown as { chatMcpRequests: Record<string, unknown>[] }).chatMcpRequests,
		);
		const mcpRequests = requests.filter(({ command }) => String(command).includes("Mcp"));
		expect(
			mcpRequests.every(
				(request) =>
					request.experience === "chat" &&
					request.cwd === undefined &&
					request.sessionId === undefined,
			),
		).toBe(true);
		expect(requests.find((request) => request.command === "saveMcpOverride")).toMatchObject({
			scope: "global",
			patch: { command: "updated-shared-server" },
		});
		await page.getByRole("button", { name: "Import servers", exact: true }).click();
		expect(await page.getByRole("combobox", { name: "Import scope" }).inputValue()).toBe("global");
		expect(await page.getByRole("option", { name: "Repository", exact: true }).count()).toBe(0);
		await page.getByRole("button", { name: "Cancel import", exact: true }).click();
		await page.evaluate(() =>
			(window as unknown as { setMcpContext: (state: unknown) => void }).setMcpContext({
				settingsExperience: "code",
				settingsCwd: "/code-project",
			}),
		);
		await page.waitForFunction(() =>
			(
				window as unknown as { chatMcpRequests: { command: string; cwd?: string }[] }
			).chatMcpRequests.some(
				(request) => request.command === "getMcpInventory" && request.cwd === "/code-project",
			),
		);
		await row.waitFor();
	} finally {
		await page.close();
	}
}, 60_000);
