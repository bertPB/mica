import { describe, expect, test } from "bun:test";
import type {
	ApiKeyAuth,
	AuthCheck,
	AuthPrompt,
	Credential,
	CredentialInfo,
	OAuthAuth,
	Provider,
	ProviderAuth,
} from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { ProviderLoginManager } from "./provider-login.ts";

type ProviderLoginRuntime = Pick<
	ModelRuntime,
	| "getProviders"
	| "getProviderAuthStatus"
	| "hasConfiguredAuth"
	| "checkAuth"
	| "listCredentials"
	| "login"
	| "logout"
>;
type RuntimeOptions = {
	providers?: readonly Provider[];
	statuses?: Readonly<Record<string, { configured: boolean }>>;
	configured?: Readonly<Record<string, true>>;
	checks?: Readonly<Record<string, AuthCheck | undefined>>;
	credentials?: readonly CredentialInfo[];
	login?: ProviderLoginRuntime["login"];
	logout?: ProviderLoginRuntime["logout"];
};

const PLACEHOLDER_ACCESS = "test-only-access-placeholder";
const PLACEHOLDER_REFRESH = "test-only-refresh-placeholder";
const PLACEHOLDER_API_KEY = "test-only-api-key-placeholder";

function providerWithAuth(id: string, name: string, auth: ProviderAuth): Provider {
	return {
		id,
		name,
		auth,
		getModels: () => [],
		stream: () => {
			throw new Error("provider stream fixture is not used");
		},
		streamSimple: () => {
			throw new Error("provider stream fixture is not used");
		},
	};
}

function oauthProvider(id: string, name: string): Provider {
	const auth: OAuthAuth = {
		name: `${name} OAuth`,
		login: async () => {
			throw new Error("provider fixture login is not used");
		},
		refresh: async (credential) => credential,
		toAuth: async () => ({}),
	};
	return providerWithAuth(id, name, { oauth: auth });
}

function apiKeyProvider(id: string, name: string): Provider {
	const auth: ApiKeyAuth = {
		name: `${name} API key`,
		login: async () => {
			throw new Error("provider fixture login is not used");
		},
		resolve: async () => undefined,
	};
	return providerWithAuth(id, name, { apiKey: auth });
}

function ambientOnlyProvider(id: string, name: string): Provider {
	const auth: ApiKeyAuth = {
		name: `${name} ambient configuration`,
		resolve: async () => undefined,
	};
	return providerWithAuth(id, name, { apiKey: auth });
}

function oauthCredential(
	metadata: { email?: string; accountId?: string; orgName?: string } = {},
): Credential {
	return {
		type: "oauth",
		refresh: PLACEHOLDER_REFRESH,
		access: PLACEHOLDER_ACCESS,
		expires: 4_000_000_000_000,
		...metadata,
	};
}

function apiKeyCredential(): Credential {
	return { type: "api_key", key: PLACEHOLDER_API_KEY };
}

function runtimeFor(options: RuntimeOptions = {}): ProviderLoginRuntime {
	const providers = options.providers ?? [oauthProvider("default", "Default")];
	const statuses = options.statuses ?? {};
	const configured = options.configured ?? {};
	const checks = options.checks ?? {};
	const credentials = options.credentials ?? [];
	const login =
		options.login ??
		(async () => {
			throw new Error("test runtime login is not configured");
		});
	return {
		getProviders: () => providers,
		getProviderAuthStatus: (providerId) => statuses[providerId] ?? { configured: false },
		hasConfiguredAuth: (providerId) => configured[providerId] === true,
		checkAuth: async (providerId) => checks[providerId],
		listCredentials: async () => credentials,
		login,
		logout: options.logout ?? (async () => undefined),
	};
}

function flowId(number: number): string {
	return `00000000-0000-4000-8000-${number.toString(16).padStart(12, "0")}`;
}

