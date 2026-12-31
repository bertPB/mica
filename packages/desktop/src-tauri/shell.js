// Injected into every page by the mica desktop shell, before the UI runs.
//
// The shared UI opts into desktop chrome only when this bridge is present.
(() => {
	const bundled = /^(tauri:\/\/localhost|https?:\/\/tauri\.localhost)$/.test(
		window.location.origin,
	);
	// Keep existing shell behavior at the configured dev origin. Rust permits it only
	// in debug builds; forwarded localhost and remote pages never get a bridge.
	if (!bundled && window.location.origin !== "http://localhost:30142") return;
	const platform = "__MICA_PLATFORM__";
	if (platform === "windows" || platform === "macos") {
		window.__micaDesktop = { platform };
	}
	const invoke = (command, args) => window.__TAURI_INTERNALS__.invoke(command, args);
	if (bundled && platform === "windows") {
		// A Tauri channel without @tauri-apps/api: Rust numbers each message, and they can arrive out of order.
		const channel = (onMessage) => {
			const waiting = new Map();
			let next = 0;
			const id = window.__TAURI_INTERNALS__.transformCallback((raw) => {
				if (!raw || "end" in raw) return;
				waiting.set(raw.index, raw.message);
				while (waiting.has(next)) {
					const message = waiting.get(next);
					waiting.delete(next++);
					onMessage(message);
				}
			});
			return {
				channel: `__CHANNEL__:${id}`,
				close: () => window.__TAURI_INTERNALS__.unregisterCallback?.(id),
			};
		};
		window.__micaPc = {
			state: () => invoke("pc_state"),
			setSettings: (settings) => invoke("pc_set_settings", { settings }),
			requestGrant: (request) => invoke("pc_request_grant", { request }),
			endGrant: ({ sessionId, grantId }) => invoke("pc_end_grant", { sessionId, grantId }),
			run: async (request, onOutput) => {
				const output = channel(onOutput);
				try {
					return await invoke("pc_run", { request, onOutput: output.channel });
				} finally {
					output.close();
				}
			},
			cancel: (requestId) => invoke("pc_cancel", { requestId }),
			pickFolder: () => invoke("pc_pick_folder"),
		};
	}
	if (bundled) {
		let generation = 0;
		let allStopBarrier = Promise.resolve();
		const mappings = new Map();

		const cancellation = () => new Error("Preview start cancelled");
		const remove = (mapping) => {
			if (mappings.get(mapping.requestId) === mapping) mappings.delete(mapping.requestId);
		};
		const stopOne = (mapping) => {
			mapping.cancelled = true;
			mapping.ready = false;
			mapping.stopping ??= (
				mapping.dispatched
					? invoke("stop_preview", { requestId: mapping.requestId })
					: Promise.resolve()
			).catch((error) => {
				mapping.stopping = null;
				throw error;
			});
			return mapping.stopping;
		};

		window.__micaPreview = {
			start: (options) => {
				const requestId = crypto.randomUUID();
				const localPort = options.localPort ?? options.remotePort;
				const attempt = generation;
				const mapping = {
					requestId,
					localPort,
					cancelled: false,
					ready: false,
					dispatched: false,
					result: null,
					stopping: null,
				};
				const result = (async () => {
					await allStopBarrier;
					if (attempt !== generation || mapping.cancelled) throw cancellation();
					mapping.dispatched = true;
					await invoke("start_preview", {
						requestId,
						serverUrl: options.serverUrl,
						credential: options.credential,
						serviceId: options.serviceId,
						remotePort: options.remotePort,
						localPort,
					});
					if (attempt !== generation || mapping.cancelled) throw cancellation();
					mapping.ready = true;
					return {
						requestId,
						localPort,
						url: `http://localhost:${localPort}`,
					};
				})();
				mapping.result = result;
				mappings.set(requestId, mapping);
				// A failed Start owns no listener. Drop it so the mapping limit is not
				// consumed by a request the user can no longer stop.
				result.catch(() => remove(mapping));
				return result;
			},
			stop: (requestId) => {
				if (requestId !== undefined) {
					const mapping = mappings.get(requestId);
					if (!mapping) return Promise.resolve();
					const stopping = stopOne(mapping);
					allStopBarrier = Promise.all([
						allStopBarrier.catch(() => undefined),
						stopping,
						mapping.result.catch(() => undefined),
					]).then(() => {
						remove(mapping);
					});
					return allStopBarrier;
				}

				generation += 1;
				const held = [...mappings.values()];
				if (held.length === 0) {
					allStopBarrier = allStopBarrier
						.catch(() => undefined)
						.then(() => invoke("stop_preview", { requestId: null }));
					return allStopBarrier;
				}
				for (const mapping of held) mapping.cancelled = true;
				const stopping = Promise.all(held.map(stopOne));
				const results = Promise.all(held.map((mapping) => mapping.result.catch(() => undefined)));
				allStopBarrier = Promise.all([
					allStopBarrier.catch(() => undefined),
					stopping,
					results,
				]).then(() => {
					for (const mapping of held) remove(mapping);
				});
				return allStopBarrier;
			},
			// Opening is deliberately separate from Start: this is called only by the
			// user's Open in browser click, after the mapping has reported ready.
			open: (mapping) => {
				const current = mappings.get(mapping.requestId);
				if (!current?.ready || current.localPort !== mapping.localPort) {
					return Promise.reject(new Error("Preview is not ready"));
				}
				return invoke("open_external", { url: `http://localhost:${current.localPort}` });
			},
		};
		window.addEventListener(
			"pagehide",
			() => void window.__micaPreview.stop().catch(() => undefined),
		);
	}

	// 1. A link with target="_blank" does nothing inside a webview, so transcript links
	//    would be dead. Send anything that points off the app to the real browser.
	//    A held modifier changes nothing here, because there is no tab to open.
	document.addEventListener(
		"click",
		(event) => {
			if (event.defaultPrevented || event.button !== 0) return;
			const node = event.target;
			const anchor = node instanceof Element ? node.closest("a[href]") : null;
			if (!anchor) return;
			const href = anchor.href;
			if (!/^(https?|mailto):/i.test(href)) return;
			// A same-page link is the UI's own business, unless it asked for a new window.
			const ownHost = anchor.host === window.location.host;
			if (ownHost && anchor.target !== "_blank") return;
			event.preventDefault();
			// The browser has no page at the app's own address. On `tauri://localhost` a web link
			// never points at the app, so `http://localhost` there is a real server.
			if (ownHost && window.location.origin.startsWith("http")) return;
			void invoke("open_external", { url: href });
		},
		true,
	);

	// 2. A mica://pair link arrives from the Rust side. The page reads a pairing out
	//    of the URL fragment once, while it starts, so it has to start again.
	window.__micaPair = (pairing) => {
		if (!pairing || typeof pairing.code !== "string" || pairing.code === "") return;
		const params = new URLSearchParams();
		params.set("pair", pairing.code);
		if (pairing.server) params.set("server", pairing.server);
		if (pairing.name) params.set("name", pairing.name);
		window.location.hash = params.toString();
		window.location.reload();
	};

	// The page cannot see why a socket refused to open, and it cannot read a reply from
	// another origin either. Rust has neither limit, so let it explain the failure.
	window.__micaDiagnose = (serverUrl) => invoke("diagnose_server", { url: serverUrl });

	// `window.open` does nothing in this webview, so the page asks for the real browser itself.
	window.__micaOpenExternal = (url) => invoke("open_external", { url });

	// A link that opened a closed app was waiting before this page existed. Ask for it.
	// The Rust side hands it over once, so the reload above does not fetch it again.
	void invoke("take_pending_pairing").then((pairing) => {
		if (pairing) window.__micaPair(pairing);
	});
})();
