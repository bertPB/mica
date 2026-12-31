import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ApprovalCard } from "./ApprovalCard.tsx";

const makeApproval = (input: unknown, toolName: string, expiresAt = Date.now() + 20_000) => ({
	approvalId: "approval-1",
	toolName,
	input,
	expiresAt,
});

describe("approval card", () => {
	test("shows the command, the time left and the three answers", () => {
		const html = renderToStaticMarkup(
			<ApprovalCard
				approval={makeApproval({ command: "printf shell" }, "bash")}
				onResolve={() => undefined}
			/>,
		);

		expect(html).toContain("printf shell");
		expect(html).toMatch(/Denies in \d+s/);
		expect(html).toContain(">Allow</button>");
		expect(html).toContain("Allow, stop asking");
		expect(html).toContain(">Deny</button>");
	});

	test("cannot be allowed once it has expired", () => {
		const html = renderToStaticMarkup(
			<ApprovalCard
				approval={makeApproval({ command: "printf shell" }, "bash", Date.now() - 1)}
				onResolve={() => undefined}
			/>,
		);

		expect(html).toContain("Expired");
		expect(html.match(/<button[^>]*disabled=""/g) ?? []).toHaveLength(2);
	});
});

test("renders authoritative preview, truncated and unavailable states with existing controls", () => {
	for (const status of ["available", "truncated", "unavailable"] as const) {
		const html = renderToStaticMarkup(
			<ApprovalCard
				approval={{
					...makeApproval({ path: "a.ts", content: "untrusted payload" }, "write"),
					preview: {
						status,
						...(status === "unavailable"
							? {}
							: { diff: "--- a.ts\n+++ a.ts\n@@ -1,1 +1,1 @@\n-old\n+actual-preview" }),
						...(status === "available" ? {} : { reason: "Explicit reason" }),
					},
				}}
				onResolve={() => undefined}
			/>,
		);
		expect(html).toContain(status === "unavailable" ? "Preview unavailable" : "actual-preview");
		if (status === "truncated") expect(html).toContain("Preview truncated");
		if (status !== "available") expect(html).toContain("Explicit reason");
		expect(html).toContain(">Allow</button>");
		expect(html).toContain(">Deny</button>");
		expect(html).toContain("Allow, stop asking");
		expect(html).not.toContain("untrusted payload");
	}
});
