/**
 * Telling a person that a session wants them.
 *
 * The server announces a notice for every session, watched or not. This module decides
 * whether to raise it, and how.
 *
 * Three marks, from quietest to loudest. A count in the tab title, which needs no
 * permission and always happens. A short sound, which needs no permission either. A
 * notification the operating system draws, which needs permission the browser only
 * grants from a click.
 *
 * The decision is `noticeIsWorthRaising`, and it takes everything it reads as an
 * argument. That keeps the rule testable without a browser, which is where the real
 * risk lives: a notification for a chat you are already reading is worse than none.
 */
import type { SessionNotice } from "@mica/protocol";
import { type GuiSettings, useGuiSettings } from "./gui-settings.ts";

/** Which switch decides each kind of notice. */
const SWITCH_FOR: Record<SessionNotice["kind"], keyof GuiSettings> = {
	"turn.finished": "notifyOnTurnEnd",
	"turn.failed": "notifyOnFailure",
	"decision.waiting": "notifyOnDecision",
	"question.asked": "notifyOnQuestion",
};

/** How much of a `detail` a notification body carries before it is cut short. */
const MAX_DETAIL = 140;

export type NoticeAudience = {
	/** True when the notice is about the session on screen. */
	selected: boolean;
	/** True when this page is on screen and holds the keyboard. */
	watched: boolean;
};

/**
 * Whether this notice is worth a mark at all.
 *
 * Two rules. A switch that is off silences its kind everywhere. And nothing is ever
 * raised about the session you are already reading, on a page you are already looking
 * at, because you can see it happen.
 *
 * "Already reading" needs both halves. A selected session in a background tab is a
 * session you cannot see.
 */
export function noticeIsWorthRaising(
	notice: SessionNotice,
	settings: GuiSettings,
	audience: NoticeAudience,
): boolean {
	if (audience.selected && audience.watched) return false;
	return settings[SWITCH_FOR[notice.kind]] === true;
}

/**
 * What a notice says.
 *
 * The session's name is the title, because that is what the reader has to pick out from
 * a stack of notifications. What happened goes in the body.
 */
export function noticeWording(
	notice: SessionNotice,
	sessionName: string,
): { title: string; body: string } {
	const detail = notice.detail?.trim() ?? "";
	const short =
		detail.length > MAX_DETAIL ? `${detail.slice(0, MAX_DETAIL - 1).trimEnd()}…` : detail;

	switch (notice.kind) {
		case "turn.finished":
			return { title: sessionName, body: "The agent finished." };
		case "turn.failed":
			return { title: sessionName, body: short || "The agent stopped with an error." };
		case "question.asked":
			return {
				title: sessionName,
				body: short ? `The agent asks: ${short}` : "The agent has asked you a question.",
			};
		case "decision.waiting":
			return {
				title: sessionName,
				body: short
					? `The agent is waiting for your answer about ${short}.`
					: "The agent is waiting for your answer.",
			};
	}
}

/* ---------------------------------------------------------------- the browser side */

/** What the browser says about posting notifications. */
export type NotificationPermission = "unsupported" | "default" | "granted" | "denied";

export function notificationPermission(): NotificationPermission {
	if (typeof Notification === "undefined") return "unsupported";
	return Notification.permission as NotificationPermission;
}

/**
 * Ask the browser to let this page post notifications.
 *
 * Call it from a click. Browsers refuse the request outright when nothing was clicked,
 * and a refusal is remembered.
 */
export async function askForNotificationPermission(): Promise<NotificationPermission> {
	if (typeof Notification === "undefined") return "unsupported";
	try {
		return (await Notification.requestPermission()) as NotificationPermission;
	} catch {
		// Older browsers hand back a callback rather than a promise. Read what stands.
		return notificationPermission();
	}
}

/*
 * The tab title carries a count of what you have not looked at yet.
 *
 * Read once, because the page never renames itself. Anything already in front of the
 * name is stripped, so a reload during a count cannot compound it.
 */
const BASE_TITLE = (typeof document === "undefined" ? "" : document.title)
	.replace(/^\(\d+\)\s*/, "")
	.trim();

let unread = 0;

