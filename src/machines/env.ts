// Environment variables for a machine, set in Settings → Environment.
//
// They are handed to the `kelir run` spawn inside the guest, so every command
// the agent runs (bash, git, curl) sees them, and nothing leaves the page: the
// list is a browser setting like the key, not part of the guest disk (exporting
// /home/user does not carry them) and not part of a machine record (so a new
// machine never inherits another machine's secrets).
//
// Names that would break the guest are refused rather than silently ignored:
// the page itself decides HOME, PATH and the provider credentials, and kelir
// reads its own KELIR_* variables from the environment.
export type EnvVar = { name: string; value: string };

export const ENV_MAX = 40;
export const VALUE_MAX = 4096;
const NAME_MAX = 64;

/** The exact variables the page sets for a turn; a person's copy would be overwritten. */
export const RESERVED_NAMES = ["HOME", "PATH", "PWD", "SHELL", "TERM", "USER", "LOGNAME", "OPENROUTER_API_KEY"];

export const envKeyFor = (machineId: string | null | undefined): string => `bayang.env.${machineId || "default"}`;

/** A POSIX identifier that is not one of the variables the page or kelir owns. */
export function nameProblem(name: string): string {
	const n = name.trim();
	if (!n) return "Give the variable a name.";
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(n)) return `“${n}” is not a valid variable name: letters, digits and _ only, not starting with a digit.`;
	if (n.length > NAME_MAX) return `The name is longer than ${NAME_MAX} characters.`;
	if (/^KELIR_/i.test(n)) return `${n} is kelir's own: it reads it to configure the guest, so the page sets it.`;
	if (RESERVED_NAMES.includes(n.toUpperCase())) return `${n} is set by the page for every turn and cannot be overridden.`;
	return "";
}

/** Drop blank rows and duplicate names (last one wins), cap the list and the values. */
export function sanitizeEnv(list: unknown): EnvVar[] {
	if (!Array.isArray(list)) return [];
	const out: EnvVar[] = [];
	const seen = new Map<string, number>();
	for (const raw of list) {
		const o = (raw || {}) as Partial<EnvVar>;
		const name = String(o.name ?? "")
			.trim()
			.slice(0, NAME_MAX);
		if (!name || nameProblem(name)) continue;
		const value = String(o.value ?? "")
			.replace(/[\r\n]+/g, " ")
			.slice(0, VALUE_MAX);
		const at = seen.get(name);
		if (at !== undefined) out[at] = { name, value };
		else {
			seen.set(name, out.length);
			out.push({ name, value });
		}
	}
	return out.slice(0, ENV_MAX);
}

/** The list as the spawn's `env` object (never contains a reserved name). */
export function envMap(list: unknown): Record<string, string> {
	const env: Record<string, string> = {};
	for (const { name, value } of sanitizeEnv(list)) env[name] = value;
	return env;
}

/** Every row's problem, so the editor can say which line is wrong before saving. */
export function rowProblems(rows: EnvVar[]): string[] {
	return rows.map((r) => nameProblem(r.name)).filter(Boolean);
}

export function loadEnv(storage: Storage, machineId: string | null | undefined): EnvVar[] {
	try {
		return sanitizeEnv(JSON.parse(storage.getItem(envKeyFor(machineId)) || "[]"));
	} catch {
		return [];
	}
}

export function saveEnv(storage: Storage, machineId: string | null | undefined, list: unknown): EnvVar[] {
	const clean = sanitizeEnv(list);
	storage.setItem(envKeyFor(machineId), JSON.stringify(clean));
	return clean;
}
