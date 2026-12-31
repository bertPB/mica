import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type ArtifactShare, ArtifactShareSchema } from "@mica/protocol";
import { ARTIFACT_CSP } from "./render.ts";
import type { ArtifactStore } from "./store.ts";

type StoredShare = ArtifactShare & { sessionId: string; names: string[] };
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
/** A working day, so a tab left open still reloads. */
export const PAGE_LIFETIME_MS = 12 * 60 * 60 * 1000;
/** The oldest goes first. */
export const MAX_PAGES = 100;
const headers = {
	"Content-Type": "text/html; charset=utf-8",
	"Content-Security-Policy": `${ARTIFACT_CSP}; sandbox allow-scripts allow-popups allow-forms allow-modals`,
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "no-referrer",
	"Cache-Control": "no-store",
};
const publicShare = ({ token, artifactId, version, createdAt }: StoredShare): ArtifactShare => ({
	token,
	artifactId,
	version,
	createdAt,
});
/*
 * The viewer around a multi-variation share. It runs no script and frames only this
 * origin, so it can skip the sandbox; each framed variation keeps its own.
 */
const viewerHeaders = {
	...headers,
	"Content-Security-Policy":
		"default-src 'none'; style-src 'unsafe-inline'; frame-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
};
const VIEWER_STYLE = `
:root{color-scheme:light dark;--ground:#efe7db;--panel:#f8f3eb;--surface:#fffdfa;--rule:#e1d6c7;--input:#cbbeac;--ink:#2a2421;--muted:#5d5147;--quiet:#665a50}
@media (prefers-color-scheme:dark){:root{--ground:#141110;--panel:#211c1b;--surface:#332d2a;--rule:#3a3330;--input:#4f4742;--ink:#f5efe8;--muted:#b3a89d;--quiet:#a0958a}}
*{box-sizing:border-box}
html,body{height:100%;margin:0}
body{display:flex;flex-direction:column;background:var(--ground);color:var(--ink);font:400 14px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif}
header{display:flex;flex-wrap:wrap;align-items:center;gap:10px 16px;padding:10px 16px 10px 20px;background:var(--panel);border-bottom:1px solid var(--rule)}
h1{min-width:0;flex:1 1 200px;margin:0;display:flex;align-items:baseline;gap:10px;font-size:15px;font-weight:600;letter-spacing:-.01em}
h1 span:first-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
h1 span:last-child{flex:none;color:var(--quiet);font:500 11.5px/1 ui-monospace,"SF Mono",Menlo,monospace}
nav{display:flex;max-width:100%;gap:3px;padding:3px;overflow-x:auto;scrollbar-width:none;border-radius:8px;background:var(--ground)}
nav a{flex:none;padding:5px 12px;border:1px solid transparent;border-radius:6px;color:var(--muted);font-size:12.5px;text-decoration:none;white-space:nowrap}
nav a:hover{color:var(--ink)}
nav a[aria-current]{border-color:var(--input);background:var(--surface);color:var(--ink)}
iframe{flex:1;min-height:0;width:100%;border:0;background:#fff}
`;

export class ArtifactShares {
	readonly #directory: string;
	readonly #artifacts: ArtifactStore;
	readonly #ready: Promise<void>;
	#index: Record<string, StoredShare> = Object.create(null);
	/**
	 * Private addresses, for the owner's own browser. Only in memory and never listed, and
	 * they hold no copy: the documents are read from the artifact on every request.
	 */
	readonly #pages = new Map<string, StoredShare>();
	#queue: Promise<unknown> = Promise.resolve();

	constructor(directory: string, artifacts: ArtifactStore) {
		this.#directory = directory;
		this.#artifacts = artifacts;
		this.#ready = this.#load();
	}

