import type { ClientCommand } from "@mica/protocol";

/**
 * Everything a device may do once it is limited to offering its machine. `dispatch` refuses the
 * rest, events never reach it, and `DeviceAuthStore.authenticate` refuses it everywhere but on
 * `/ws`. A new command of `mica-runner` has to be added here.
 */
const PC_COMMANDS: ReadonlySet<ClientCommand["command"]> = new Set<ClientCommand["command"]>([
	"ping",
	"limitToPc",
	"registerPcHost",
	"registerPcCopy",
	"registerPcScreen",
	"resolvePcGrant",
	"endPcGrant",
	"pcRunOutput",
	"resolvePcRun",
]);

export const isPcCommand = (command: ClientCommand): boolean => PC_COMMANDS.has(command.command);
