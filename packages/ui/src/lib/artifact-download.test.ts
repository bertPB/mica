import { expect, test } from "bun:test";
import { artifactFileName } from "./artifact-download.ts";

const name = (title: string, names = ["Only"], index = 0) =>
	artifactFileName(
		{
			manifest: { id: "demo-1", title, type: "html", versions: [] },
			version: 3,
			variations: names.map((variation) => ({ name: variation, source: "", document: "" })),
		},
		index,
	);

test("the file name shows title and version, and the variation when there are several", () => {
	expect(name("Pricing page")).toBe("Pricing page v3.html");
	expect(name("Pricing page", ["Simple", "Bold"], 1)).toBe("Pricing page v3 Bold.html");
	expect(name("Prix élevés 日本 🎉")).toBe("Prix élevés 日本 🎉 v3.html");
});

test("the file name is one that Windows accepts", () => {
	expect(name('a/b\\c: "d" <e>|f?*\ng', ["x/y", "../z"], 1)).toBe("a b c d e f g v3 .. z.html");
	expect(name("report\u202Elmth.exe")).toBe("reportlmth.exe v3.html");
	expect(name("???")).toBe("demo-1 v3.html");
	expect(name("CON.old")).toBe("_CON.old v3.html");
	expect(name(".env")).toBe("_.env v3.html");
	expect(name("🎉".repeat(200), ["x".repeat(40), "y"]).length).toBeLessThanOrEqual(255);
});
