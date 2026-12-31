import { describe, expect, test } from "bun:test";
import { DraftShelf } from "./draft-shelf.ts";

describe("DraftShelf", () => {
	test("a draft comes back to the conversation it was written in, once", () => {
		const shelf = new DraftShelf<string>();
		shelf.hold("a", { text: "half a thought", attachments: ["diagram.png"] });
		shelf.hold("b", { text: "another", attachments: [] });
		expect(shelf.take("a")).toEqual({ text: "half a thought", attachments: ["diagram.png"] });
		expect(shelf.take("a")).toBeUndefined();
		expect(shelf.size).toBe(1);
	});

	test("an empty draft is not kept, and clears one that was", () => {
		const shelf = new DraftShelf<string>();
		shelf.hold("a", { text: "", attachments: [] });
		expect(shelf.size).toBe(0);
		shelf.hold("a", { text: "kept", attachments: [] });
		shelf.hold("a", { text: "", attachments: [] });
		expect(shelf.take("a")).toBeUndefined();
	});

	test("attachments alone are a draft worth keeping", () => {
		const shelf = new DraftShelf<string>();
		shelf.hold("a", { text: "", attachments: ["screenshot.png"] });
		expect(shelf.take("a")?.attachments).toEqual(["screenshot.png"]);
	});
});