	async #load(): Promise<void> {
		await mkdir(this.#directory, { recursive: true });
		try {
			const index = JSON.parse(await readFile(join(this.#directory, "index.json"), "utf8"));
			for (const [token, value] of Object.entries(index)) {
				const parsed = ArtifactShareSchema.safeParse(value);
				if (!parsed.success || parsed.data.token !== token || !TOKEN.test(token)) continue;
				const share = value as StoredShare;
				if (
					typeof share.sessionId === "string" &&
					Array.isArray(share.names) &&
					share.names.length > 0 &&
					share.names.length <= 8 &&
					share.names.every((name) => typeof name === "string")
				)
					this.#index[token] = share;
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}

	#mutate<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.#queue.then(() => this.#ready).then(operation);
		this.#queue = result.catch(() => undefined);
		return result;
	}

	async #persist(index: Record<string, StoredShare>): Promise<void> {
		const temporary = join(this.#directory, `index.${randomBytes(8).toString("hex")}.tmp`);
		try {
			await writeFile(temporary, JSON.stringify(index));
			await rename(temporary, join(this.#directory, "index.json"));
		} finally {
			await rm(temporary, { force: true });
		}
		this.#index = index;
	}

	create(sessionId: string, artifactId: string, version: number): Promise<ArtifactShare> {
		return this.#mutate(async () => {
			const artifact = await this.#artifacts.read(sessionId, artifactId, version);
			const token = randomBytes(32).toString("base64url");
			const share: StoredShare = {
				token,
				sessionId,
				artifactId,
				version,
				createdAt: Date.now(),
				names: artifact.variations.map((variation) => variation.name),
			};
			const temporary = join(this.#directory, `.${token}.tmp`);
			const destination = join(this.#directory, token);
			try {
				await mkdir(temporary);
				await Promise.all(
					artifact.variations.map((variation, index) =>
						writeFile(join(temporary, `${index}.html`), variation.document),
					),
				);
				await rename(temporary, destination);
				await this.#persist({ ...this.#index, [token]: share });
			} catch (error) {
				await rm(destination, { recursive: true, force: true });
				throw error;
			} finally {
				await rm(temporary, { recursive: true, force: true });
			}
			return publicShare(share);
		});
	}

	openPage(sessionId: string, artifactId: string, version: number): Promise<string> {
		return this.#mutate(async () => {
			const artifact = await this.#artifacts.read(sessionId, artifactId, version);
			for (const old of this.#pages.keys())
				if (!this.#find(old) || this.#pages.size >= MAX_PAGES) this.#pages.delete(old);
			const token = randomBytes(32).toString("base64url");
			this.#pages.set(token, {
				token,
				sessionId,
				artifactId,
				version,
				createdAt: Date.now(),
				names: artifact.variations.map((variation) => variation.name),
			});
			return token;
		});
	}

	#find(token: string): StoredShare | undefined {
		const page = this.#pages.get(token);
		if (page) return Date.now() - page.createdAt < PAGE_LIFETIME_MS ? page : undefined;
		return this.#index[token];
	}

	async list(sessionId: string): Promise<ArtifactShare[]> {
		await this.#ready;
		await this.#queue;
		return Object.values(this.#index)
			.filter((share) => share.sessionId === sessionId)
			.map(publicShare);
	}

	revoke(sessionId: string, token: string): Promise<void> {
		return this.#mutate(async () => {
			if (!TOKEN.test(token) || this.#index[token]?.sessionId !== sessionId)
				throw new Error("share not found");
			const index = { ...this.#index };
			delete index[token];
			await this.#persist(index);
			await rm(join(this.#directory, token), { recursive: true, force: true });
		});
	}

	forgetSession(sessionId: string): Promise<void> {
		return this.#forget((share) => share.sessionId === sessionId);
	}

	forgetArtifact(sessionId: string, artifactId: string): Promise<void> {
		return this.#forget(
			(share) => share.sessionId === sessionId && share.artifactId === artifactId,
		);
	}

	#forget(matches: (share: StoredShare) => boolean): Promise<void> {
		return this.#mutate(async () => {
			for (const page of this.#pages.values()) if (matches(page)) this.#pages.delete(page.token);
			const tokens = Object.values(this.#index)
				.filter(matches)
				.map((share) => share.token);
			if (!tokens.length) return;
			const index = { ...this.#index };
			for (const token of tokens) delete index[token];
			await this.#persist(index);
			await Promise.all(
				tokens.map((token) => rm(join(this.#directory, token), { recursive: true, force: true })),
			);
		});
	}

	/** Links and open pages keep working when their artifact goes to another owner. */
	move(from: string, to: string, artifactIds: readonly string[]): Promise<void> {
		return this.#mutate(async () => {
			const goes = (share: StoredShare) =>
				share.sessionId === from && artifactIds.includes(share.artifactId);
			for (const page of this.#pages.values())
				if (goes(page)) this.#pages.set(page.token, { ...page, sessionId: to });
			const moved = Object.entries(this.#index).filter(([, share]) => goes(share));
			if (moved.length === 0) return;
			await this.#persist({
				...this.#index,
				...Object.fromEntries(moved.map(([token, share]) => [token, { ...share, sessionId: to }])),
			});
		});
	}

	async serve(token: string, variationIndex?: number, selected = 0): Promise<Response> {
		const missing = () => new Response("not found", { status: 404, headers });
		if (
			!TOKEN.test(token) ||
			(variationIndex !== undefined &&
				(!Number.isSafeInteger(variationIndex) || variationIndex < 0)) ||
			!Number.isSafeInteger(selected) ||
			selected < 0
		)
			return missing();
		await this.#ready;
		await this.#queue;
		const share = this.#find(token);
		if (
			!share ||
			(variationIndex !== undefined && variationIndex >= share.names.length) ||
			selected >= share.names.length
		)
			return missing();
		try {
			// A failed cleanup must not keep a deleted conversation publicly reachable.
			const artifact = await this.#artifacts.read(share.sessionId, share.artifactId, share.version);
			if (variationIndex === undefined && share.names.length > 1) {
				if (this.#find(token) !== share) return missing();
				const title = Bun.escapeHTML(artifact.manifest.title);
				const name = Bun.escapeHTML(share.names[selected] ?? "");
				const tabs = share.names
					.map(
						(item, index) =>
							`<a href="/s/${token}${index ? `?v=${index}` : ""}"${index === selected ? ' aria-current="page"' : ""}>${Bun.escapeHTML(item)}</a>`,
					)
					.join("");
				const document = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · ${name}</title><style>${VIEWER_STYLE}</style></head><body><header><h1><span>${title}</span><span>v${share.version}</span></h1><nav>${tabs}</nav></header><iframe src="/s/${token}/${selected}" title="${name}" sandbox="allow-scripts allow-popups allow-forms allow-modals"></iframe></body></html>`;
				return new Response(document, { headers: viewerHeaders });
			}
			const index = variationIndex ?? 0;
			const document = this.#pages.has(token)
				? artifact.variations[index]?.document
				: await readFile(join(this.#directory, token, `${index}.html`), "utf8");
			if (this.#find(token) !== share) return missing();
			return new Response(document, { headers });
		} catch {
			return missing();
		}
	}
}
