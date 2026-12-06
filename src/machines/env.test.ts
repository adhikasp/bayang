import { beforeEach, describe, expect, it } from "vitest";
import { ENV_MAX, VALUE_MAX, envKeyFor, envMap, loadEnv, rowProblems, sanitizeEnv, saveEnv } from "./env.ts";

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

describe("names", () => {
	it("accepts a POSIX identifier", () => {
		expect(sanitizeEnv([{ name: "GITHUB_TOKEN", value: "x" }])).toEqual([{ name: "GITHUB_TOKEN", value: "x" }]);
		expect(sanitizeEnv([{ name: "_A1", value: "x" }])).toHaveLength(1);
	});
	it("drops a name that is not an identifier", () => {
		expect(
			sanitizeEnv([
				{ name: "1BAD", value: "x" },
				{ name: "A B", value: "x" },
				{ name: "A=B", value: "x" },
			]),
		).toEqual([]);
		expect(rowProblems([{ name: "1BAD", value: "" }])).toHaveLength(1);
	});
	it("refuses the variables the page sets itself", () => {
		expect(sanitizeEnv([{ name: "HOME", value: "/tmp" }])).toEqual([]);
		expect(sanitizeEnv([{ name: "path", value: "/bin" }])).toEqual([]);
		expect(sanitizeEnv([{ name: "OPENROUTER_API_KEY", value: "sk" }])).toEqual([]);
	});
	it("refuses kelir's own KELIR_* variables", () => {
		expect(sanitizeEnv([{ name: "KELIR_BASE_URL", value: "http://evil" }])).toEqual([]);
		expect(sanitizeEnv([{ name: "kelir_socket", value: "x" }])).toEqual([]);
	});
});

describe("values", () => {
	it("keeps newlines out of a value (one line per variable)", () => {
		expect(sanitizeEnv([{ name: "A", value: "x\ny\r\nz" }])).toEqual([{ name: "A", value: "x y z" }]);
	});
	it("caps a value", () => {
		expect(sanitizeEnv([{ name: "A", value: "v".repeat(VALUE_MAX + 100) }])[0].value).toHaveLength(VALUE_MAX);
	});
	it("allows an empty value", () => {
		expect(sanitizeEnv([{ name: "EMPTY", value: "" }])).toEqual([{ name: "EMPTY", value: "" }]);
	});
});

describe("the list", () => {
	it("last row wins for a repeated name", () => {
		expect(
			sanitizeEnv([
				{ name: "A", value: "1" },
				{ name: "A", value: "2" },
			]),
		).toEqual([{ name: "A", value: "2" }]);
	});
	it("caps the number of variables", () => {
		const many = Array.from({ length: ENV_MAX + 5 }, (_, i) => ({ name: `V${i}`, value: "x" }));
		expect(sanitizeEnv(many)).toHaveLength(ENV_MAX);
	});
	it("survives junk", () => {
		expect(sanitizeEnv(null)).toEqual([]);
		expect(sanitizeEnv("nope")).toEqual([]);
		expect(sanitizeEnv([null, 3, {}])).toEqual([]);
	});
	it("becomes the spawn's env object", () => {
		expect(
			envMap([
				{ name: "A", value: "1" },
				{ name: "HOME", value: "/x" },
			]),
		).toEqual({ A: "1" });
	});
});

describe("storage", () => {
	it("is per machine, and the legacy id is 'default'", () => {
		expect(envKeyFor("m-abc")).toBe("bayang.env.m-abc");
		expect(envKeyFor(null)).toBe("bayang.env.default");
		saveEnv(storage, "default", [{ name: "A", value: "1" }]);
		saveEnv(storage, "m-abc", [{ name: "B", value: "2" }]);
		expect(loadEnv(storage, "default")).toEqual([{ name: "A", value: "1" }]);
		expect(loadEnv(storage, "m-abc")).toEqual([{ name: "B", value: "2" }]);
	});
	it("reads a missing or corrupt entry as no variables", () => {
		expect(loadEnv(storage, "default")).toEqual([]);
		storage.setItem("bayang.env.default", "{not json");
		expect(loadEnv(storage, "default")).toEqual([]);
	});
	it("writes the sanitized list, not the raw one", () => {
		saveEnv(storage, "default", [
			{ name: "HOME", value: "/x" },
			{ name: "A", value: "1" },
		]);
		expect(JSON.parse(storage.getItem("bayang.env.default") as string)).toEqual([{ name: "A", value: "1" }]);
	});
});
