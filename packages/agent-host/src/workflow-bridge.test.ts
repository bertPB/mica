import { expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type BackgroundWork, backgroundWorkExtension } from "./background-work.ts";

type WorkflowTask = {
	id: string;
	status: "running" | "paused" | "completed" | "failed" | "killed";
	workflowProgress: unknown[];
	abortController: AbortController;
	control?: { pause(): void; resume(): void };
};

type WorkflowSnapshot = {
	run: { id: string; status: string; childAgentIds: string[] };
	agents: Array<{ id: string; state: string; workflowIndex: number; recordId?: string }>;
};

type WorkflowBridge = {
	publish(task: WorkflowTask): WorkflowSnapshot;
	progress(task: WorkflowTask, entries: readonly unknown[]): void;
	list(id?: string): WorkflowSnapshot[];
};

type WorkflowControl = {
	pause(): void;
	resume(): void;
	skip(index: number): boolean;
	retry(index: number): boolean;
};

type WorkflowModules = {
	createWorkflowBridge(pi: unknown, tasks: Map<string, WorkflowTask>): WorkflowBridge;
	createWorkflowTask(init: { id: string; script: string }): WorkflowTask;
	pauseWorkflowTask(task: WorkflowTask): boolean;
	resumeWorkflowTask(task: WorkflowTask): boolean;
	completeWorkflowTask(task: WorkflowTask, result: WorkflowRunResult): void;
	runWorkflow(options: {
		script: string;
		host: {
			spawnAgent(request: {
				agentId: string;
				index: number;
				onResolved?(info: { recordId?: string }): void;
			}): Promise<{ ok: true; text: string }>;
			abortAgent(agentId: string): void;
		};
		signal: AbortSignal;
		concurrency: number;
		onProgress(entries: readonly unknown[]): void;
		onControl(control: WorkflowControl): void;
	}): Promise<WorkflowRunResult>;
};

type WorkflowRunResult = {
	status: "killed";
	meta: { name: string; description: string };
	progress: unknown[];
	agentCount: number;
	replayedCount: number;
	error?: string;
};

function eventApi() {
	const events = new Map<string, Set<(value: unknown) => void>>();
	const lifecycle = new Map<string, Array<(event: unknown, context: unknown) => void>>();
	const entries: unknown[] = [];
	const pi = {
		events: {
			on(name: string, listener: (value: unknown) => void) {
				const listeners = events.get(name) ?? new Set();
				listeners.add(listener);
				events.set(name, listeners);
				return () => listeners.delete(listener);
			},
			emit(name: string, value: unknown) {
				for (const listener of events.get(name) ?? []) listener(value);
			},
		},
		on(name: string, listener: (event: unknown, context: unknown) => void) {
			lifecycle.set(name, [...(lifecycle.get(name) ?? []), listener]);
		},
		appendEntry(type: string, data: unknown) {
			entries.push({ type: "custom", customType: type, data });
		},
	};
	return { pi, entries };
}

async function waitFor(predicate: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt++) {
		if (predicate()) return;
		await Bun.sleep(10);
	}
	throw new Error("workflow bridge condition timed out");
}

test("the pinned workflow bridge publishes live, queued, paused, resumed, and settled state", async () => {
	const packageJson = fileURLToPath(import.meta.resolve("@tintinweb/pi-subagents/package.json"));
	const packageRoot = dirname(packageJson);
	const load = (path: string) => import(pathToFileURL(join(packageRoot, "src", path)).href);
	const [bridgeModule, taskModule, runtimeModule] = await Promise.all([
		load("mica-workflow-integration.ts"),
		load("workflow/task.ts"),
		load("workflow/runtime.ts"),
	]);
	const { createWorkflowBridge } = bridgeModule as WorkflowModules;
	const { createWorkflowTask, pauseWorkflowTask, resumeWorkflowTask, completeWorkflowTask } =
		taskModule as WorkflowModules;
	const { runWorkflow } = runtimeModule as WorkflowModules;

	const workflowId = "wf_bridge-01";
	const script = [
		'export const meta = { name: "bridge test", description: "test worker status" };',
		"await parallel([",
		...Array.from(
			{ length: 5 },
			(_, index) => `() => agent("worker ${index}", { label: "worker ${index}" }),`,
		),
		"]);",
	].join("\n");
	const task = createWorkflowTask({ id: workflowId, script });
	const tasks = new Map([[workflowId, task]]);
	const { pi, entries } = eventApi();
	const bridge = createWorkflowBridge(pi, tasks);
	let work: BackgroundWork | undefined;
	backgroundWorkExtension((snapshot) => {
		work = snapshot;
	})(pi as never);

	const pending = new Map<number, (result: { ok: true; text: string }) => void>();
	const controller = task.abortController;
	const running = runWorkflow({
		script,
		signal: controller.signal,
		concurrency: 4,
		onProgress: (updates) => bridge.progress(task, updates),
		onControl: (control) => {
			task.control = control;
		},
		host: {
			spawnAgent: (request) => {
				request.onResolved?.({ recordId: `agent-record-${request.index}` });
				return new Promise((resolve) => pending.set(request.index, resolve));
			},
			abortAgent: () => undefined,
		},
	});

	await waitFor(() => {
		const agents = bridge.list(workflowId)[0]?.agents ?? [];
		return agents.length === 5 && agents.filter((agent) => agent.state === "running").length === 4;
	});
	const snapshot = bridge.list(workflowId)[0];
	if (!snapshot || !work) throw new Error("workflow snapshot was not published");
	expect(snapshot.agents.filter((agent) => agent.state === "running")).toHaveLength(4);
	expect(snapshot.agents.filter((agent) => agent.state === "queued")).toHaveLength(1);
	expect(snapshot.agents.find((agent) => agent.workflowIndex === 4)).toMatchObject({
		id: `${workflowId}-worker-4`,
		state: "queued",
	});
	expect(snapshot.run.childAgentIds).toHaveLength(4);
	expect(Object.values(work.runs).filter((run) => run.workflowId === workflowId)).toHaveLength(5);
	expect(entries.length).toBeGreaterThan(0);

	expect(pauseWorkflowTask(task)).toBe(true);
	bridge.publish(task);
	expect(work.workflowRuns[workflowId]?.status).toBe("paused");
	expect(bridge.list(workflowId)[0]?.run.status).toBe("paused");
	expect(resumeWorkflowTask(task)).toBe(true);
	bridge.publish(task);
	expect(work.workflowRuns[workflowId]?.status).toBe("running");

	const accepted = await work.controlWorkflow(workflowId);
	expect(accepted).toMatchObject({ found: true, accepted: true });
	const result = await running;
	completeWorkflowTask(task, result);
	bridge.publish(task);
	const rejected = await work.controlWorkflow(workflowId);
	expect(rejected).toMatchObject({ found: true, accepted: false, alreadySettled: true });
	expect(work.workflowRuns[workflowId]?.status).toBe("killed");
});
