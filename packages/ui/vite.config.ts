import react from "@vitejs/plugin-react";
import { type CSSOptions, defineConfig } from "vite";

type PostcssPlugin = NonNullable<
	Exclude<CSSOptions["postcss"], string | undefined>["plugins"]
>[number];

/*
 * Hover belongs to a pointer that can hover. A touch screen has none, and Chrome leaves
 * `:hover` on whatever was tapped last, so a tapped control stayed tinted until the next
 * tap somewhere else. Every `:hover` selector therefore applies only where the primary
 * pointer hovers, and on a touch screen the same look shows while the finger is down,
 * as `:active`, which is how a native control answers a press. Stylesheets keep
 * writing `:hover`; this is the one place that splits it.
 */
const gatedHover = new WeakSet<object>();
const touchHover = {
	postcssPlugin: "mica-touch-hover",
	Rule(rule, { AtRule }) {
		if (!rule.selector.includes(":hover") || (rule.parent && gatedHover.has(rule.parent))) return;
		const hover = rule.selectors.filter((selector) => selector.includes(":hover"));
		const rest = rule.selectors.filter((selector) => !selector.includes(":hover"));
		const pointer = new AtRule({ name: "media", params: "(hover: hover)" });
		gatedHover.add(pointer);
		pointer.append(rule.clone({ selectors: hover }));
		const touch = new AtRule({ name: "media", params: "(hover: none)" });
		touch.append(
			rule.clone({ selectors: hover.map((selector) => selector.replaceAll(":hover", ":active")) }),
		);
		rule.after(touch);
		rule.after(pointer);
		if (rest.length > 0) rule.selectors = rest;
		else rule.remove();
	},
} satisfies PostcssPlugin;

/*
 * Point the dev UI at a server that is already running, instead of standing one up
 * locally: MICA_DEV_SERVER=https://mica.example bun run dev, then connect to
 * http://localhost:30142.
 *
 * The proxy exists because the server allowlists browser origins, and the dev page's
 * origin is not one of them. Proxied requests carry the upstream's own origin, so no
 * MICA_ALLOWED_ORIGINS entry is needed on the far end.
 *
 * When an SSO gateway sits in front of the server, set MICA_DEV_COOKIE to the
 * session cookie your browser already holds for it (devtools → Application → Cookies),
 * and the proxy signs in as you.
 */
const upstream = process.env.MICA_DEV_SERVER?.replace(/\/+$/, "");
const cookie = process.env.MICA_DEV_COOKIE;
const forward = upstream
	? {
			target: upstream,
			changeOrigin: true,
			secure: true,
			headers: { origin: upstream, ...(cookie ? { cookie } : {}) },
		}
	: undefined;

export default defineConfig({
	plugins: [react()],
	css: { postcss: { plugins: [touchHover] } },
	server: {
		port: Number(process.env.MICA_UI_PORT ?? 30_142),
		strictPort: true,
		...(forward
			? { proxy: { "/ws": { ...forward, ws: true }, "/api": forward, "/bridge": forward } }
			: {}),
	},
});
