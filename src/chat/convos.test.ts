import { beforeEach, describe, expect, it } from "vitest";
import { addConvo, ago, convoKeyFor, dropIfUnused, findConvo, loadConvos, newConvoId, removeConvo, saveConvos, touchConvo, type ConvoIndex } from "./convos.ts";

class FakeStorage implements Storage {
	private m = new Map<string, string>();
	get length() {
		return this.m.size;
	}
	clear() {
		this.m.clear();
	}
	getItem(k: string) {
		return this.m.has(k) ? (this.m.get(k) as string) : null;
	}
	key(i: number) {
		return [...this.m.keys()][i] ?? null;
	}
	removeItem(k: string) {
		this.m.delete(k);
	}
	setItem(k: string, v: string) {
		this.m.set(k, String(v));
	}
}

let storage: FakeStorage;
beforeEach(() => {
	storage = new FakeStorage();
});

describe("the index", () => {
	it("is per machine", () => {
		expect(convoKeyFor("default")).toBe("bayang.convos.default");
		expect(convoKeyFor("m-abc")).toBe("bayang.convos.m-abc");
		expect(convoKeyFor(null)).toBe("bayang.convos.default");
	});

	it("starts with the legacy single chat when nothing is stored", () => {
		const i = loadConvos(storage, "default");
		expect(i.active).toBe("browser");
		expect(i.list.map((c) => c.id)).toEqual(["browser"]);
	});

	it("survives a corrupt index instead of throwing at boot", () => {
		storage.setItem("bayang.convos.default", "{not json");
		expect(loadConvos(storage, "default").active).toBe("browser");
	});

	it("ignores an index whose active chat is not in the list", () => {
		storage.setItem("bayang.convos.default", JSON.stringify({ active: "gone", list: [{ id: "a", title: "", used: true, updated: 1 }] }));
		expect(loadConvos(storage, "default").active).toBe("browser");
	});

	it("round-trips through storage under the machine's key", () => {
		const i = loadConvos(storage, "m-1");
		addConvo(i, { provider: "openrouter", model: "m" });
		saveConvos(storage, "m-1", i);
		expect(loadConvos(storage, "m-1").list).toHaveLength(2);
		expect(loadConvos(storage, "m-2").list).toHaveLength(1);
	});

	it("keeps a machine's chats apart from another's", () => {
		const a = loadConvos(storage, "m-a");
		touchConvo(a, "hello", { provider: "openrouter", model: "x" });
		saveConvos(storage, "m-a", a);
		expect(loadConvos(storage, "m-b").list.every((c) => c.title !== "hello")).toBe(true);
	});
});

describe("touchConvo", () => {
	it("names the chat from its first message and pins the pair", () => {
		const i = loadConvos(storage, "default");
		touchConvo(i, "  run uname -m please  ", { provider: "opencode-go", model: "deepseek" });
		const c = findConvo(i, i.active) as any;
		expect(c.title).toBe("run uname -m please");
		expect(c.used).toBe(true);
		expect(c.provider).toBe("opencode-go");
		expect(c.model).toBe("deepseek");
	});

	it("truncates a long first message", () => {
		const i = loadConvos(storage, "default");
		touchConvo(i, "x".repeat(200), { provider: "openrouter", model: "m" });
		expect((findConvo(i, i.active) as any).title).toHaveLength(60);
	});

	it("never re-pins a chat whose pair is already recorded", () => {
		const i = loadConvos(storage, "default");
		touchConvo(i, "one", { provider: "openrouter", model: "old" });
		touchConvo(i, "two", { provider: "opencode-go", model: "new" });
		const c = findConvo(i, i.active) as any;
		expect(c.provider).toBe("openrouter");
		expect(c.model).toBe("old");
		expect(c.title).toBe("one");
	});

	it("sorts the list by last use", () => {
		const i = loadConvos(storage, "default");
		const a = addConvo(i, { provider: "openrouter", model: "m" }, 1000);
		const b = addConvo(i, { provider: "openrouter", model: "m" }, 2000);
		i.active = b.id;
		// The seeded "browser" chat keeps its own (real-clock) stamp; compare a and b.
		touchConvo(i, "b is first", { provider: "openrouter", model: "m" }, 5000);
		expect(i.list.indexOf(b)).toBeLessThan(i.list.indexOf(a));
		i.active = a.id;
		touchConvo(i, "a now", { provider: "openrouter", model: "m" }, 9000);
		expect(i.list.indexOf(a)).toBeLessThan(i.list.indexOf(b));
	});
});

describe("lifecycle", () => {
	it("adds a chat and makes it active", () => {
		const i = loadConvos(storage, "default");
		const c = addConvo(i, { provider: "local", model: "lfm3" });
		expect(i.active).toBe(c.id);
		expect(c.provider).toBe("local");
	});

	it("generates ids that do not collide", () => {
		const ids = new Set(Array.from({ length: 200 }, (_, n) => newConvoId(1700000000000 + n)));
		expect(ids.size).toBe(200);
	});

	it("drops a chat nobody wrote in", () => {
		const i = loadConvos(storage, "default");
		const c = addConvo(i, { provider: "openrouter", model: "m" });
		expect(i.list).toHaveLength(2);
		dropIfUnused(i, c.id);
		expect(i.list.find((x) => x.id === c.id)).toBeUndefined();
	});

	it("keeps a chat that was used", () => {
		const i = loadConvos(storage, "default");
		const c = addConvo(i, { provider: "openrouter", model: "m" });
		touchConvo(i, "hi", { provider: "openrouter", model: "m" });
		dropIfUnused(i, c.id);
		expect(i.list.find((x) => x.id === c.id)).toBeTruthy();
	});

	it("removes the active chat and falls back to the next one", () => {
		const i: ConvoIndex = loadConvos(storage, "default");
		const c = addConvo(i, { provider: "openrouter", model: "m" });
		const r = removeConvo(i, c.id);
		expect(r.list.find((x) => x.id === c.id)).toBeUndefined();
		expect(r.active).toBe("browser");
		expect(r.next?.id).toBe("browser");
	});

	it("never leaves the list empty", () => {
		const i: ConvoIndex = { active: "only", list: [{ id: "only", title: "", used: true, updated: 1 }] };
		const r = removeConvo(i, "only");
		expect(r.list).toHaveLength(1);
		expect(r.active).toBe(r.list[0].id);
	});
});

describe("ago", () => {
	const now = 1_700_000_000_000;
	it.each([
		[now, "now"],
		[now - 29_000, "now"],
		[now - 5 * 60_000, "5m"],
		[now - 3 * 3600_000, "3h"],
		[now - 2 * 86400_000, "2d"],
	])("%i → %s", (ts, want) => {
		expect(ago(ts, now)).toBe(want);
	});
	it("never goes negative for a clock that jumped", () => {
		expect(ago(now + 60_000, now)).toBe("now");
	});
});
