import { expect, test } from "bun:test";
import { AdmissionSettingsSchema } from "@mica/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { AdmissionSettingsSection } from "./SettingsRows.tsx";

test("admission settings expose concurrency and optional root limits", () => {
	const html = renderToStaticMarkup(
		<AdmissionSettingsSection
			value={{ maxConcurrentRequests: 3, rootTokenLimit: 1200, rootCostLimit: 5 }}
			onSet={() => {}}
		/>,
	);
	expect(html).toContain("Concurrent requests");
	expect(html).toContain("Root token limit");
	expect(html).toContain("Root cost limit ($)");
	expect(html).toContain('value="1200"');
	expect(html).toContain('value="5"');
	expect(AdmissionSettingsSchema.safeParse({ maxConcurrentRequests: 1.5 }).success).toBe(false);
	expect(
		AdmissionSettingsSchema.safeParse({ maxConcurrentRequests: 2, rootCostLimit: 0 }).success,
	).toBe(false);
});
