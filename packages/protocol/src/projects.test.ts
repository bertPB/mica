import { expect, test } from "bun:test";
import { projectMachines } from "./projects.ts";

const pc = (deviceId: string, deviceName: string, cwd = "C:\\app") =>
	({ kind: "pc", deviceId, deviceName, cwd }) as const;

test("each machine of a project has one name that only it answers to", () => {
	const names = (...args: Parameters<typeof projectMachines>) =>
		projectMachines(...args).map(({ name }) => name);
	const [desk, vm] = [pc("aaaaaaaa-1", "DESK"), pc("bbbbbbbb-1", "VM")];
	expect(names(["/repo", desk, vm, pc(vm.deviceId, "VM", "C:\\other")])).toEqual(["DESK", "VM"]);
	expect(names([desk, pc("cccccccc-1", "desk"), pc("dddddddd-1", "Server")])).toEqual([
		"DESK (aaaaaaaa)",
		"desk (cccccccc)",
		"Server (dddddddd)",
	]);
	const home = pc(desk.deviceId, "DESK", "C:\\app\\.worktrees\\a");
	expect(projectMachines([vm, desk], home)).toEqual([
		{ name: "DESK", target: home },
		{ name: "VM", target: vm },
	]);
});
