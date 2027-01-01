import { afterAll, beforeAll, expect, test } from "bun:test";
import { DESKTOP_TURNS, PHONE_TURNS } from "../src/lib/turn-layout.ts";
import { setupChromium } from "./chromium-harness.ts";

const suite = setupChromium();
beforeAll(() => suite.start(), 60_000);
afterAll(() => suite.stop(), 60_000);

type Extra = {
	approval?: boolean;
	ask?: boolean;
	history?: boolean;
	/** The number of the first turn, when the ones before it are not loaded. */
	first?: number;
	sessionId?: string;
	composerFocusToken?: number;
	replyToken?: number;
};
type Fixture = {
	/** Show a turn for each number: a command, and an answer of that many paragraphs. */
	show: (answers: readonly number[], extra?: Extra) => void;
	/** Show one after the other as a busy page does, with no frame or timer in between. */
	burst: (shows: readonly (readonly number[])[]) => void;
	/** Where everything stands now. */
	read: () => {
		/** The strips on screen, in the stack and in the conversation. */
		folds: string[];
		slips: Record<string, number>;
		above: number;
		below: number;
		scrollTop: number;
		atEnd: boolean;
	};
	settle: () => Promise<void>;
};

async function open() {
	const page = await suite.blankPage();
	await page.setViewportSize({ width: 1000, height: 700 });
	await page.evaluate(async () => {
		const [reactUrl, clientUrl, domUrl, motionUrl, chatUrl, timelineUrl, cssUrl] = [
			"/node_modules/.vite/deps/react.js",
			"/node_modules/.vite/deps/react-dom_client.js",
			"/node_modules/.vite/deps/react-dom.js",
			"/node_modules/.vite/deps/motion_react.js",
			"/src/components/ChatView.tsx",
			"/src/lib/timeline.ts",
			"/src/index.css",
		];
		await import(cssUrl as string);
		const React = (await import(reactUrl as string)).default;
		const { createRoot } = (await import(clientUrl as string)).default;
		const { flushSync } = (await import(domUrl as string)).default;
		const { LazyMotion, domAnimation } = await import(motionUrl as string);
		const { ChatView } = await import(chatUrl as string);
		const { applyHistory, emptyTimeline } = await import(timelineUrl as string);
		const host = document.getElementById("root") as HTMLElement;
		host.style.cssText = "display: flex; flex-direction: column; height: 700px";
		const root = createRoot(host);
		const props = {
			compactedMessages: [],
			sessionLoadState: "ready",
			pending: false,
			historyLoaded: true,
			outgoing: [],
			queued: [],
			ask: null,
			extensionNotices: [],
			consumeRestoredDraft: () => null,
			hasOlder: false,
			loadingOlder: false,
			actions: [],
			models: [],
			modelLoadState: "idle",
			modelSwitching: false,
			commands: [],
			onLoadCommands: async () => {},
			onLoadModels: async () => {},
			onReload: async () => {},
			onResolveApproval: () => {},
			onAbort: () => Reflect.set(window, "aborts", (Reflect.get(window, "aborts") ?? 0) + 1),
		};
		const turn = (number: number, paragraphs: number) =>
			[
				{ role: "user", content: [{ type: "text", text: `question ${number}` }] },
				{
					role: "assistant",
					content: [
						{ type: "toolCall", id: `call:${number}`, name: "bash", arguments: { command: "ls" } },
					],
				},
				{
					role: "toolResult",
					toolCallId: `call:${number}`,
					toolName: "bash",
					isError: false,
					content: [{ type: "text", text: `output ${number}` }],
				},
				{
					role: "assistant",
					content: [{ type: "text", text: `answer ${number}\n\n`.repeat(paragraphs) }],
				},
			].map((message, at) => {
				const index = number * 4 + at;
				return { ...message, id: `msg:${index}`, index, timestamp: index };
			});
		const reader = () => document.querySelector(".chat-view__reader") as HTMLElement;
		const fixture: Fixture = {
			show: (
				answers,
				{ approval, ask, history, first = 1, sessionId = "session", ...tokens } = {},
			) => {
				const messages = answers.flatMap((paragraphs, index) => turn(index + first, paragraphs));
				const view = React.createElement(ChatView, {
					...props,
					sessionId,
					...tokens,
					ask: ask
						? {
								askId: "ask",
								askedAt: 0,
								questions: [{ id: "q", question: "Which one?", options: [{ label: "This" }] }],
							}
						: null,
					// The question goes before the server says the answer arrived.
					onAnswerAsk: async () => {
						fixture.show(answers, { sessionId });
						await new Promise((resolve) => setTimeout(resolve, 50));
					},
					timeline: {
						...applyHistory(emptyTimeline(), messages),
						approvals: approval
							? [
									{
										approvalId: "approval",
										toolName: "bash",
										input: { command: "ls" },
										expiresAt: Date.now() + 60_000,
									},
								]
							: [],
					},
					...(history
						? {
								resolvedHistory: {
									anchor: { sessionId: "session", entryId: "entry" },
									messageIds: [messages[0]?.id],
									page: { messages },
								},
							}
						: {}),
				});
				// As in the app: without it a run that opens stays at no height.
				root.render(React.createElement(LazyMotion, { features: domAnimation }, view));
			},
			burst: (shows) => {
				for (const answers of shows) flushSync(() => fixture.show(answers));
			},
			read: () => {
				const box = reader().getBoundingClientRect();
				const group = reader().querySelector(".chat-view__turns")?.getBoundingClientRect();
				const { scrollTop, scrollHeight, clientHeight } = reader();
				return {
					folds: [...reader().querySelectorAll<HTMLElement>(".fold-row")]
						.filter((row) => row.style.visibility !== "hidden")
						.map((row) => row.querySelector(".fold-row__label")?.textContent ?? ""),
					slips: Object.fromEntries(
						[...reader().querySelectorAll<HTMLElement>(".message-view__user-bubble")].map(
							(slip) => [slip.innerText, Math.round(slip.getBoundingClientRect().top - box.top)],
						),
					),
					above: Math.round((group?.top ?? 0) - box.top),
					below: Math.round(box.bottom - (group?.bottom ?? 0)),
					scrollTop: Math.round(scrollTop),
					atEnd: scrollHeight - scrollTop - clientHeight < 2,
				};
			},
			settle: () => new Promise((resolve) => setTimeout(resolve, 700)),
		};
		Object.assign(window, { fixture });
		await document.fonts.ready;
	});
	const showWith = (extra: Extra, ...answers: number[]) =>
		page.evaluate(
			async ({ answers, extra }) => {
				const { fixture } = window as unknown as { fixture: Fixture };
				fixture.show(answers, extra);
				await fixture.settle();
				return fixture.read();
			},
			{ answers, extra },
		);
	const show = (...answers: number[]) => showWith({}, ...answers);
	const read = () =>
		page.evaluate(async () => {
			const { fixture } = window as unknown as { fixture: Fixture };
			await fixture.settle();
			return fixture.read();
		});
	return { page, show, showWith, read };
}

