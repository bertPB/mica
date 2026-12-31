import { join } from "node:path";
import type {
	AuthEvent,
	AuthInteraction,
	AuthPrompt,
	AuthType,
	Credential,
	Provider,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type {
	ProtocolError,
	ProviderAuthAccount,
	ProviderAuthDisabledAccount,
	ProviderAuthListResult,
	ProviderAuthPrompt,
	ProviderAuthProvider,
	ProviderAuthStartResult,
	ProviderAuthSubmitResult,
} from "@mica/protocol";
import { MicaError } from "@mica/protocol";

type ModelRuntimeLike = Pick<
	ModelRuntime,
	| "getProviders"
	| "getProviderAuthStatus"
	| "hasConfiguredAuth"
	| "checkAuth"
	| "listCredentials"
	| "login"
	| "logout"
>;

type LoginStep =
	| { kind: "auth"; url?: string; instructions?: string }
	| { kind: "prompt"; prompt: ProviderAuthPrompt }
	| { kind: "complete" };

type StepWaiter = {
	resolve: (step: LoginStep) => void;
	reject: (reason?: unknown) => void;
};

type SelectOption = Extract<AuthPrompt, { type: "select" }>["options"][number];

type InputWaiter = {
	resolve: (input: string) => void;
	reject: (reason?: unknown) => void;
	allowEmpty: boolean;
	selectOptions?: readonly SelectOption[];
	signal?: AbortSignal;
	onAbort?: () => void;
};

type LoginTerminal =
	| { status: "completed" }
	| { status: "failed"; error: ProtocolError }
	| { status: "canceled" };

type LoginFlow = {
	id: string;
	provider: Provider;
	runtime: ModelRuntimeLike;
	owner?: object;
	abort: AbortController;
	steps: LoginStep[];
	stepWaiters: StepWaiter[];
	inputWaiter?: InputWaiter;
	submitInFlight: boolean;
	credential?: Credential;
	notice?: string;
	terminal?: LoginTerminal;
	completion?: Promise<void>;
};

type ProviderLoginManagerOptions = {
	/** Base Pi's agent directory. Credentials are read from `<agentDir>/auth.json`. */
	agentDir?: string;
	/** Injected runtime for tests or a caller that already owns the same runtime. */
	modelRuntime?: ModelRuntimeLike;
	makeFlowId?: () => string;
	log?: (message: string) => void;
	/** Called once a credential is stored or removed, so model lists read before it can be dropped. */
	onCredentialsChanged?: () => void;
};

function stringProperty(value: object, name: string): string | undefined {
	const property = Reflect.get(value, name);
	return typeof property === "string" && property.length > 0 ? property : undefined;
}

function accountForCredential(
	credential: Credential | undefined,
): Omit<ProviderAuthAccount, "active"> | undefined {
	if (credential?.type !== "oauth") return undefined;
	const account: Omit<ProviderAuthAccount, "active"> = {
		...(stringProperty(credential, "email") ? { email: stringProperty(credential, "email") } : {}),
		...(stringProperty(credential, "accountId")
			? { accountId: stringProperty(credential, "accountId") }
			: {}),
		...(stringProperty(credential, "orgName")
			? { orgName: stringProperty(credential, "orgName") }
			: {}),
	};
	return Object.keys(account).length > 0 ? account : undefined;
}

function appendNotice(flow: LoginFlow, message: string): void {
	const trimmed = message.trim();
	if (trimmed.length === 0) return;
	flow.notice = flow.notice ? `${flow.notice}\n${trimmed}` : trimmed;
}

function takeNotice(flow: LoginFlow): string | undefined {
	const notice = flow.notice;
	flow.notice = undefined;
	return notice;
}

function combineInstructions(
	first: string | undefined,
	second: string | undefined,
): string | undefined {
	const instructions = [first, second]
		.map((value) => value?.trim())
		.filter((value): value is string => value !== undefined && value.length > 0);
	return instructions.length > 0 ? instructions.join("\n") : undefined;
}

function promptForResult(prompt: AuthPrompt, notice?: string): ProviderAuthPrompt {
	switch (prompt.type) {
		case "text":
		case "secret":
		case "manual_code":
			return {
				message: combineInstructions(notice, prompt.message) ?? prompt.message,
				...(prompt.placeholder !== undefined ? { placeholder: prompt.placeholder } : {}),
			};
		case "select": {
			const options = prompt.options
				.map((option) =>
					option.description
						? `${option.label} (${option.id}): ${option.description}`
						: `${option.label} (${option.id})`,
				)
				.join(", ");
			return {
				message:
					combineInstructions(
						notice,
						options.length > 0 ? `${prompt.message} Options: ${options}` : prompt.message,
					) ?? prompt.message,
				...(prompt.options[0] ? { placeholder: prompt.options[0].id } : {}),
			};
		}
	}
}

function selectedInput(input: string, options: readonly SelectOption[] | undefined): string {
	if (!options) return input;
	const trimmed = input.trim();
	const option = options.find(
		(entry) => entry.id === trimmed || entry.label.toLowerCase() === trimmed.toLowerCase(),
	);
	return option?.id ?? input;
}

function safeLoginError(
	provider: Provider,
	error: unknown,
	log: ((message: string) => void) | undefined,
): MicaError {
	const kind = error instanceof Error ? error.constructor.name : typeof error;
	log?.(`provider login failed for ${provider.id} (${kind})`);
	return new MicaError("internal", "provider login failed", { cause: error });
}

function loginTypeFor(provider: Provider): AuthType | undefined {
	if (provider.auth.oauth) return "oauth";
	if (provider.auth.apiKey?.login) return "api_key";
	return undefined;
}

/**
 * `available` is the provider's ability to perform an interactive login.
 * It is deliberately separate from `configured`, which comes from ModelRuntime's
 * auth checks and includes stored credentials and ambient configuration.
 */
function isLoginCapable(provider: Provider): boolean {
	return loginTypeFor(provider) !== undefined;
}

function waitForStep(flow: LoginFlow): Promise<LoginStep> {
	const step = flow.steps.shift();
	if (step) return Promise.resolve(step);
	const pending = Promise.withResolvers<LoginStep>();
	flow.stepWaiters.push({ resolve: pending.resolve, reject: pending.reject });
	return pending.promise;
}

function emitStep(flow: LoginFlow, step: LoginStep): void {
	const waiter = flow.stepWaiters.shift();
	if (waiter) waiter.resolve(step);
	else flow.steps.push(step);
}

function rejectSteps(flow: LoginFlow, reason: unknown): void {
	for (const waiter of flow.stepWaiters.splice(0)) waiter.reject(reason);
}

function releaseInputWaiter(flow: LoginFlow): InputWaiter | undefined {
	const waiter = flow.inputWaiter;
	flow.inputWaiter = undefined;
	if (waiter?.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
	return waiter;
}

function waitForInput(
	flow: LoginFlow,
	allowEmpty: boolean,
	signal?: AbortSignal,
	selectOptions?: readonly SelectOption[],
): Promise<string> {
	const pending = Promise.withResolvers<string>();
	const waiter: InputWaiter = {
		resolve: pending.resolve,
		reject: pending.reject,
		allowEmpty,
		...(signal ? { signal } : {}),
		...(selectOptions ? { selectOptions } : {}),
	};
	flow.inputWaiter = waiter;
	if (signal) {
		const onAbort = () => {
			if (flow.inputWaiter !== waiter) return;
			flow.inputWaiter = undefined;
			removePrompt(flow);
			waiter.reject(signal.reason ?? new Error("provider prompt canceled"));
		};
		waiter.onAbort = onAbort;
		signal.addEventListener("abort", onAbort, { once: true });
		if (signal.aborted) onAbort();
	}
	return pending.promise;
}

function rejectInput(flow: LoginFlow, reason: unknown): void {
	releaseInputWaiter(flow)?.reject(reason);
}

function removePrompt(flow: LoginFlow): void {
	const index = flow.steps.findIndex((step) => step.kind === "prompt");
	if (index >= 0) flow.steps.splice(index, 1);
}

function authStartResult(flow: LoginFlow, step: LoginStep): ProviderAuthStartResult {
	if (step.kind === "complete") {
		const account = accountForCredential(flow.credential);
		return {
			flowId: flow.id,
			provider: flow.provider.id,
			name: flow.provider.name,
			complete: true,
			type: flow.credential?.type ?? "oauth",
			...(account ? { account } : {}),
			...(flow.notice ? { instructions: flow.notice } : {}),
		};
	}
	return {
		flowId: flow.id,
		provider: flow.provider.id,
		name: flow.provider.name,
		complete: false,
		...(step.kind === "auth" && step.url ? { url: step.url } : {}),
		...(step.kind === "auth" && step.instructions ? { instructions: step.instructions } : {}),
		// Already the protocol shape: the step was mapped when it was emitted, and
		// that is the only place the pending notice is available to fold in.
		// Mapping it again would hand `promptForResult` a value with no `type` and
		// silently yield an undefined prompt, so the panel would show none.
		...(step.kind === "prompt" ? { prompt: step.prompt } : {}),
	};
}

function authSubmitResult(flow: LoginFlow, step: LoginStep): ProviderAuthSubmitResult {
	if (step.kind === "complete") {
		const account = accountForCredential(flow.credential);
		return {
			provider: flow.provider.id,
			complete: true,
			type: flow.credential?.type ?? "oauth",
			...(account ? { account } : {}),
			...(flow.notice ? { instructions: flow.notice } : {}),
		};
	}
	if (step.kind === "prompt") {
		return { provider: flow.provider.id, complete: false, prompt: step.prompt };
	}
	return {
		provider: flow.provider.id,
		complete: false,
		...(step.url ? { url: step.url } : {}),
		...(step.instructions ? { instructions: step.instructions } : {}),
	};
}

export class ProviderLoginManager {
	readonly #agentDir: string | undefined;
	readonly #modelRuntime: ModelRuntimeLike | undefined;
	readonly #makeFlowId: () => string;
	readonly #log: ((message: string) => void) | undefined;
	readonly #onCredentialsChanged: (() => void) | undefined;
	#runtimePromise: Promise<ModelRuntimeLike> | undefined;
	#pending: LoginFlow | undefined;
	#starting = false;
	#startingOwner: object | undefined;
	#startingCanceled = false;

	constructor(options: ProviderLoginManagerOptions) {
		this.#agentDir = options.agentDir;
		this.#modelRuntime = options.modelRuntime;
		this.#makeFlowId = options.makeFlowId ?? (() => crypto.randomUUID());
		this.#log = options.log;
		this.#onCredentialsChanged = options.onCredentialsChanged;
	}

	async #runtime(): Promise<ModelRuntimeLike> {
		if (this.#modelRuntime) return this.#modelRuntime;
		if (!this.#runtimePromise) {
			const paths =
				this.#agentDir !== undefined
					? {
							authPath: join(this.#agentDir, "auth.json"),
							modelsPath: join(this.#agentDir, "models.json"),
						}
					: {};
			this.#runtimePromise = ModelRuntime.create({
				...paths,
				allowModelNetwork: false,
				refreshOnCreate: false,
			}).catch((error) => {
				this.#runtimePromise = undefined;
				throw error;
			});
		}
		return this.#runtimePromise;
	}

	async list(): Promise<ProviderAuthListResult> {
		const runtime = await this.#runtime();
		const providers = runtime.getProviders().filter(isLoginCapable);
		const credentials = await runtime.listCredentials();
		const storedProviders = new Set(credentials.map((credential) => credential.providerId));
		const entries: ProviderAuthProvider[] = await Promise.all(
			providers.map(async (provider) => {
				const [checked, status] = await Promise.all([
					runtime.checkAuth(provider.id),
					Promise.resolve(runtime.getProviderAuthStatus(provider.id)),
				]);
				const configured =
					checked !== undefined || status.configured || runtime.hasConfiguredAuth(provider.id);
				return {
					id: provider.id,
					name: provider.name,
					available: true,
					configured,
					// Base Pi stores one opaque credential per provider, not account pools.
					accounts: configured && storedProviders.has(provider.id) ? [{ active: true }] : [],
					disabledAccounts: [] satisfies ProviderAuthDisabledAccount[],
				};
			}),
		);
		return { providers: entries };
	}

	async start(providerId: string, owner?: object): Promise<ProviderAuthStartResult> {
		if (this.#starting || this.#pending) {
			throw new MicaError("invalid_state", "a provider login is already in progress");
		}

		this.#starting = true;
		this.#startingOwner = owner;
		this.#startingCanceled = false;
		let flow: LoginFlow | undefined;
		try {
			const runtime = await this.#runtime();
			if (this.#startingCanceled) {
				throw new MicaError("invalid_state", "provider login was canceled");
			}
			const provider = runtime.getProviders().find((entry) => entry.id === providerId);
			if (!provider || !isLoginCapable(provider)) {
				throw new MicaError("invalid_request", `provider ${providerId} does not support login`);
			}
			flow = {
				id: this.#makeFlowId(),
				provider,
				runtime,
				owner,
				abort: new AbortController(),
				steps: [],
				stepWaiters: [],
				submitInFlight: false,
			};
			this.#pending = flow;
			flow.completion = this.#run(flow);
			void flow.completion.catch(() => undefined);
			const step = await waitForStep(flow);
			if (step.kind === "complete") this.#pending = undefined;
			return authStartResult(flow, step);
		} catch (error) {
			if (flow && this.#pending === flow) await this.cancel(flow.id, flow.owner);
			throw error;
		} finally {
			this.#starting = false;
			this.#startingOwner = undefined;
			this.#startingCanceled = false;
		}
	}

	async #run(flow: LoginFlow): Promise<void> {
		try {
			const loginType = loginTypeFor(flow.provider);
			if (!loginType) throw new Error(`provider ${flow.provider.id} has no login method`);
			const interaction: AuthInteraction = {
				signal: flow.abort.signal,
				prompt: async (prompt) => {
					const notice = takeNotice(flow);
					const nextPrompt = promptForResult(prompt, notice);
					emitStep(flow, { kind: "prompt", prompt: nextPrompt });
					return waitForInput(
						flow,
						false,
						prompt.signal,
						prompt.type === "select" ? prompt.options : undefined,
					);
				},
				notify: (event: AuthEvent) => {
					switch (event.type) {
						case "auth_url": {
							const instructions = combineInstructions(takeNotice(flow), event.instructions);
							emitStep(flow, {
								kind: "auth",
								url: event.url,
								...(instructions ? { instructions } : {}),
							});
							return;
						}
						case "device_code": {
							const instructions = [
								`Device code: ${event.userCode}`,
								event.expiresInSeconds !== undefined
									? `Expires in ${event.expiresInSeconds} seconds.`
									: undefined,
							]
								.filter((value): value is string => value !== undefined)
								.join(" ");
							// One read, because `takeNotice` clears the notice as it returns it.
							// Reading it twice threw away anything a provider said just before
							// sending the code, which is usually the sentence telling the user
							// where to type it.
							const combined = combineInstructions(takeNotice(flow), instructions);
							emitStep(flow, {
								kind: "auth",
								url: event.verificationUri,
								...(combined ? { instructions: combined } : {}),
							});
							return;
						}
						case "info":
							appendNotice(
								flow,
								[
									event.message,
									...(event.links ?? []).map((link) =>
										link.label ? `${link.label}: ${link.url}` : link.url,
									),
								].join("\n"),
							);
							return;
						case "progress":
							appendNotice(flow, event.message);
							return;
					}
				},
			};
			flow.credential = await flow.runtime.login(flow.provider.id, loginType, interaction);
			if (flow.terminal) return;
			flow.terminal = { status: "completed" };
			this.#onCredentialsChanged?.();
			rejectInput(flow, new Error("provider login completed"));
			emitStep(flow, { kind: "complete" });
		} catch (error) {
			if (flow.terminal?.status === "canceled") return;
			const safeError = safeLoginError(flow.provider, error, this.#log);
			flow.terminal = { status: "failed", error: safeError.toProtocol() };
			rejectInput(flow, safeError);
			rejectSteps(flow, safeError);
			throw safeError;
		} finally {
			if (this.#pending === flow && flow.terminal?.status !== "completed")
				this.#pending = undefined;
		}
	}

	async remove(providerId: string): Promise<void> {
		const runtime = await this.#runtime();
		await runtime.logout(providerId);
		this.#onCredentialsChanged?.();
	}

	async submit(flowId: string, input: string, owner?: object): Promise<ProviderAuthSubmitResult> {
		const flow = this.#pending;
		if (!flow || flow.id !== flowId) {
			throw new MicaError("invalid_state", "provider login is no longer active");
		}
		if (flow.owner !== owner) {
			throw new MicaError("invalid_state", "provider login is no longer active");
		}
		if (flow.terminal?.status === "completed") {
			this.#pending = undefined;
			return authSubmitResult(flow, { kind: "complete" });
		}
		if (flow.terminal) {
			throw new MicaError("invalid_state", "provider login is no longer active");
		}
		if (flow.submitInFlight) {
			throw new MicaError("invalid_state", "provider login is already processing input");
		}
		const waiter = flow.inputWaiter;
		if (!waiter) {
			throw new MicaError("invalid_state", "provider login is not waiting for input");
		}
		if (!waiter.allowEmpty && input.trim().length === 0) {
			throw new MicaError("invalid_request", "this provider needs a value");
		}

		flow.submitInFlight = true;
		releaseInputWaiter(flow);
		removePrompt(flow);
		try {
			waiter.resolve(selectedInput(input, waiter.selectOptions));
			return authSubmitResult(flow, await waitForStep(flow));
		} finally {
			flow.submitInFlight = false;
		}
	}

	async cancel(flowId: string, owner?: object): Promise<{ canceled: boolean }> {
		const flow = this.#pending;
		if (!flow || flow.id !== flowId) return { canceled: false };
		if (flow.owner !== owner) return { canceled: false };
		if (flow.terminal) {
			this.#pending = undefined;
			return { canceled: false };
		}
		flow.terminal = { status: "canceled" };
		const error = new Error("provider login canceled");
		rejectInput(flow, error);
		rejectSteps(flow, error);
		flow.abort.abort();
		await flow.completion?.catch(() => undefined);
		return { canceled: true };
	}

	async cancelForOwner(owner: object): Promise<void> {
		const flow = this.#pending;
		if (flow) {
			if (flow.owner !== owner) return;
			await this.cancel(flow.id, owner);
			return;
		}
		if (this.#starting && this.#startingOwner === owner) this.#startingCanceled = true;
	}

	async stop(): Promise<void> {
		const flow = this.#pending;
		if (!flow) return;
		if (flow.terminal?.status === "completed") {
			this.#pending = undefined;
			return;
		}
		await this.cancel(flow.id, flow.owner);
	}
}
