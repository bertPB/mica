import type { ServerUpdate } from "@mica/protocol";

/** What a server from a package knows about itself. Any other kind of server has none of this. */
export type InstalledRelease = {
	version: string;
	/** Where the releases are, without a slash at the end. */
	releases: string;
	/** The package's name there, the same in every release. */
	file: string;
};

const DAY_MS = 24 * 60 * 60_000;
/** After a failure, such as at the start of a computer that has no connection yet. */
const RETRY_MS = 60 * 60_000;
const TIMEOUT_MS = 30_000;

/** Looks once a day whether there is a newer release. Installing it is up to the user. */
export class ReleaseWatch {
	#newest: string | undefined;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#stopped = false;

	constructor(
		private readonly installed: InstalledRelease,
		private readonly publish: (update: ServerUpdate) => void,
	) {}

	status(): ServerUpdate {
		const { version, releases, file } = this.installed;
		if (!this.#newest) return { version };
		const url = `${releases}/latest/download/${file}`;
		return {
			version,
			newer: {
				version: this.#newest,
				url,
				command: `curl -fLO ${url} && sudo apt install ./${file}`,
			},
		};
	}

	async check(): Promise<void> {
		let found = false;
		try {
			const response = await fetch(`${this.installed.releases}/latest/download/latest.json`, {
				headers: { "user-agent": "mica" },
				signal: AbortSignal.timeout(TIMEOUT_MS),
			});
			const { version } = (await response.json()) as { version?: unknown };
			if (response.ok && typeof version === "string" && /^\d+\.\d+\.\d+$/.test(version)) {
				found = true;
				const newer = Bun.semver.order(version, this.installed.version) > 0;
				const newest = newer ? version : undefined;
				if (newest !== this.#newest) {
					this.#newest = newest;
					if (!this.#stopped) this.publish(this.status());
				}
			}
		} catch {
			// Without a connection there is nothing to say.
		}
		if (this.#stopped) return;
		this.#timer = setTimeout(() => void this.check(), found ? DAY_MS : RETRY_MS);
		this.#timer.unref?.();
	}

	stop(): void {
		this.#stopped = true;
		clearTimeout(this.#timer);
	}
}