/** Scroll until the reader is at one of its ends. */
async function wheelTo(page: Awaited<ReturnType<typeof open>>["page"], end: "top" | "bottom") {
	await page.locator(".chat-view__reader").hover();
	for (let turns = 0; turns < 200; turns += 1) {
		await page.mouse.wheel(0, end === "top" ? -160 : 160);
		const there = await page.locator(".chat-view__reader").evaluate(
			(reader, end) =>
				new Promise<boolean>((resolve) => {
					requestAnimationFrame(() => {
						const left = reader.scrollHeight - reader.scrollTop - reader.clientHeight;
						resolve((end === "top" ? reader.scrollTop : left) < 2);
					});
				}),
			end,
		);
		if (there) return;
	}
	throw new Error(`never reached the ${end}`);
}

test("turns stand in the middle until they fill the height, then the oldest ones fold", async () => {
	const { page, show } = await open();
	try {
		const first = await show(1);
		expect(first.folds).toEqual([]);
		expect(first.above).toBeGreaterThan(150);
		const second = await show(1, 1);
		expect(second.folds).toEqual([]);
		expect(second.above).toBeLessThan(first.above);

		const full = await show(...Array(9).fill(1));
		expect(full.folds.length).toBeGreaterThan(0);
		expect(full.folds.length).toBeLessThanOrEqual(4);
		expect(full.atEnd).toBe(true);
		expect(Object.keys(full.slips)).toContain("question 9");
	} finally {
		await page.close();
	}
});

