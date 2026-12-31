export type SkillInvocation = {
	name: string;
	location: string;
	instructions: string;
	arguments?: string;
};

/** Read the block a skill command expands to before it is sent. */
export function parseSkillInvocation(text: string): SkillInvocation | null {
	const match = text.match(
		/^<skill name="([^"]+)" location="([^"]+)">\nReferences are relative to [^\n]+\n\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/,
	);
	if (!match) return null;
	const [, name, location, instructions, args] = match;
	if (name === undefined || location === undefined || instructions === undefined) return null;
	return {
		name,
		location,
		instructions,
		...(args?.trim() ? { arguments: args.trim() } : {}),
	};
}

/** The same command as it was typed, on a message that has not come back yet. */
export function parseSkillCommand(
	text: string,
): Pick<SkillInvocation, "name" | "arguments"> | null {
	const match = text.match(/^\/skill:([^\s]+)(?:\s+([\s\S]+))?$/);
	if (!match) return null;
	const [, name, args] = match;
	if (name === undefined) return null;
	return { name, ...(args?.trim() ? { arguments: args.trim() } : {}) };
}
