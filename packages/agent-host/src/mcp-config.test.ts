import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectMcpServers, redactMcpInventory, resolveMcpConfig } from "./mcp-config.ts";

test("servers from the folder count as its own, also where global settings import them", async () => {
	const root = await mkdtemp(join(tmpdir(), "mcp-own-"));
	try {
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		const write = (path: string, value: unknown) => Bun.write(path, JSON.stringify(value));
		await write(join(agentDir, "mcp.json"), {
			imports: ["vscode"],
			mcpServers: { mine: { command: "mine" }, changed: { command: "mine" } },
		});
		await write(join(cwd, ".vscode", "mcp.json"), { mcpServers: { imported: { command: "own" } } });
		await write(join(cwd, ".mcp.json"), {
			mcpServers: { shared: { command: "own" } },
		});
		await write(join(cwd, ".pi", "mcp.json"), { mcpServers: { changed: { command: "own" } } });
		const names = (globalOnly: boolean) =>
			Object.keys(resolveMcpConfig({ cwd, agentDir, globalOnly }).config.mcpServers).sort();
		expect(names(false)).toEqual(["changed", "imported", "mine", "shared"]);
		expect(names(true)).toEqual(["changed", "mine"]);
		const own = projectMcpServers({ cwd, agentDir });
		expect(own.map(([name]) => name).sort()).toEqual(["changed", "imported", "shared"]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("managed snapshots, credential-safe override, removal, reset and malformed settings", async () => {
	const root = await mkdtemp(join(tmpdir(), "mcp-inventory-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(agentDir);
	await mkdir(cwd);
	const settings = join(agentDir, "settings.json");
	const state = {
		snapshots: [
			{
				id: "one",
				label: "Paste",
				definitions: {
					example: {
						url: "https://user:secret@example.com/?key=secret",
						headers: { Authorization: "secret" },
						bearerToken: "secret",
						env: { KEY: "secret" },
						oauth: { clientSecret: "secret" },
					},
				},
			},
		],
		overrides: { example: { url: "https://other.example/", env: null } },
	};
	try {
		await Bun.write(settings, JSON.stringify({ mica: { mcp: state } }));
		const resolved = resolveMcpConfig({ cwd, agentDir });
		expect(resolved.config.mcpServers.example?.headers).toBeUndefined();
		expect(resolved.config.mcpServers.example?.env).toBeUndefined();
		expect(resolved.entries.find((e) => e.name === "example")?.occurrences).toHaveLength(2);
		expect(JSON.stringify(redactMcpInventory(resolved))).not.toContain("secret");
		state.overrides = {} as typeof state.overrides;
		await Bun.write(settings, JSON.stringify({ mica: { mcp: state } }));
		expect(resolveMcpConfig({ cwd, agentDir }).revision).not.toBe(resolved.revision);
		expect(JSON.stringify(redactMcpInventory(resolveMcpConfig({ cwd, agentDir })))).not.toContain(
			"secret",
		);
		await Bun.write(settings, "{");
		expect(resolveMcpConfig({ cwd, agentDir }).problems.length).toBeGreaterThan(0);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("Claude project links stay live and native definitions explain shadowing", async () => {
	const root = await mkdtemp(join(tmpdir(), "mcp-links-"));
	const resolveIsolated = (): ReturnType<typeof resolveMcpConfig> => {
		const child = Bun.spawnSync(
			[
				process.execPath,
				"-e",
				`import {resolveMcpConfig} from ${JSON.stringify(join(import.meta.dir, "mcp-config.ts"))}; console.log(JSON.stringify(resolveMcpConfig(${JSON.stringify({ cwd: join(root, "project"), agentDir: join(root, "agent") })})))`,
			],
			{
				env: {
					...process.env,
					HOME: root,
					PI_MCP_CONFIG_MODE: "",
					PI_CODING_AGENT_DIR: join(root, "agent"),
				},
			},
		);
		expect(child.exitCode).toBe(0);
		return JSON.parse(child.stdout.toString());
	};
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	mkdirSync(cwd);
	mkdirSync(agentDir);
	const source = join(root, ".claude.json");
	const writeSource = (command: string) =>
		writeFileSync(
			source,
			JSON.stringify({ projects: { [cwd]: { mcpServers: { linked: { command }, invalid: 42 } } } }),
		);
	try {
		writeSource("first");
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				mica: {
					mcp: {
						links: [
							{ source: { path: source, projectSelector: cwd }, names: ["linked", "invalid"] },
						],
					},
				},
			}),
		);
		const first = resolveIsolated();
		expect(first.config.mcpServers.linked?.command).toBe("first");
		expect(first.entries.find((e) => e.name === "invalid")?.status).toBe("invalid");
		writeSource("second");
		const second = resolveIsolated();
		expect(second.config.mcpServers.linked?.command).toBe("second");
		expect(second.revision).not.toBe(first.revision);
		writeFileSync(
			join(agentDir, "mcp.json"),
			JSON.stringify({ mcpServers: { linked: { command: "native" } } }),
		);
		const native = resolveIsolated();
		expect(native.config.mcpServers.linked?.command).toBe("native");
		expect(native.entries.find((e) => e.name === "linked")?.occurrences[0]?.reason).toContain(
			"Shadowed",
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("native Codex and OpenCode definitions match adapter loading", async () => {
	const root = await mkdtemp(join(tmpdir(), "mcp-native-"));
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	await mkdir(cwd);
	await mkdir(agentDir);
	await mkdir(join(root, ".codex"));
	try {
		writeFileSync(
			join(root, ".codex", "config.toml"),
			`
[mcp_servers.codex]
url = "https://codex.example/mcp"
bearer_token_env_var = "CODEX_TOKEN"
[mcp_servers.codex.http_headers]
X-Source = "codex"
`,
		);
		writeFileSync(
			join(cwd, "opencode.json"),
			JSON.stringify({
				mcp: {
					local: {
						type: "local",
						command: ["never-started", "--flag"],
						environment: { KEY: "value" },
					},
					remote: { type: "remote", url: "https://opencode.example/mcp", oauth: false },
					disabled: { type: "local", command: ["never-started"], enabled: false },
				},
			}),
		);
		writeFileSync(
			join(agentDir, "mcp.json"),
			JSON.stringify({ settings: { hostConfigDiscovery: "on" } }),
		);
		const child = Bun.spawnSync(
			[
				process.execPath,
				"-e",
				`
import { resolveMcpConfig } from ${JSON.stringify(join(import.meta.dir, "mcp-config.ts"))};
import { loadMcpConfig } from "pi-mcp-adapter/config";
const context = ${JSON.stringify({ cwd, agentDir })};
console.log(JSON.stringify({ resolved: resolveMcpConfig(context), native: loadMcpConfig(${JSON.stringify(join(agentDir, "mcp.json"))}, context.cwd) }));
`,
			],
			{
				cwd: join(import.meta.dir, ".."),
				env: { ...process.env, HOME: root, PI_CODING_AGENT_DIR: agentDir, PI_MCP_CONFIG_MODE: "" },
			},
		);
		expect(child.exitCode).toBe(0);
		const { resolved, native } = JSON.parse(child.stdout.toString());
		expect(resolved.config).toEqual(native);
		expect(resolved.config.mcpServers.local).toEqual({
			command: "never-started",
			args: ["--flag"],
			env: { KEY: "value" },
		});
		expect(resolved.config.mcpServers.codex.bearerTokenEnv).toBe("CODEX_TOKEN");
		expect(resolved.config.mcpServers.disabled).toBeUndefined();
		for (const entry of resolved.entries)
			expect(entry.effective).toEqual(native.mcpServers[entry.name]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("raw source aliases and nested credentials are redacted in inventory and preview values", () => {
	const raw = {
		environment: { TOKEN: "secret" },
		http_headers: { Authorization: "secret" },
		env_http_headers: { Authorization: "secret" },
		oauth: {
			clientSecret: "secret",
			authServerMetadataUrl: "https://user:secret@example.com?key=secret",
		},
		bearerToken: "secret",
		url: "https://user:secret@example.com?key=secret",
	};
	const redacted = redactMcpInventory({
		entries: [{ occurrences: [{ raw }] }],
		candidates: [{ occurrences: [{ raw }] }],
		preview: raw,
	});
	expect(JSON.stringify(redacted)).not.toContain("secret");
	expect(redacted.preview.environment.TOKEN as unknown).toEqual({ present: true });
});

test("adapter stages preserve package fallbacks and partial OpenCode overrides; revisions cover manifests", async () => {
	const root = await mkdtemp(join(tmpdir(), "mcp-parity-"));
	try {
		const child = Bun.spawnSync(
			[
				process.execPath,
				"-e",
				`
import {mkdirSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {resolveMcpConfig} from ${JSON.stringify(join(import.meta.dir, "mcp-config.ts"))};
import {loadMcpConfig} from "pi-mcp-adapter/config";
const root=${JSON.stringify(root)}, cwd=join(root,"project"), agentDir=join(root,"agent"), pkg=join(root,"pkg"), plugin=join(root,"plugin");
for(const p of [cwd,agentDir,pkg,plugin,join(cwd,".pi"),join(root,".config/opencode")]) mkdirSync(p,{recursive:true});
const write=(p,v)=>writeFileSync(p,JSON.stringify(v));
write(join(pkg,"package.json"),{name:"fixture",pi:{mcp:"mcp.json"}});
write(join(pkg,"mcp.json"),{mcpServers:{demo:{command:"fallback",env:{BASE:"base"}},remote:{url:"https://example.com",oauth:{clientId:"base",scope:"read",clientSecret:"old"}}}});
write(join(plugin,"plugin.json"),{$schema:"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",name:"fixture-plugin"});
write(join(cwd,".pi/settings.json"),{packages:[pkg]});
write(join(root,".config/opencode/opencode.json"),{mcp:{partial:{type:"local",command:["original"],environment:{BASE:"base"}}}});
write(join(cwd,"opencode.json"),{mcp:{partial:{environment:{ADDED:"added"}}}});
write(join(agentDir,"mcp.json"),{settings:{hostConfigDiscovery:"on",agentPluginPaths:[plugin]},mcpServers:{fixture__demo:{command:"concrete"}}});
const context={cwd,agentDir};
const first=resolveMcpConfig(context), native=loadMcpConfig(join(agentDir,"mcp.json"),cwd);
writeFileSync(join(pkg,"package.json"),JSON.stringify({name:"fixture",pi:{mcp:"mcp.json"}})+" ");
const second=resolveMcpConfig(context);
writeFileSync(join(plugin,"plugin.json"),JSON.stringify({$schema:"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",name:"fixture-plugin"})+" ");
const third=resolveMcpConfig(context);
write(join(cwd,".pi/settings.json"),{packages:[pkg],mica:{mcp:{overrides:{fixture__demo:{env:null},fixture__remote:{oauth:{clientSecret:"new"}}}}}});
const patched=resolveMcpConfig(context);
console.log(JSON.stringify({first,native,patched,revisions:[first.revision,second.revision,third.revision]}));
`,
			],
			{
				cwd: join(import.meta.dir, ".."),
				env: {
					...process.env,
					HOME: root,
					XDG_CONFIG_HOME: join(root, ".config"),
					PI_CODING_AGENT_DIR: join(root, "agent"),
					PI_MCP_CONFIG_MODE: "",
				},
			},
		);
		expect(child.exitCode).toBe(0);
		const { first, native, patched, revisions } = JSON.parse(child.stdout.toString());
		expect(first.config).toEqual(native);
		expect(first.config.mcpServers.fixture__demo.command).toBe("concrete");
		expect(first.config.mcpServers.partial.env).toEqual({ BASE: "base", ADDED: "added" });
		expect(new Set(revisions).size).toBe(3);
		expect(patched.config.mcpServers.fixture__demo.env).toBeUndefined();
		expect(patched.config.mcpServers.fixture__demo.command).toBe("concrete");
		expect(patched.config.mcpServers.fixture__remote.oauth).toEqual({
			clientId: "base",
			scope: "read",
			clientSecret: "new",
		});
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
