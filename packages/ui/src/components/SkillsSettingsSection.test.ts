import { expect, test } from "bun:test";
import type { SkillInfo } from "@mica/protocol";
import { filterSkills } from "./SkillsSettingsSection.tsx";

const skills: [SkillInfo, SkillInfo] = [
	{
		name: "review",
		description: "Check security",
		path: "/global/review/SKILL.md",
		scope: "global",
		source: "local",
		editable: true,
		disableModelInvocation: false,
	},
	{
		name: "review",
		description: "Project review",
		path: "/project/review/SKILL.md",
		scope: "project",
		source: "marketplace",
		editable: false,
		disableModelInvocation: true,
	},
];

test("skills search respects scope and matches names, descriptions, and real source paths", () => {
	expect(filterSkills(skills, "global", "")).toEqual([skills[0]]);
	expect(filterSkills(skills, "project", " REVIEW ")).toEqual([skills[1]]);
	expect(filterSkills(skills, "global", "SECURITY")).toEqual([skills[0]]);
	expect(filterSkills(skills, "project", "/project/")).toEqual([skills[1]]);
	expect(filterSkills(skills, "project", "Claude Marketplace")).toEqual([skills[1]]);
	expect(filterSkills(skills, "global", "/project/")).toEqual([]);
	expect(filterSkills(skills, "global", "absent")).toEqual([]);
});
