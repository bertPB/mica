import { afterAll, beforeAll, expect, test } from "bun:test";
import { setupChromium } from "../../tests/chromium-harness.ts";

const suite = setupChromium();
beforeAll(() => suite.start(), 60_000);
afterAll(() => suite.stop(), 60_000);
test("IndexedDB cache trims, validates, prunes and forgets profiles", async () => {
	const page = await suite.browser.newPage();
	try {
		await page.route(suite.origin, (route) =>
			route.fulfill({ contentType: "text/html", body: "<div></div>" }),
		);
		await page.goto(suite.origin);
		const result = await page.evaluate(async () => {
			const load = (url: string) => import(url);
			const { transcriptCache: cache } = await load("/src/lib/transcript-cache.ts");
			const entry = {
				profileId: "cache-test",
				sessionId: "one",
				savedAt: 1,
				messages: Array.from({ length: 205 }, (_, index) => ({
					id: `msg:${index}`,
					index,
					timestamp: 1,
					role: "user",
					content: [],
				})),
				hasOlder: false,
				totalMessages: 205,
			};
			await cache.saveTranscript(entry);
			const saved = await cache.readTranscript(entry.profileId, entry.sessionId);
			await cache.saveSessionList(entry.profileId, [], []);
			const hasList = await cache.hasSessionList(entry.profileId);
			await cache.prune(entry.profileId, []);
			const pruned = await cache.readTranscript(entry.profileId, entry.sessionId);
			await cache.saveTranscript({
				...entry,
				sessionId: "oversized",
				messages: [
					{ ...entry.messages[0], content: [{ type: "text", text: "x".repeat(2 * 1024 * 1024) }] },
				],
			});
			const oversized = await cache.readTranscript(entry.profileId, "oversized");
			for (let index = 0; index < 21; index++)
				await cache.saveTranscript({
					...entry,
					sessionId: `limit-${index}`,
					savedAt: index,
					messages: [],
				});
			const evicted = await cache.readTranscript(entry.profileId, "limit-0");
			const retained = await cache.readTranscript(entry.profileId, "limit-20");
			await cache.saveTranscript({
				...entry,
				sessionId: "damaged",
				messages: [{ role: "invalid" }],
			});
			const damaged = await cache.readTranscript(entry.profileId, "damaged");
			await cache.forgetProfile(entry.profileId);
			return {
				count: saved?.messages.length,
				older: saved?.hasOlder,
				hasList,
				pruned: pruned === undefined,
				forgotten: !(await cache.hasSessionList(entry.profileId)),
				oversized: oversized === undefined,
				evicted: evicted === undefined,
				retained: retained !== undefined,
				damaged: damaged === undefined,
			};
		});
		expect(result).toEqual({
			count: 200,
			older: true,
			hasList: true,
			pruned: true,
			forgotten: true,
			oversized: true,
			evicted: true,
			retained: true,
			damaged: true,
		});
	} finally {
		await page.close();
	}
}, 60_000);