test("a page behind on messages draws them all", async () => {
	const { page, show, read } = await open();
	try {
		await show(1);
		await page.evaluate(() => {
			const { fixture } = window as unknown as { fixture: Fixture };
			fixture.burst(Array.from({ length: 60 }, (_, more) => Array(more + 2).fill(1)));
		});
		const after = await read();
		expect(Object.keys(after.slips)).toContain("question 61");
		expect(after.atEnd).toBe(true);
	} finally {
		await page.close();
	}
});

test("a page too slow for the text that streams in draws all of it", async () => {
	const { page, show, read } = await open();
	try {
		await show(1);
		await page.evaluate(() => {
			const { fixture } = window as unknown as { fixture: Fixture };
			// Every draw takes longer than the wait between two of them.
			const real = performance.now.bind(performance);
			let late = 0;
			performance.now = () => {
				late += 200;
				return real() + late;
			};
			try {
				fixture.burst(Array.from({ length: 60 }, (_, more) => [more + 2]));
			} finally {
				performance.now = () => real() + late;
			}
		});
		expect((await read()).atEnd).toBe(true);
		expect(await page.getByText("answer 1", { exact: true }).count()).toBe(61);
	} finally {
		await page.close();
	}
});

test("a question takes the reply box's place, and gives it back with the focus", async () => {
	const { page, showWith } = await open();
	try {
		const input = page.locator(".session-composer__input");
		await showWith({}, 1, 1, 60);
		await input.focus();
		const box = await page.locator(".session-composer__card").boundingBox();

		await showWith({ ask: true }, 1, 1, 60);
		const card = await page.locator(".ask-card").boundingBox();
		expect([card?.x, card?.width, (card?.y ?? 0) + (card?.height ?? 0)]).toEqual([
			box?.x,
			box?.width,
			(box?.y ?? 0) + (box?.height ?? 0),
		]);
		expect(await input.isVisible()).toBe(false);
		// The end of the conversation can still be read above it.
		const end = await page.locator("[data-transcript-row]").last().boundingBox();
		expect((end?.y ?? 0) + (end?.height ?? 0)).toBeLessThan(card?.y ?? 0);

		await page.keyboard.press("1");
		await page.getByRole("button", { name: "Answer", exact: true }).click();
		await page.locator(".ask-card").waitFor({ state: "detached" });
		await page.waitForFunction(() => document.activeElement?.tagName === "TEXTAREA");

		// Closing a pane sends the focus to the reply box: the card stands in for it.
		await showWith({ ask: true }, 1, 1, 60);
		await page.locator(".fold-row").first().focus();
		await showWith({ ask: true, composerFocusToken: 1 }, 1, 1, 60);
		expect(await page.locator(".ask-card").getAttribute("data-collapsed")).toBe("false");
		await page.keyboard.press("Escape");
		expect(await page.evaluate(() => Reflect.get(window, "aborts"))).toBe(1);

		// What another pane puts in the box is written where it can be seen.
		await page.evaluate(async () => {
			const storeUrl = "/src/lib/files-store.ts";
			const { useFilesStore } = await import(storeUrl);
			useFilesStore.getState().insertReference("@src/index.ts");
		});
		await page.waitForFunction(
			() => (document.activeElement as HTMLTextAreaElement).value === "@src/index.ts",
		);
		expect(await input.isVisible()).toBe(true);

		// Discuss, on a plan that waits beside the question, asks for the box itself.
		await page.locator(".ask-card__head").click();
		expect(await input.isVisible()).toBe(false);
		await showWith({ ask: true, composerFocusToken: 2, replyToken: 1 }, 1, 1, 60);
		await page.keyboard.type(" later");
		expect(await input.inputValue()).toBe("@src/index.ts later");
		await showWith({}, 1, 1, 60);

		// A sentence being written keeps its place: the question waits above it.
		await input.fill("half a tho");
		await showWith({ ask: true }, 1, 1, 60);
		await page.keyboard.type("ught");
		expect(await input.inputValue()).toBe("half a thought");
		expect(await page.locator(".ask-card").getAttribute("data-collapsed")).toBe("true");
	} finally {
		await page.close();
	}
});

