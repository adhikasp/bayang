import { beforeEach, describe, expect, it } from "vitest";
import {
	clampCpus,
	clampMem,
	clampNotes,
	diskNameFor,
	effectiveCpus,
	effectiveMemMiB,
	loadMachines,
	loadSettings,
	migrateLegacyConvos,
	persistMachines,
	sanitizeMachine,
} from "./model.ts";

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

describe("clamping", () => {
	it("snaps memory to its step within bounds", () => {
		expect(clampMem(undefined)).toBe(2048);
		expect(clampMem(100)).toBe(512);
		expect(clampMem(99999)).toBe(3072);
		expect(clampMem(1000)).toBe(1024);
	});
	it("keeps cpus between 1 and 4", () => {
		expect(clampCpus(0)).toBe(1);
		expect(clampCpus(9)).toBe(4);
		expect(clampCpus(2.4)).toBe(2);
	});
});

describe("sanitizeMachine", () => {
	it("fills a record from nothing", () => {
		const m = sanitizeMachine(null);
		expect(m.id).toBe("default");
		expect(m.name).toBe("Machine");
		expect(m.provider).toBe("openrouter");
		expect(m.net).toBe("fetch");
	});
	it("refuses an unknown provider or network", () => {
		const m = sanitizeMachine({ provider: "skynet" as any, net: "quantum" as any });
		expect(m.provider).toBe("openrouter");
		expect(m.net).toBe("fetch");
	});
	it("never carries credentials inside a machine record", () => {
		const m = sanitizeMachine({ ...({} as any), key: "sk-or-secret", goAuth: { access: "x" } } as any);
		expect(JSON.stringify(m)).not.toContain("secret");
		expect(Object.keys(m)).not.toContain("key");
	});
	it("trims and caps the name", () => {
		expect(sanitizeMachine({ name: "  my box  " }).name).toBe("my box");
		expect(sanitizeMachine({ name: "n".repeat(100) }).name).toHaveLength(40);
	});
});

describe("disk names", () => {
	it("keeps the legacy name for the default machine", () => {
		expect(diskNameFor(sanitizeMachine({ id: "default" }), 3)).toBe("kwdata-g3");
	});
	it("gives every other machine its own disk", () => {
		expect(diskNameFor(sanitizeMachine({ id: "m-abc" }), 3)).toBe("kwdata-m-abc");
	});
});

describe("effective sizing", () => {
	it("caps memory for the on-device provider", () => {
		expect(effectiveMemMiB(sanitizeMachine({ provider: "local", memMiB: 3072 }))).toBe(768);
		expect(effectiveMemMiB(sanitizeMachine({ provider: "openrouter", memMiB: 3072 }))).toBe(3072);
	});
	it("clamps cpus to 1 unless a Wisp worker can run them", () => {
		expect(effectiveCpus(sanitizeMachine({ net: "fetch", cpus: 4 }))).toBe(1);
		expect(effectiveCpus(sanitizeMachine({ net: "custom", cpus: 4 }))).toBe(4);
		expect(effectiveCpus(sanitizeMachine({ net: "custom", cpus: 4, provider: "local" }))).toBe(1);
	});
	it("says so in the editor when it narrows a choice", () => {
		expect(clampNotes(sanitizeMachine({ provider: "local" }))).toContain("caps guest RAM");
		expect(clampNotes(sanitizeMachine({ net: "fetch", cpus: 4 }))).toContain("clamped to 1");
		expect(clampNotes(sanitizeMachine({ net: "custom", cpus: 4 }))).toBe("");
		expect(clampNotes(null)).toBe("");
	});
});