export function unreadFavicon(svg: string): string {
	// A favicon cannot read CSS variables; this is --facet-straw,
	// because the dot sits on the mark's graphite and away from its copper corner.
	return `data:image/svg+xml,${encodeURIComponent(svg.replace("</svg>", '<circle cx="104" cy="24" r="22" fill="#ecdba6"/></svg>'))}`;
}

let originalFavicon: string | undefined;
let dottedFavicon: Promise<string> | undefined;

function writeTitle(): void {
	if (typeof document === "undefined") return;
	const name = BASE_TITLE || "mica";
	document.title = unread === 0 ? name : `(${unread}) ${name}`;
	const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
	if (icon) {
		originalFavicon ??= icon.getAttribute("href") ?? "";
		const original = originalFavicon;
		if (unread === 0) icon.setAttribute("href", original);
		else {
			// Read from the served file because Vite will not import from `public/`.
			dottedFavicon ??= fetch(original)
				.then((response) => response.text())
				.then(unreadFavicon);
			void dottedFavicon
				.then((href) => {
					if (unread > 0) icon.setAttribute("href", href);
				})
				.catch(() => undefined);
		}
	}
	if (typeof navigator !== "undefined") {
		if (unread > 0) void navigator.setAppBadge?.(unread).catch(() => undefined);
		else void navigator.clearAppBadge?.().catch(() => undefined);
	}
}

/** Forget the count. Called when the person comes back to the page. */
export function clearUnreadMark(): void {
	if (unread === 0) return;
	unread = 0;
	writeTitle();
}

/**
 * Watch for the person coming back, and clear the count when they do.
 *
 * Returns a teardown, so the caller owns the listener rather than the module.
 */
export function watchForReturn(): () => void {
	if (typeof window === "undefined") return () => undefined;
	const onReturn = (): void => {
		if (document.visibilityState === "visible") clearUnreadMark();
	};
	window.addEventListener("focus", onReturn);
	document.addEventListener("visibilitychange", onReturn);
	return () => {
		window.removeEventListener("focus", onReturn);
		document.removeEventListener("visibilitychange", onReturn);
	};
}

/** True when this page is on screen and holds the keyboard. */
export function pageIsWatched(): boolean {
	if (typeof document === "undefined") return false;
	return document.visibilityState === "visible" && document.hasFocus();
}

/** The browser plays the supplied Opus tone where it can, with MP3 as fallback. */
const notificationSound =
	typeof Audio === "undefined"
		? undefined
		: (() => {
				const audio = new Audio();
				audio.preload = "auto";
				audio.src = audio.canPlayType('audio/ogg; codecs="opus"') ? "/notif.opus" : "/notif.mp3";
				return audio;
			})();

function playChime(): void {
	if (!notificationSound) return;
	try {
		notificationSound.currentTime = 0;
		void notificationSound.play().catch(() => undefined);
	} catch {
		// A browser that refuses to make a sound is not a reason to lose the notice.
	}
}

function postNotification(notice: SessionNotice, sessionName: string, open: () => void): void {
	if (notificationPermission() !== "granted") return;
	const { title, body } = noticeWording(notice, sessionName);
	try {
		/*
		 * Tagged with the session id, so a session replaces its own last notification
		 * rather than stacking. A chat that runs six short turns while you read another
		 * one should leave one mark, not six.
		 */
		const posted = new Notification(title, { body, tag: notice.sessionId });
		posted.onclick = () => {
			window.focus();
			clearUnreadMark();
			open();
			posted.close();
		};
	} catch {
		// Some browsers refuse to construct one outside a service worker. The tab
		// title and the sound still stand.
	}
}

/**
 * Act on one notice.
 *
 * `open` is what clicking the notification does. The store passes something that
 * selects the session, because this module has no business knowing how that works.
 */
export function reportNotice(
	notice: SessionNotice,
	options: { sessionName: string; selected: boolean; open: () => void },
): void {
	const settings = useGuiSettings.getState();
	const audience: NoticeAudience = {
		selected: options.selected,
		watched: pageIsWatched(),
	};
	if (!noticeIsWorthRaising(notice, settings, audience)) return;

	unread += 1;
	writeTitle();
	if (settings.notifySound) playChime();
	if (settings.notificationsEnabled) postNotification(notice, options.sessionName, options.open);
}
