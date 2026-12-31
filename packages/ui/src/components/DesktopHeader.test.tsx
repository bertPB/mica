import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { DesktopHeader, isDesktopShell } from "./DesktopHeader.tsx";

test("desktop chrome is opt-in and reports a connection only when it is not open", () => {
	const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
	try {
		for (const platform of [undefined, "linux", "windows", "macos"]) {
			Object.defineProperty(globalThis, "window", {
				configurable: true,
				value: platform ? { __micaDesktop: { platform } } : {},
			});
			const desktop = platform === "windows" || platform === "macos";
			expect(isDesktopShell()).toBe(desktop);
			const header = (status: string) =>
				renderToStaticMarkup(
					<DesktopHeader
						status={status}
						connectionName="Personal Desktop"
						onManageConnections={() => {}}
						onManageDevices={() => {}}
					/>,
				);
			const html = header("open");
			if (!desktop) {
				expect(html).toBe("");
				continue;
			}
			expect(html).toContain(`data-platform="${platform}"`);
			expect(html).toContain("data-tauri-drag-region");
			expect(html).toContain("Personal Desktop");
			expect(html).not.toContain("status-dot");
			expect(header("closed")).toContain("status-dot--failed");
			expect(renderToStaticMarkup(<DesktopHeader />)).not.toContain("<button");
		}
	} finally {
		if (previous) Object.defineProperty(globalThis, "window", previous);
		else Reflect.deleteProperty(globalThis, "window");
	}
});