describe("settings for a machine", () => {
	it("drops OpenCode Go without a Wisp, because it has no CORS", () => {
		const m = sanitizeMachine({ provider: "opencode-go", net: "fetch" });
		expect(loadSettings({}, m).provider).toBe("openrouter");
	});
	it("keeps OpenCode Go behind a Wisp", () => {
		const m = sanitizeMachine({ provider: "opencode-go", net: "custom", wisp: "wss://w/" });
		const s = loadSettings({}, m);
		expect(s.provider).toBe("opencode-go");
		expect(s.net).toBe("custom");
	});
	it("gives the on-device provider no Wisp at all", () => {
		expect(loadSettings({}, sanitizeMachine({ provider: "local", net: "custom" })).net).toBe("fetch");
	});
	it("keeps the key but only a usable goAuth", () => {
		expect(loadSettings({ key: "sk-or-x" }, null).key).toBe("sk-or-x");
		expect(loadSettings({ goAuth: { access: "a" } }, null).goAuth).toEqual({ access: "a" });
		expect(loadSettings({ goAuth: { refresh: "r" } }, null).goAuth).toBeNull();
	});
});

describe("migration from the pre-machines page", () => {
	it("creates the default machine from the legacy settings", () => {
		storage.setItem("bayang.settings", JSON.stringify({ key: "sk-or-1", net: "custom", wisp: "wss://w/", model: "stealth/tinsel-alpha" }));
		const { machines, activeId } = loadMachines(storage);
		expect(machines).toHaveLength(1);
		expect(activeId).toBe("default");
		const m = machines[0];
		expect(m.net).toBe("custom");
		expect(m.wisp).toBe("wss://w/");
		expect(m.model).toBe("stealth/tinsel-alpha");
	});

	it("leaves credentials in bayang.settings and nothing else", () => {
		storage.setItem("bayang.settings", JSON.stringify({ key: "sk-or-1", goAuth: { access: "a" }, net: "custom", wisp: "wss://w/" }));
		loadMachines(storage);
		const creds = JSON.parse(storage.getItem("bayang.settings") as string);
		expect(Object.keys(creds).sort()).toEqual(["goAuth", "key"]);
	});

	it("keeps the on-device choice on the machine", () => {
		storage.setItem("bayang.settings", JSON.stringify({ provider: "local" }));
		expect(loadMachines(storage).machines[0].provider).toBe("local");
	});

	it("restores a saved list and its active machine", () => {
		const saved = [sanitizeMachine({ id: "default" }), sanitizeMachine({ id: "m-2", name: "Second" })];
		storage.setItem("bayang.machines", JSON.stringify(saved));
		storage.setItem("bayang.activeMachine", "m-2");
		const { machines, activeId } = loadMachines(storage);
		expect(machines.map((m) => m.id)).toEqual(["default", "m-2"]);
		expect(activeId).toBe("m-2");
	});

	it("falls back to the default machine when the active id is gone", () => {
		storage.setItem("bayang.machines", JSON.stringify([sanitizeMachine({ id: "default" })]));
		storage.setItem("bayang.activeMachine", "deleted");
		expect(loadMachines(storage).activeId).toBe("default");
	});

	it("drops duplicate ids rather than showing two rows for one machine", () => {
		storage.setItem("bayang.machines", JSON.stringify([sanitizeMachine({ id: "x" }), sanitizeMachine({ id: "x" }), sanitizeMachine({ id: "default" })]));
		expect(loadMachines(storage).machines.map((m) => m.id)).toEqual(["x", "default"]);
	});

	it("recovers from a corrupt list by migrating again", () => {
		storage.setItem("bayang.machines", "[[[");
		const { machines } = loadMachines(storage);
		expect(machines.map((m) => m.id)).toEqual(["default"]);
	});

	it("round-trips the list and the active id", () => {
		const machines = [sanitizeMachine({ id: "default" }), sanitizeMachine({ id: "m-9" })];
		persistMachines(storage, machines, "m-9");
		expect(loadMachines(storage).activeId).toBe("m-9");
	});

	it("moves the legacy chat index under the default machine once", () => {
		storage.setItem("bayang.convos", '{"active":"browser","list":[]}');
		migrateLegacyConvos(storage);
		expect(storage.getItem("bayang.convos")).toBeNull();
		expect(storage.getItem("bayang.convos.default")).toBe('{"active":"browser","list":[]}');
		// a second run must not overwrite a newer default index with the stale one
		storage.setItem("bayang.convos", '{"stale":true}');
		storage.setItem("bayang.convos.default", '{"fresh":true}');
		migrateLegacyConvos(storage);
		expect(storage.getItem("bayang.convos.default")).toBe('{"fresh":true}');
	});
});
