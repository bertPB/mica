#!/usr/bin/env bun
/* The command `mica` of the `.deb`, which its icon runs too. It controls the service of this account. */
import { existsSync, readFileSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { join } from "node:path";
import { DeviceAuthStore } from "@mica/server/auth";
import { UI_ROOT, VERSION } from "./installation.ts";
import { type Outcome, type Problem, serveStartPage } from "./start-page.ts";

const UNIT = "mica.service";
const HELP = `mica ${VERSION}

  mica           Open mica in the browser, and start it if it does not run.
                 Without a screen: start it and make a pairing code.
  mica start     Start mica, now and from now on.
  mica stop      Stop mica, and do not start it again by itself.
  mica status    Whether it runs, and where.
  mica pair      Make a pairing code for another browser, app or phone.

Settings of the service: ~/.config/mica/service.env
What it printed:         journalctl --user -u mica`;

/** How long a browser may take to show the page. The first start of a snap is slow. */
const BROWSER_LIMIT_MS = 120_000;

class Stop extends Error {
	constructor(readonly problem: Problem) {
		super(problem.message);
	}
}
const stop = (message: string): never => {
	throw new Stop({ message });
};

const user = userInfo();
const lingers = () => existsSync(`/var/lib/systemd/linger/${user.username}`);
const hasScreen =
	!!(process.env.DISPLAY || process.env.WAYLAND_DISPLAY) && !process.env.SSH_CONNECTION;

/** The variable is not set after `sudo -iu`, and after `su` it can be that of another account. */
const env = { ...process.env, XDG_RUNTIME_DIR: `/run/user/${user.uid}` };

function run(...command: string[]): { ok: boolean; output: string } {
	const result = Bun.spawnSync(command, {
		env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "ignore",
	});
	return { ok: result.success, output: result.stdout.toString().trim() };
}
const LINGER = `sudo loginctl enable-linger ${user.username}`;
/** Is there while the systemd of this account runs. */
const SYSTEMD = `${env.XDG_RUNTIME_DIR}/systemd/private`;
const systemctl = (...args: string[]) => run("systemctl", "--user", "--quiet", ...args);

/** The address while it runs, and why it did not start when it failed. */
function state(): { active: string; says: string } {
	const { output } = systemctl("show", "--property=ActiveState,StatusText", UNIT);
	const of = (name: string) => new RegExp(`^${name}=(.*)$`, "m").exec(output)?.[1] ?? "";
	const active = of("ActiveState");
	if (!active)
		stop(
			`The systemd of your account does not run, because you are not signed in directly. This starts it, now and with the computer:\n  ${LINGER}`,
		);
	return { active, says: of("StatusText") };
}

function needSystemd(): void {
	if (user.uid === 0 && process.env.SUDO_UID)
		stop("Run mica without sudo. Its agents work as the account that starts it.");
	if (!existsSync("/run/systemd/system"))
		stop("mica needs systemd to keep it running, and this system was started without it.");
}

/** Without a screen nobody stays signed in, and the services of an account end with its last session. */
async function runWithoutSession(): Promise<void> {
	if (hasScreen || lingers()) return;
	if (!run("loginctl", "enable-linger").ok) {
		if (existsSync(SYSTEMD))
			console.error(
				`mica stops when you sign out. To keep it running, also after a restart:\n  ${LINGER}\n`,
			);
		return;
	}
	for (let tries = 0; tries < 50 && !existsSync(SYSTEMD); tries += 1) await Bun.sleep(100);
}

async function start(): Promise<string> {
	needSystemd();
	await runWithoutSession();
	if (state().active !== "active") {
		// After a few failures it would refuse even a click.
		systemctl("reset-failed", UNIT);
		const started = Bun.spawn(["systemctl", "--user", "--quiet", "enable", "--now", UNIT], {
			env,
			stdout: "ignore",
			stderr: "ignore",
		});
		await started.exited;
	}
	const { active, says } = state();
	if (active === "active") return says;
	if (says) stop(says);
	const { output } = run(
		// Only what mica printed, and not what systemd says about it.
		...["journalctl", "--user", "--identifier=mica"],
		...["--lines=15", "--output=cat", "--no-pager"],
	);
	throw new Stop({ message: "This is the last it printed:", log: output });
}

function pairingCode(): string {
	const store = new DeviceAuthStore(join(homedir(), ".mica", "server", "mica", "auth.sqlite"));
	try {
		return store.createPairingCode().code;
	} finally {
		store.close();
	}
}

const forReading = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

/** Who clicked the icon does not see what this prints. */
function notify(text: string): void {
	if (hasScreen && !process.stdout.isTTY && Bun.which("notify-send"))
		run("notify-send", "mica", text);
}

async function open(): Promise<void> {
	const address = start();
	if (!hasScreen || !Bun.which("xdg-open")) {
		notify("No browser could be opened. Run mica in a terminal.");
		return explain(await address);
	}
	const outcome = address.then(
		(at): Outcome => ({ address: () => `${at}/#pair=${pairingCode()}` }),
		(error): Outcome => ({
			problem: error instanceof Stop ? error.problem : { message: String(error) },
		}),
	);
	const page = serveStartPage(outcome, readFileSync(join(UI_ROOT, "favicon.svg"), "utf8"));
	const browser = Bun.spawn(["xdg-open", page.url], {
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
		// A browser that this starts stays open when the terminal is closed.
		detached: true,
	});
	browser.unref();
	const failed = browser.exited.then((code) => (code === 0 ? new Promise<never>(() => {}) : false));
	const opened = await Promise.race([
		page.shown.then(() => true),
		failed,
		Bun.sleep(BROWSER_LIMIT_MS).then(() => false),
	]);
	if (!opened) notify("No browser could be opened. Run mica in a terminal.");
	// Before this process ends, the answer has to arrive.
	await Bun.sleep(1_000);
	const at = await address;
	if (opened) console.log(`mica is running at ${at}`);
	else explain(at);
}

/** For a browser that this command cannot open itself. */
function explain(address: string): void {
	const { port } = new URL(address);
	console.log(`mica is running at ${address}

To open it from another computer, run this there and leave it open:
  ssh -L ${port}:127.0.0.1:${port} ${user.username}@${hostname()}

Then open ${address} there. It asks for this code, which works once, within five minutes:
  ${forReading(pairingCode())}`);
}

async function status(): Promise<number> {
	needSystemd();
	const { active, says } = state();
	if (active !== "active") {
		console.log(
			active === "failed" && says ? `mica did not start. ${says}` : "mica is not running.",
		);
		return 3;
	}
	console.log(`mica ${VERSION} is running at ${says}`);
	if (!lingers())
		console.log("It stops when you sign out. To keep it running: loginctl enable-linger");
	return 0;
}

async function main([command, ...rest]: string[]): Promise<number> {
	if (rest.length > 0) command = "?";
	switch (command) {
		case undefined:
			await open();
			return 0;
		case "start":
			console.log(`mica is running at ${await start()}`);
			return 0;
		case "stop":
			needSystemd();
			// Says so when systemd cannot be reached.
			state();
			systemctl("disable", "--now", UNIT);
			return 0;
		case "status":
			return status();
		case "pair":
			needSystemd();
			if (state().active !== "active") stop("mica is not running. Start it with: mica start");
			console.log(forReading(pairingCode()));
			return 0;
		case "--version":
			console.log(VERSION);
			return 0;
		case "help":
		case "--help":
			console.log(HELP);
			return 0;
		default:
			console.error(HELP);
			return 2;
	}
}

main(process.argv.slice(2)).then(
	(code) => process.exit(code),
	(error) => {
		if (!(error instanceof Stop)) throw error;
		const { message, log } = error.problem;
		console.error(`mica: ${message}${log ? `\n\n${log}` : ""}`);
		process.exit(1);
	},
);
