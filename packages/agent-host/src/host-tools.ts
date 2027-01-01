import { createEditToolDefinition, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import type { HostToolSpec } from "./wire.ts";

const prepareEditArguments = createEditToolDefinition(process.cwd()).prepareArguments;

/**
 * Models do leave a required argument out, and Pi refuses such a call. A command without its
 * words still runs; the stored call stays as the model wrote it.
 */
export function withDescription(args: unknown): unknown {
	const given = args as { description?: unknown } | null;
	return typeof given !== "object" || typeof given?.description === "string"
		? args
		: { ...given, description: "" };
}

export type HostToolContext = {
	/** Manager-assigned child runtime id, when this is a subagent call. */
	agentId?: string;
	/** Working directory selected by that runtime. */
	cwd: string;
};

export type HostToolCall = {
	callId: string;
	name: string;
	arguments: unknown;
	agentId?: string;
	cwd?: string;
};
export type HostToolCallSink = (call: HostToolCall) => void;

/** Keep concurrent parent/child calls distinct without putting context in model args. */
export function scopedHostToolCallId(agentId: string | undefined, callId: string): string {
	const encodedCallId = encodeURIComponent(callId);
	return agentId === undefined
		? `parent:${encodedCallId}`
		: `child:${encodeURIComponent(agentId)}:${encodedCallId}`;
}

/** An image already in the shape pi's tool results use. */
type ToolImageContent = { type: "image"; mimeType: string; data: string };

type ToolResult = {
	output: string;
	isError: boolean;
	/** Structured payload for whoever is watching. The model never sees it. */
	details?: unknown;
	/** Pictures the model asked to be shown. Absent is the normal case. */
	images?: ToolImageContent[];
	terminate?: boolean;
};

type HostToolResult = {
	/**
	 * Text, then any images.
	 *
	 * Text first because it says what the picture is, and a model reading the image
	 * without that has to guess whether it is the whole page or one element.
	 */
	content: Array<{ type: "text"; text: string } | ToolImageContent>;
	/**
	 * Structured payload beside the text.
	 *
	 * Was pinned to `undefined`, which is what silently voided a server tool's
	 * ability to say anything a client could render. `edit` returns its diff here.
	 */
	details: unknown;
	isError?: boolean;
	/** Stop the agent loop after this batch; pi-agent-core honours it when every result in the batch sets it. */
	terminate?: boolean;
};

type PendingCall = {
	resolve: (result: ToolResult) => void;
	reject: (error: unknown) => void;
	acceptHandoff?: () => void;
	onUpdate?: (partial: HostToolResult) => void;
};

function schemaFromSpec(spec: HostToolSpec): TSchema {
	// HostToolSpec is validated by the socket boundary; the SDK requires the same JSON
	// Schema object as a TypeBox TSchema, but cannot express that structural contract.
	const schema: unknown = spec.parameters;
	return schema as TSchema;
}

/** The edit tool of a PC takes oldText and newText themselves, and refuses them folded into `edits`. */
function takesEdits({ parameters }: HostToolSpec): boolean {
	const { properties } = parameters as { properties?: object };
	return properties !== undefined && "edits" in properties;
}

function abortError(reason: string): Error {
	const error = new Error(reason);
	error.name = "AbortError";
	return error;
}

/** Registers server-owned tools and waits for their tool.result replies. */
export class HostToolBridge {
	#specs = new Map<string, HostToolSpec>();
	#pending = new Map<string, PendingCall>();
	#sink: HostToolCallSink;
	#authorize: (name: string, context?: HostToolContext) => void;

	constructor(
		specs: readonly HostToolSpec[],
		sink: HostToolCallSink,
		authorize: (name: string, context?: HostToolContext) => void = () => {},
		private readonly requestHandoff?: (callId: string) => void,
	) {
		this.#sink = sink;
		this.#authorize = authorize;
		this.setSpecs(specs);
	}

	setSpecs(specs: readonly HostToolSpec[]): void {
		this.#specs.clear();
		for (const spec of specs) {
			if (spec.name.length > 0) this.#specs.set(spec.name, spec);
		}
	}

	get names(): string[] {
		return [...this.#specs.keys()];
	}

	definitions(context?: HostToolContext, names?: readonly string[]): ToolDefinition[] {
		const selected = names === undefined ? undefined : new Set(names);
		return [...this.#specs.values()]
			.filter((spec) => selected === undefined || selected.has(spec.name))
			.map((spec) => {
				const parameters = schemaFromSpec(spec);
				const definition: ToolDefinition = {
					name: spec.name,
					label: spec.label ?? spec.name,
					description: spec.description,
					...(spec.promptSnippet === undefined ? {} : { promptSnippet: spec.promptSnippet }),
					...(spec.promptGuidelines === undefined
						? {}
						: { promptGuidelines: spec.promptGuidelines }),
					...(spec.sequential ? { executionMode: "sequential" as const } : {}),
					parameters,
					...(spec.name === "edit" && takesEdits(spec)
						? { prepareArguments: prepareEditArguments }
						: {}),
					...(spec.name === "powershell" ? { prepareArguments: withDescription } : {}),
					execute: async (toolCallId, args, signal, onUpdate) =>
						this.execute(spec.name, toolCallId, args, signal, context, onUpdate),
				};
				return definition;
			});
	}

	resolve(
		callId: string,
		output: string,
		isError = false,
		details?: unknown,
		images?: ToolImageContent[],
		terminate?: boolean,
		handoff?: boolean,
	): void {
		const pending = this.#pending.get(callId);
		if (!pending) return;
		if (handoff && !isError) {
			try {
				if (!pending.acceptHandoff) throw new Error("This tool cannot hand off the session");
				pending.acceptHandoff();
			} catch (error) {
				pending.reject(error);
				throw error;
			}
		}
		pending.resolve({ output, isError, details, images, terminate });
	}

	/** Progress from a server tool that is still running, such as a command's output so far. */
	update(callId: string, output: string): void {
		this.#pending
			.get(callId)
			?.onUpdate?.({ content: [{ type: "text", text: output }], details: {} });
	}

	rejectAll(reason: string): void {
		const error = abortError(reason);
		for (const pending of this.#pending.values()) pending.reject(error);
	}
	async execute(
		name: string,
		callId: string,
		args: unknown,
		signal: AbortSignal | undefined,
		context?: HostToolContext,
		onUpdate?: (partial: HostToolResult) => void,
	): Promise<HostToolResult> {
		if (signal?.aborted) throw abortError("tool call aborted");
		if (!this.#specs.has(name)) throw new Error(`Host tool is no longer registered: ${name}`);
		this.#authorize(name, context);
		const routedCallId = context ? scopedHostToolCallId(context.agentId, callId) : callId;
		if (this.#pending.has(routedCallId))
			throw new Error(`duplicate host tool call id: ${routedCallId}`);

		const deferred = Promise.withResolvers<ToolResult>();
		const requestHandoff = this.requestHandoff;
		this.#pending.set(routedCallId, {
			resolve: deferred.resolve,
			reject: deferred.reject,
			...(name === "switch_worktree" && context?.agentId === undefined && requestHandoff
				? { acceptHandoff: () => requestHandoff(routedCallId) }
				: {}),
			...(onUpdate ? { onUpdate } : {}),
		});
		let abortListener: (() => void) | undefined;
		if (signal) {
			abortListener = () => {
				const pending = this.#pending.get(routedCallId);
				if (!pending) return;
				this.#pending.delete(routedCallId);
				pending.reject(abortError("tool call aborted"));
			};
			signal.addEventListener("abort", abortListener, { once: true });
		}

		try {
			this.#sink({
				callId: routedCallId,
				name,
				arguments: args,
				...(context?.agentId === undefined ? {} : { agentId: context.agentId }),
				...(context?.cwd === undefined ? {} : { cwd: context.cwd }),
			});
			const result = await deferred.promise;
			return {
				content: [{ type: "text", text: result.output }, ...(result.images ?? [])],
				details: result.details,
				...(result.isError ? { isError: true } : {}),
				...(result.terminate ? { terminate: true } : {}),
			};
		} finally {
			if (signal && abortListener) signal.removeEventListener("abort", abortListener);
			this.#pending.delete(routedCallId);
		}
	}
}
