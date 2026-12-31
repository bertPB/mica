import "./lib/polyfills.ts";
import { domAnimation, LazyMotion } from "motion/react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Root } from "./Root.tsx";
import "./index.css";
import { applyAppearance, readStoredAppearance } from "./lib/appearance.ts";
import { traceTranscript } from "./lib/debug-flags.ts";

// Before first paint, or the page flashes the wrong palette.
applyAppearance(readStoredAppearance());

const container = document.getElementById("root");
if (!container) throw new Error("#root is missing from index.html");

/*
 * With ?trace, an error React would otherwise report as a minified code and a stack
 * of internals is reported with the component stack, which is the part that says
 * where it came from.
 */
const report = (kind: string) => (error: unknown, info: { componentStack?: string }) => {
	console.error(`[mica:trace] react.${kind}`, error, info.componentStack);
};
const rootOptions = traceTranscript
	? {
			onUncaughtError: report("uncaught"),
			onCaughtError: report("caught"),
			onRecoverableError: report("recoverable"),
		}
	: {};

createRoot(container, rootOptions).render(
	<StrictMode>
		<LazyMotion features={domAnimation} strict>
			<Root />
		</LazyMotion>
	</StrictMode>,
);