describe("ProviderLoginManager", () => {
	test("lists only interactive providers and derives configured account state", async () => {
		const stored = oauthProvider("stored", "Stored OAuth");
		const ambient = apiKeyProvider("ambient", "Ambient Key");
		const ambientFlag = apiKeyProvider("ambient-flag", "Ambient Flag");
		const unconfigured = oauthProvider("unconfigured", "Unconfigured OAuth");
		const ambientOnly = ambientOnlyProvider("ambient-only", "Ambient Only");
		const manager = new ProviderLoginManager({
			modelRuntime: runtimeFor({
				providers: [stored, ambient, ambientFlag, unconfigured, ambientOnly],
				checks: {
					stored: { type: "oauth", source: "stored" },
				},
				statuses: {
					ambient: { configured: true },
					ambientOnly: { configured: true },
				},
				configured: { "ambient-flag": true },
				credentials: [
					{ providerId: "stored", type: "oauth" },
					{ providerId: "stored", type: "oauth" },
				],
			}),
		});

		await expect(manager.list()).resolves.toEqual({
			providers: [
				{
					id: "stored",
					name: "Stored OAuth",
					available: true,
					configured: true,
					accounts: [{ active: true }],
					disabledAccounts: [],
				},
				{
					id: "ambient",
					name: "Ambient Key",
					available: true,
					configured: true,
					accounts: [],
					disabledAccounts: [],
				},
				{
					id: "ambient-flag",
					name: "Ambient Flag",
					available: true,
					configured: true,
					accounts: [],
					disabledAccounts: [],
				},
				{
					id: "unconfigured",
					name: "Unconfigured OAuth",
					available: true,
					configured: false,
					accounts: [],
					disabledAccounts: [],
				},
			],
		});
	});

	test("maps every AuthPrompt variant and accepts the submitted value", async () => {
		const cases: Array<{
			id: string;
			prompt: AuthPrompt;
			expectedPrompt: { message: string; placeholder?: string };
			submitted: string;
			received: string;
		}> = [
			{
				id: "text",
				prompt: { type: "text", message: "Workspace", placeholder: "team-name" },
				expectedPrompt: { message: "Workspace", placeholder: "team-name" },
				submitted: "team-name",
				received: "team-name",
			},
			{
				id: "secret",
				prompt: { type: "secret", message: "API key", placeholder: "key-value" },
				expectedPrompt: { message: "API key", placeholder: "key-value" },
				submitted: "test-only-key-input",
				received: "test-only-key-input",
			},
			{
				id: "select",
				prompt: {
					type: "select",
					message: "Region",
					options: [
						{ id: "us", label: "United States", description: "North America" },
						{ id: "eu", label: "Europe" },
					],
				},
				expectedPrompt: {
					message: "Region Options: United States (us): North America, Europe (eu)",
					placeholder: "us",
				},
				submitted: "Europe",
				received: "eu",
			},
			{
				id: "manual-code",
				prompt: { type: "manual_code", message: "Callback code", placeholder: "code-value" },
				expectedPrompt: { message: "Callback code", placeholder: "code-value" },
				submitted: "test-only-code-input",
				received: "test-only-code-input",
			},
		];

		for (const [index, testCase] of cases.entries()) {
			const provider = oauthProvider(testCase.id, `Prompt ${testCase.id}`);
			const manager = new ProviderLoginManager({
				modelRuntime: runtimeFor({
					providers: [provider],
					login: async (_provider, type, interaction) => {
						expect(type).toBe("oauth");
						const received = await interaction.prompt(testCase.prompt);
						expect(received).toBe(testCase.received);
						return oauthCredential();
					},
				}),
				makeFlowId: () => flowId(index + 1),
			});

			const started = await manager.start(testCase.id);
			expect(started).toMatchObject({
				flowId: flowId(index + 1),
				provider: testCase.id,
				name: `Prompt ${testCase.id}`,
				complete: false,
				prompt: testCase.expectedPrompt,
			});
			await expect(manager.submit(started.flowId, testCase.submitted)).resolves.toMatchObject({
				provider: testCase.id,
				complete: true,
				type: "oauth",
			});
		}
	});

	test("maps browser redirect events and completes after callback input", async () => {
		const callbackInput = "https://callback.example.test/?code=test-only-callback";
		const provider = oauthProvider("browser", "Browser OAuth");
		const manager = new ProviderLoginManager({
			modelRuntime: runtimeFor({
				providers: [provider],
				checks: { browser: { type: "oauth", source: "stored" } },
				credentials: [{ providerId: "browser", type: "oauth" }],
				login: async (_provider, type, interaction) => {
					expect(type).toBe("oauth");
					interaction.notify({
						type: "info",
						message: "Open the sign-in page.",
						links: [{ label: "Help", url: "https://docs.example.test/provider" }],
					});
					interaction.notify({ type: "progress", message: "Waiting for redirect." });
					interaction.notify({
						type: "auth_url",
						url: "https://login.example.test/authorize",
						instructions: "Complete sign-in.",
					});
					const input = await interaction.prompt({
						type: "manual_code",
						message: "Paste the callback URL",
						placeholder: "https://callback.example.test/",
					});
					expect(input).toBe(callbackInput);
					return oauthCredential({
						email: "user@example.test",
						accountId: "account-1",
						orgName: "Example",
					});
				},
			}),
			makeFlowId: () => flowId(10),
		});

		const started = await manager.start("browser");
		expect(started).toEqual({
			flowId: flowId(10),
			provider: "browser",
			name: "Browser OAuth",
			complete: false,
			url: "https://login.example.test/authorize",
			instructions:
				"Open the sign-in page.\nHelp: https://docs.example.test/provider\nWaiting for redirect.\nComplete sign-in.",
		});

		const completed = await manager.submit(started.flowId, callbackInput);
		expect(completed).toEqual({
			provider: "browser",
			complete: true,
			type: "oauth",
			account: { email: "user@example.test", accountId: "account-1", orgName: "Example" },
		});
		expect(JSON.stringify(completed)).not.toContain(PLACEHOLDER_ACCESS);
		expect(JSON.stringify(completed)).not.toContain(PLACEHOLDER_REFRESH);

		const listed = await manager.list();
		const listedProvider = listed.providers[0];
		expect(listedProvider).toEqual({
			id: "browser",
			name: "Browser OAuth",
			available: true,
			configured: true,
			accounts: [{ active: true }],
			disabledAccounts: [],
		});
		expect(JSON.stringify(listedProvider)).not.toContain(PLACEHOLDER_ACCESS);
		expect(JSON.stringify(listedProvider)).not.toContain(PLACEHOLDER_REFRESH);
	});

	test("maps a device-code AuthEvent and accepts a following prompt", async () => {
		const provider = oauthProvider("device", "Device OAuth");
		const manager = new ProviderLoginManager({
			modelRuntime: runtimeFor({
				providers: [provider],
				login: async (_provider, type, interaction) => {
					expect(type).toBe("oauth");
					interaction.notify({
						type: "device_code",
						userCode: "TEST-DEVICE-CODE",
						verificationUri: "https://login.example.test/device",
						intervalSeconds: 5,
						expiresInSeconds: 300,
					});
					const input = await interaction.prompt({
						type: "text",
						message: "Confirm the device login",
						placeholder: "yes",
					});
					expect(input).toBe("yes");
					return oauthCredential();
				},
			}),
			makeFlowId: () => flowId(11),
		});

		const started = await manager.start("device");
		expect(started).toEqual({
			flowId: flowId(11),
			provider: "device",
			name: "Device OAuth",
			complete: false,
			url: "https://login.example.test/device",
			instructions: "Device code: TEST-DEVICE-CODE Expires in 300 seconds.",
		});
		await expect(manager.submit(started.flowId, "yes")).resolves.toEqual({
			provider: "device",
			complete: true,
			type: "oauth",
		});
	});

	/*
	 * A provider usually says where to type the code just before it sends one.
	 * `takeNotice` clears the notice as it returns it, so reading it twice dropped
	 * that sentence and the user saw a bare code with nowhere to put it.
	 */
	test("keeps a notice that arrives before the device code", async () => {
		const provider = oauthProvider("device-notice", "Device Notice OAuth");
		const manager = new ProviderLoginManager({
			modelRuntime: runtimeFor({
				providers: [provider],
				login: async (_provider, _type, interaction) => {
					interaction.notify({ type: "info", message: "Open the device page." });
					interaction.notify({
						type: "device_code",
						userCode: "TEST-DEVICE-CODE",
						verificationUri: "https://login.example.test/device",
						intervalSeconds: 5,
					});
					await interaction.prompt({ type: "text", message: "Confirm" });
					return oauthCredential();
				},
			}),
			makeFlowId: () => flowId(12),
		});

		const started = await manager.start("device-notice");
		expect(started.instructions).toBe("Open the device page.\nDevice code: TEST-DEVICE-CODE");
	});

	test("returns a sanitized error when login fails", async () => {
		const log: string[] = [];
		const provider = oauthProvider("failing", "Failing OAuth");
		const manager = new ProviderLoginManager({
			modelRuntime: runtimeFor({
				providers: [provider],
				login: async () => {
					throw new Error("test-only login failure detail");
				},
			}),
			log: (message) => log.push(message),
			onCredentialsChanged: () => log.push("onCredentialsChanged"),
		});

		await expect(manager.start("failing")).rejects.toMatchObject({
			code: "internal",
			message: "provider login failed",
		});
		expect(log).toEqual(["provider login failed for failing (Error)"]);
	});

	test("allows only one login flow at a time", async () => {
		const loginEntered = Promise.withResolvers<void>();
		const loginAborted = Promise.withResolvers<void>();
		const provider = oauthProvider("single", "Single OAuth");
		const manager = new ProviderLoginManager({
			modelRuntime: runtimeFor({
				providers: [provider],
				login: async (_provider, _type, interaction) => {
					loginEntered.resolve();
					const signal = interaction.signal;
					if (!signal) throw new Error("the runtime interaction has no signal");
					signal.addEventListener("abort", () => loginAborted.resolve(), { once: true });
					await loginAborted.promise;
					return oauthCredential();
				},
			}),
			makeFlowId: () => flowId(20),
		});

		const first = manager.start("single");
		await loginEntered.promise;
		await expect(manager.start("single")).rejects.toMatchObject({
			code: "invalid_state",
			message: "a provider login is already in progress",
		});
		await manager.stop();
		await expect(first).rejects.toThrow("provider login canceled");
	});

	test("cancels a pending flow only for its owner", async () => {
		const owner = {};
		const loginEntered = Promise.withResolvers<void>();
		const loginAborted = Promise.withResolvers<void>();
		let wasAborted = false;
		const provider = oauthProvider("owner", "Owner OAuth");
		const manager = new ProviderLoginManager({
			modelRuntime: runtimeFor({
				providers: [provider],
				login: async (_provider, _type, interaction) => {
					loginEntered.resolve();
					const signal = interaction.signal;
					if (!signal) throw new Error("the runtime interaction has no signal");
					signal.addEventListener(
						"abort",
						() => {
							wasAborted = true;
							loginAborted.resolve();
						},
						{ once: true },
					);
					await loginAborted.promise;
					return oauthCredential();
				},
			}),
			makeFlowId: () => flowId(21),
		});

		const first = manager.start("owner", owner);
		await loginEntered.promise;
		await manager.cancelForOwner({});
		expect(wasAborted).toBe(false);
		await manager.cancelForOwner(owner);
		await expect(first).rejects.toThrow("provider login canceled");
		expect(wasAborted).toBe(true);
	});

	test("stop aborts a pending login regardless of owner", async () => {
		const owner = {};
		const loginEntered = Promise.withResolvers<void>();
		const loginAborted = Promise.withResolvers<void>();
		let wasAborted = false;
		const provider = oauthProvider("stoppable", "Stoppable OAuth");
		const manager = new ProviderLoginManager({
			modelRuntime: runtimeFor({
				providers: [provider],
				login: async (_provider, _type, interaction) => {
					loginEntered.resolve();
					const signal = interaction.signal;
					if (!signal) throw new Error("the runtime interaction has no signal");
					signal.addEventListener(
						"abort",
						() => {
							wasAborted = true;
							loginAborted.resolve();
						},
						{ once: true },
					);
					await loginAborted.promise;
					return oauthCredential();
				},
			}),
			makeFlowId: () => flowId(22),
		});

		const first = manager.start("stoppable", owner);
		await loginEntered.promise;
		await manager.stop();
		await expect(first).rejects.toThrow("provider login canceled");
		expect(wasAborted).toBe(true);
	});

	test("cancels startup before the runtime begins login", async () => {
		const owner = {};
		let loginCalled = false;
		const provider = oauthProvider("startup", "Startup OAuth");
		const manager = new ProviderLoginManager({
			modelRuntime: runtimeFor({
				providers: [provider],
				login: async () => {
					loginCalled = true;
					return oauthCredential();
				},
			}),
			makeFlowId: () => flowId(23),
		});

		const first = manager.start("startup", owner);
		await manager.cancelForOwner(owner);
		await expect(first).rejects.toMatchObject({
			code: "invalid_state",
			message: "provider login was canceled",
		});
		expect(loginCalled).toBe(false);
	});

	test("cancels a flow waiting for its first step", async () => {
		const owner = {};
		const loginEntered = Promise.withResolvers<void>();
		const loginAborted = Promise.withResolvers<void>();
		let wasAborted = false;
		const provider = oauthProvider("waiting", "Waiting OAuth");
		const manager = new ProviderLoginManager({
			modelRuntime: runtimeFor({
				providers: [provider],
				login: async (_provider, _type, interaction) => {
					loginEntered.resolve();
					const signal = interaction.signal;
					if (!signal) throw new Error("the runtime interaction has no signal");
					signal.addEventListener(
						"abort",
						() => {
							wasAborted = true;
							loginAborted.resolve();
						},
						{ once: true },
					);
					await loginAborted.promise;
					return oauthCredential();
				},
			}),
			makeFlowId: () => flowId(24),
		});

		const first = manager.start("waiting", owner);
		const firstOutcome = first.then(
			(result) => ({ result }),
			(error: unknown) => ({ error }),
		);
		await loginEntered.promise;
		await expect(manager.cancel(flowId(24), {})).resolves.toEqual({ canceled: false });
		await expect(manager.cancel(flowId(24), owner)).resolves.toEqual({ canceled: true });
		await expect(firstOutcome).resolves.toMatchObject({
			error: { message: "provider login canceled" },
		});
		expect(wasAborted).toBe(true);
	});

	test("does not expose an api-key credential in provider auth results", async () => {
		const provider = apiKeyProvider("api-key", "API Key");
		let logins = 0;
		const manager = new ProviderLoginManager({
			modelRuntime: runtimeFor({
				providers: [provider],
				checks: { "api-key": { type: "api_key", source: "stored" } },
				credentials: [{ providerId: "api-key", type: "api_key" }],
				login: async (_provider, type, interaction) => {
					expect(type).toBe("api_key");
					await interaction.prompt({ type: "secret", message: "Enter the API key" });
					return apiKeyCredential();
				},
			}),
			makeFlowId: () => flowId(30),
			onCredentialsChanged: () => {
				logins += 1;
			},
		});

		const started = await manager.start("api-key");
		expect(started).toMatchObject({
			flowId: flowId(30),
			provider: "api-key",
			name: "API Key",
			complete: false,
			prompt: { message: "Enter the API key" },
		});
		const completed = await manager.submit(started.flowId, "test-only-input");
		expect(completed).toEqual({ provider: "api-key", complete: true, type: "api_key" });
		expect(logins).toBe(1);
		expect(JSON.stringify(completed)).not.toContain(PLACEHOLDER_API_KEY);

		const listed = await manager.list();
		const listedProvider = listed.providers[0];
		expect(listedProvider).toEqual({
			id: "api-key",
			name: "API Key",
			available: true,
			configured: true,
			accounts: [{ active: true }],
			disabledAccounts: [],
		});
		expect(JSON.stringify(listedProvider)).not.toContain(PLACEHOLDER_API_KEY);
	});

	test("removes a stored credential and drops model lists read before it", async () => {
		const events: string[] = [];
		const manager = new ProviderLoginManager({
			modelRuntime: runtimeFor({
				logout: async (providerId) => {
					events.push(`logout ${providerId}`);
				},
			}),
			onCredentialsChanged: () => events.push("changed"),
		});

		await manager.remove("default");
		expect(events).toEqual(["logout default", "changed"]);
	});
});