test("scrolling back opens the folded turns, and scrolling down folds them again", async () => {
	const { page, show, read } = await open();
	try {
		const before = await show(...Array(12).fill(1));
		expect(before.folds.length).toBeGreaterThan(1);

		await wheelTo(page, "top");
		const top = await read();
		expect(top.folds).toEqual([]);
		expect(top.slips["question 1"]).toBeGreaterThan(0);

		await wheelTo(page, "bottom");
		const after = await read();
		expect(after.folds).toEqual(before.folds);
		expect(after.atEnd).toBe(true);
	} finally {
		await page.close();
	}
});

test("a long answer keeps four strips above it, and folding takes its time", async () => {
	const { page, show, read } = await open();
	/** The strip of a turn on every frame after one notch of the wheel. */
	const film = async (label: string, notch: number) => {
		await page.evaluate((label) => {
			const frames: { shadow: number; formed: number }[] = [];
			Reflect.set(window, "frames", frames);
			let left = 90;
			const look = () => {
				const strip = [...document.querySelectorAll<HTMLElement>(".turn-stack > .fold-row")].find(
					(row) => row.querySelector(".fold-row__label")?.textContent === label,
				);
				if (strip)
					frames.push({
						shadow: Number(getComputedStyle(strip, "::before").opacity),
						formed: strip.offsetHeight,
					});
				left -= 1;
				if (left > 0) requestAnimationFrame(look);
			};
			requestAnimationFrame(look);
		}, label);
		await page.mouse.wheel(0, notch);
		await read();
		await page.waitForTimeout(900);
		return page.evaluate(
			() => Reflect.get(window, "frames") as { shadow: number; formed: number }[],
		);
	};
	try {
		const end = await show(...Array(8).fill(1), 60);
		expect(end.folds).toEqual(["5 earlier turns", "question 6", "question 7", "question 8"]);
		await page.locator(".chat-view__reader").hover();
		await page.mouse.wheel(0, -900);
		expect((await read()).folds).toEqual(end.folds);

		const last = page.locator(".turn-stack > .fold-row", { hasText: "question 8" });
		for (let notches = 0; notches < 30 && (await last.count()) > 0; notches += 1) {
			await page.mouse.wheel(0, -100);
			await read();
		}
		const folding = await film("question 8", 120);
		expect(new Set(folding.map(({ formed }) => formed)).size).toBeGreaterThan(5);
		expect(folding.at(-1)?.shadow).toBe(1);

		// What it comes off is a card with an edge of its own, so the strip goes without one.
		const opening = await film("question 8", -120);
		expect(new Set(opening.map(({ formed }) => formed)).size).toBeGreaterThan(5);
		expect(opening.at(-1)?.shadow).toBe(0);
	} finally {
		await page.close();
	}
});

test("a phone shows two strips at most, and the window's width decides", async () => {
	const { page, show, read } = await open();
	const folds = async (width: number) => {
		await page.setViewportSize({ width, height: 700 });
		return (await read()).folds;
	};
	try {
		await page.setViewportSize({ width: 374, height: 700 });
		expect((await show(1, 60)).folds).toEqual(["question 1"]);
		expect((await show(1, 1, 60)).folds).toEqual(["question 1", "question 2"]);
		expect((await show(1, 1, 1, 60)).folds).toEqual(["2 earlier turns", "question 3"]);
		expect((await show(...Array(8).fill(1), 60)).folds).toEqual(["7 earlier turns", "question 8"]);

		expect(await folds(1000)).toEqual([
			"5 earlier turns",
			"question 6",
			"question 7",
			"question 8",
		]);
		expect(await folds(374)).toEqual(["7 earlier turns", "question 8"]);

		await page.locator(".turn-stack > .fold-row", { hasText: "earlier turns" }).click();
		const list = page.locator(".turn-stack__list");
		await list.locator(".fold-row", { hasText: "question 5" }).click();
		await list.waitFor({ state: "detached" });
		const chosen = await read();
		expect(chosen.folds).toEqual(["3 earlier turns", "question 4"]);
		const under = 2 * PHONE_TURNS.step;
		expect(chosen.slips["question 5"]).toBeGreaterThan(under);
		expect(chosen.slips["question 5"]).toBeLessThan(under + 40);
	} finally {
		await page.close();
	}
});

