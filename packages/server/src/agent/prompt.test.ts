import { describe, expect, test } from "bun:test";
import { access, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptFile } from "@mica/protocol";
import { type DispatchContext, dispatch, ModelCache } from "../dispatch.ts";

const PDF_DATA =
	"JVBERi0xLjQKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFszIDAgUl0gL0NvdW50IDEgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvQ29udGVudHMgNCAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgNSAwIFIgPj4gPj4gPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCA0MiA+PgpzdHJlYW0KQlQKL0YxIDI0IFRmCjEwMCA3MDAgVGQKKEhlbGxvIFBERikgVGoKRVQKZW5kc3RyZWFtCmVuZG9iago1IDAgb2JqCjw8IC9UeXBlIC9Gb250IC9TdWJ0eXBlIC9UeXBlMSAvQmFzZUZvbnQgL0hlbHZldGljYSA+PgplbmRvYmoKeHJlZgowIDYKMDAwMDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwMDA5IDAwMDAwIG4gCjAwMDAwMDA1OCAwMDAwMCBuIAowMDAwMDAwMTE1IDAwMDAwIG4gCjAwMDAwMDI0MSAwMDAwMCBuIAowMDAwMDAzMzIgMDAwMDAgbiAKdHJhaWxlcgo8PCAvU2l6ZSA2IC9Sb290IDEgMCBSID4+CnN0YXJ0eHJlZgo0MDIKJSVFT0YK";

const file: PromptFile = {
	name: "report.pdf",
	mimeType: "application/pdf",
	data: PDF_DATA,
};

function contextFor(runner: unknown, agentDir = tmpdir()): DispatchContext {
	return {
		agentDir,
		supervisor: {
			get: () => runner,
			attach: async () => runner,
			assertCommandAllowed: () => {},
			withSessionOperation: <T>(_id: string, task: () => Promise<T>) => task(),
			touch: () => {},
			// A prompt records where the directory started, so the turn can be put back.
			captureBeforePrompt: async () => {},
		},
		models: new ModelCache(),
	} as unknown as DispatchContext;
}

describe("PDF prompt attachments", () => {
	test("converts PDF content before every prompt delivery mode", async () => {
		const received: string[] = [];
		const runner = {
			started: true,
			prompt: async (text: string) => received.push(text),
			steer: async (text: string) => received.push(text),
			followUp: async (text: string) => received.push(text),
		};

		await dispatch(
			{ command: "prompt", sessionId: "s1", text: "Review this", files: [file] },
			contextFor(runner),
		);
		await dispatch(
			{ command: "steer", sessionId: "s1", text: "Review this", files: [file] },
			contextFor(runner),
		);
		await dispatch(
			{ command: "followUp", sessionId: "s1", text: "Review this", files: [file] },
			contextFor(runner),
		);

		expect(received).toHaveLength(3);
		for (const text of received) {
			expect(text).toContain("Review this");
			expect(text).toContain('<file name="report.pdf">');
			expect(text).toContain("Hello PDF");
		}
	});
});

describe("data file prompt attachments", () => {
	test("saves the file under the session folder, previews it, and deletes it with the session", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "mica-attach-"));
		const csv = `id,name\n${Array.from({ length: 100 }, (_, i) => `${i},row${i}`).join("\n")}\n`;
		const data: PromptFile = {
			name: "rows.csv",
			mimeType: "text/plain",
			data: Buffer.from(csv).toString("base64"),
		};
		const received: string[] = [];
		const runner = { started: true, prompt: async (text: string) => received.push(text) };

		for (let turn = 0; turn < 2; turn += 1) {
			await dispatch(
				{ command: "prompt", sessionId: "s1", text: "Sum it", files: [data] },
				contextFor(runner, agentDir),
			);
		}

		const first = join(agentDir, ".mica", "attachments", "s1", "rows.csv");
		const second = join(agentDir, ".mica", "attachments", "s1", "rows-2.csv");
		expect(await readFile(first, "utf8")).toBe(csv);
		expect(await readFile(second, "utf8")).toBe(csv);
		expect(received[0]).toContain(`path="${first}"`);
		expect(received[1]).toContain(`path="${second}"`);
		expect(received[0]).toContain("101 lines");
		expect(received[0]).toContain("id,name\n0,row0");
		expect(received[0]).not.toContain("row99");

		await dispatch({ command: "deleteSession", sessionId: "s1" }, {
			agentDir,
			supervisor: { deleteSession: async () => {} },
			store: { removeSearchSession: async () => {} },
			preferences: { removeSessionArchive: async () => {}, setSessionLeaf: async () => {} },
		} as unknown as DispatchContext);
		await expect(access(join(agentDir, ".mica", "attachments", "s1"))).rejects.toThrow();
	});
});
