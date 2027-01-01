export class TabBlockedError extends Error {}

export const openPage = (url: string): void =>
	void openInBrowser(async () => url).catch(() => undefined);

/** Open an address that has to be asked for first, in a tab that knows nothing of this page. */
export async function openInBrowser(address: () => Promise<string | undefined>): Promise<void> {
	const openExternal = (globalThis as { __micaOpenExternal?: (url: string) => Promise<unknown> })
		.__micaOpenExternal;
	if (openExternal) {
		const url = await address();
		if (url) await openExternal(url);
		return;
	}
	// Opened before the wait, because a browser blocks a tab that comes too long after the click.
	const tab = window.open("about:blank", "_blank");
	if (tab) tab.opener = null;
	try {
		const url = await address();
		if (!url) {
			tab?.close();
			return;
		}
		if (!tab) throw new TabBlockedError();
		// Setting `location` from here would send this page's address along as the referrer.
		const link = tab.document.createElement("a");
		link.href = url;
		link.rel = "noreferrer";
		link.click();
	} catch (error) {
		tab?.close();
		throw error;
	}
}