test("the reply box measures in whole pixels, so text that fits gets no scrollbar", async () => {
	const { page, show } = await open();
	try {
		await show(1);
		for (const width of [1000, 374]) {
			await page.setViewportSize({ width, height: 700 });
			const line = await page
				.locator(".session-composer__input")
				.evaluate((input) => Number.parseFloat(getComputedStyle(input).lineHeight));
			expect(line).toBe(Math.round(line));
		}
	} finally {
		await page.close();
	}
});

test("a click on a folded turn goes to it, also from the list of earlier ones", async () => {
	const { page, show, read } = await open();
	try {
		await show(...Array(12).fill(1));
		const stack = page.locator(".turn-stack");
		await stack.locator(".fold-row", { hasText: "earlier turns" }).click();
		const list = page.locator(".turn-stack__list");
		await list.locator(".fold-row", { hasText: "question 1" }).first().click();
		await list.waitFor({ state: "detached" });
		const first = await read();
		expect(first.folds).toEqual([]);
		expect(first.slips["question 1"]).toBeLessThan(60);

		await show(...Array(13).fill(1));
		await page.locator(".jump-button").click();
		const { folds } = await read();
		const label = folds.at(-1) ?? "";
		await stack.locator(".fold-row", { hasText: label }).click();
		const opened = await read();
		expect(opened.folds).not.toContain(label);
		// Below the strips of the turns before it.
		expect(opened.slips[label]).toBeGreaterThan(opened.folds.length * DESKTOP_TURNS.step);
		expect(opened.slips[label]).toBeLessThan(260);
	} finally {
		await page.close();
	}
});

test("a strip leads to its turn while older ones arrive, and nothing moves after that", async () => {
	const { page, showWith, read } = await open();
	/** Where the turn is just after others are added, before anything had time to travel. */
	const straightAfter = (turns: number) =>
		page.evaluate(async (turns) => {
			const { fixture } = window as unknown as { fixture: Fixture };
			fixture.show(Array(turns).fill(1));
			await new Promise((resolve) => setTimeout(resolve, 60));
			return fixture.read().slips["question 14"];
		}, turns);
	try {
		const { folds } = await showWith({ first: 7 }, ...Array(12).fill(1));
		expect(folds).toContain("question 14");
		await page.locator(".turn-stack .fold-row", { hasText: "question 14" }).click();
		await straightAfter(18);
		const { slips } = await read();
		expect(slips["question 14"]).toBeGreaterThan(0);
		expect(slips["question 14"]).toBeLessThan(260);

		await page.locator(".turn-stack .fold-row", { hasText: "question 13" }).click();
		const there = (await read()).slips["question 14"];
		expect(there).toBeGreaterThan(slips["question 14"] ?? 0);
		expect(await straightAfter(19)).toBe(there);
	} finally {
		await page.close();
	}
});

test("older turns arrive without a strip moving", async () => {
	const { page, showWith, read } = await open();
	try {
		await showWith({ first: 21 }, ...Array(12).fill(3));
		await page.locator(".chat-view__reader").hover();
		await page.mouse.wheel(0, -500);
		const { folds, slips } = await read();
		expect(folds.length).toBe(4);

		/** The strips on every frame while twenty turns are put before them. */
		const seen = await page.evaluate(async () => {
			const { fixture } = window as unknown as { fixture: Fixture };
			const seen = new Set<string>();
			fixture.show(Array(32).fill(3));
			for (let frame = 0; frame < 40; frame += 1) {
				await new Promise(requestAnimationFrame);
				// What this frame paints is only there after its resize observers.
				await new Promise((resolve) => setTimeout(resolve));
				seen.add(fixture.read().folds.slice(1).join());
			}
			return [...seen];
		});
		expect(seen).toEqual([folds.slice(1).join()]);
		expect((await read()).slips).toEqual(slips);
	} finally {
		await page.close();
	}
});

test("a turn folded in a short conversation opens where it is clicked", async () => {
	const { page, show, read } = await open();
	try {
		await show(2, 2);
		await page.getByRole("button", { name: "Fold this turn" }).first().click({ force: true });
		expect((await read()).folds).toEqual(["question 1"]);
		const reader = await page.locator(".chat-view__reader").boundingBox();
		const strip = page.locator("[data-transcript-row] .fold-row");
		const row = await strip.boundingBox();
		await strip.click();
		const { slips } = await read();
		expect(slips["question 1"]).toBe(Math.round((row?.y ?? 0) - (reader?.y ?? 0)));
	} finally {
		await page.close();
	}
});

