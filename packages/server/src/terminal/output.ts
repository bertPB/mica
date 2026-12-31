export function stripTerminalControls(state: { pendingControl: string }, chunk: string): string {
	const input = state.pendingControl + chunk;
	state.pendingControl = "";
	let output = "";
	for (let index = 0; index < input.length; ) {
		if (input[index] !== "\u001b") {
			output += input[index] ?? "";
			index += 1;
			continue;
		}
		const next = input[index + 1];
		if (next === undefined) {
			state.pendingControl = input.slice(index);
			break;
		}
		if (
			next === "[" ||
			next === "]" ||
			next === "P" ||
			next === "X" ||
			next === "^" ||
			next === "_"
		) {
			const end = next === "[" ? csiEnd(input, index + 2) : stringControlEnd(input, index + 2);
			if (end < 0) {
				state.pendingControl = input.slice(index);
				break;
			}
			index = end + 1;
			continue;
		}
		if (next === "(" || next === ")" || next === "*" || next === "+") {
			if (input[index + 2] === undefined) {
				state.pendingControl = input.slice(index);
				break;
			}
			index += 3;
			continue;
		}
		index += 2;
	}
	// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point.
	return output.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "");
}

function csiEnd(input: string, start: number): number {
	for (let index = start; index < input.length; index += 1) {
		const code = input.charCodeAt(index);
		if (code >= 0x40 && code <= 0x7e) return index;
	}
	return -1;
}

function stringControlEnd(input: string, start: number): number {
	for (let index = start; index < input.length; index += 1) {
		if (input[index] === "\u0007") return index;
		if (input[index] === "\u001b" && input[index + 1] === "\\") return index + 1;
	}
	return -1;
}
