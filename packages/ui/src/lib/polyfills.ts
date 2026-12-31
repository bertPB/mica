/**
 * What the page needs from the platform and cannot yet count on.
 *
 * `Promise.withResolvers` arrived in Chromium 119 and Safari 17.4. The store's
 * reconnect recovery is built on it, and on an older browser that whole path threw
 * inside an async function whose rejection was swallowed: the socket opened, nothing
 * was subscribed, and the page stayed empty with no error anywhere. Imported before
 * anything else, so the check runs first.
 */
if (typeof Promise.withResolvers !== "function") {
	Promise.withResolvers = function withResolvers<T>(): PromiseWithResolvers<T> {
		let resolve!: (value: T | PromiseLike<T>) => void;
		let reject!: (reason?: unknown) => void;
		const promise = new Promise<T>((res, rej) => {
			resolve = res;
			reject = rej;
		});
		return { promise, resolve, reject };
	};
}