test("nothing folds under a reader who scrolled back, and new work folds again at the end", async () => {
	const { page, show, read } = await open();
	try {
		const before = await show(1, 1, 60);
		expect(before.atEnd).toBe(true);
		await page.locator(".chat-view__reader").hover();
		await page.mouse.wheel(0, -500);
		const back = await read();
		expect(back.atEnd).toBe(false);

		const grown = await show(1, 1, 60, 30);
		expect(grown.folds).toEqual(back.folds);
		expect(grown.scrollTop).toBe(back.scrollTop);

		await page.locator(".jump-button").click();
		await read();
		const live = await show(1, 1, 60, 30, 30);
		expect(live.atEnd).toBe(true);
		expect(live.folds.length).toBeGreaterThan(back.folds.length);
	} finally {
		await page.close();
	}
});

test("output that follows a click on Allow is followed to its end", async () => {
	const { page, showWith, read } = await open();
	try {
		expect((await showWith({ approval: true }, 1, 40)).atEnd).toBe(true);
		await page.getByRole("button", { name: "Allow", exact: true }).click();
		await page.evaluate(() =>
			(window as unknown as { fixture: Fixture }).fixture.show([1, 80], { approval: true }),
		);
		expect((await read()).atEnd).toBe(true);
	} finally {
		await page.close();
	}
});

test("a short conversation is still in the middle after a look at its history", async () => {
	const { page, show, showWith } = await open();
	try {
		const before = await show(1);
		expect(before.above).toBeGreaterThan(100);
		await showWith({ history: true }, 1);
		expect(await page.getByRole("button", { name: "Back to the session" }).count()).toBe(1);
		expect((await showWith({}, 1)).above).toBe(before.above);
	} finally {
		await page.close();
	}
});

test("a search that moves nothing leaves the reader following the end", async () => {
	const { page, show, read } = await open();
	try {
		await show(1, 1);
		await page.keyboard.press("Control+f");
		await page.locator(".chat-view__search-input").fill("answer 2");
		await read();
		await page.locator(".chat-view__search-input").press("Escape");
		await read();
		expect((await show(1, 60)).atEnd).toBe(true);
	} finally {
		await page.close();
	}
});

test("output a search opens in a conversation that just fits stays on screen", async () => {
	const { page, show, read } = await open();
	try {
		const before = await show(1, 5);
		expect(before.folds).toEqual([]);
		await page.keyboard.press("Control+f");
		await page.locator(".chat-view__search-input").fill("output 1");
		const found = await read();
		expect(found.folds).toEqual([]);
		expect(found.slips["question 1"]).toBeGreaterThan(-100);
	} finally {
		await page.close();
	}
});

test("a session opened with a search still running folds what does not fit", async () => {
	const { page, show, showWith } = await open();
	try {
		await show(1);
		await page.keyboard.press("Control+f");
		await page.locator(".chat-view__search-input").fill("answer 9");
		const other = await showWith({ sessionId: "other" }, ...Array(9).fill(1));
		expect(other.folds.length).toBeGreaterThan(0);
		expect(Object.keys(other.slips)).toContain("question 9");
	} finally {
		await page.close();
	}
});

test("a search hit opens the folded turn it is in and brings it on screen", async () => {
	const { page, show, read } = await open();
	try {
		for (const hit of ["answer 2", "output 2"]) {
			const before = await show(...Array(12).fill(1));
			expect(before.folds[0]).toEndWith("earlier turns");
			await page.keyboard.press("Control+f");
			await page.locator(".chat-view__search-input").fill(hit);
			const found = await read();
			const at = found.slips["question 2"] ?? Number.NaN;
			expect(at).toBeGreaterThan(-200);
			expect(at).toBeLessThan(500);
			// Nothing that was open closes while the reader is led back.
			for (const label of Object.keys(before.slips)) expect(found.folds).not.toContain(label);
			await page.locator(".chat-view__search-input").press("Escape");
			await page.locator(".jump-button").click();
			await read();
		}
	} finally {
		await page.close();
	}
});
