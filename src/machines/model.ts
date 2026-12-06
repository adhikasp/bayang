// Named machines: separate disks, RAM/CPUs and provider/network each.
//
// Credentials (the OpenRouter key, the OpenCode Go token) stay global in
// bayang.settings and are shared by every machine; a machine record never
// carries them, so adding a machine cannot copy a secret into another slot.
//
// Migration (the reason this file is more than a type): with no bayang.machines,
// one "default" machine adopts the legacy settings and keeps the legacy disk
// (bayang.disk + kwdata-g<N>) and the legacy chat index, so a visitor from before
// machines boots into exactly the disk they had and never sees the picker.
export type Provider = "openrouter" | "opencode-go" | "local";
export type NetMode = "fetch" | "custom";

export type Machine = {
	id: string;
	name: string;
	memMiB: number;
	cpus: number;
	provider: Provider;
	model: string;
	net: NetMode;
	wisp: string;
	createdAt: number;
	lastUsed: number;
};

export const MACHINES_KEY = "bayang.machines";
export const ACTIVE_MACHINE_KEY = "bayang.activeMachine";
export const MEM_MIN = 512;
export const MEM_MAX = 3072;
export const MEM_STEP = 256;
const CPUS_MAX = 4;
/** The on-device model lives in the tab, so the guest gets a smaller slice. */
export const GUEST_MIB_LOCAL = 768;

export const clampMem = (v: unknown): number => {
	const n = Math.round((Number(v) || 2048) / MEM_STEP) * MEM_STEP;
	return Math.min(MEM_MAX, Math.max(MEM_MIN, n));
};
export const clampCpus = (v: unknown): number => Math.min(CPUS_MAX, Math.max(1, Math.round(Number(v) || 1)));

export function sanitizeMachine(m: Partial<Machine> | null | undefined): Machine {
	const o = m || {};
	return {
		id: String(o.id || "default"),
		name:
			String(o.name || "Machine")
				.trim()
				.slice(0, 40) || "Machine",
		memMiB: clampMem(o.memMiB),
		cpus: clampCpus(o.cpus),
		provider: o.provider === "local" || o.provider === "opencode-go" ? o.provider : "openrouter",
		model: String(o.model || ""),
		net: o.net === "custom" ? "custom" : "fetch",
		wisp: String(o.wisp || ""),
		createdAt: Number(o.createdAt) || Date.now(),
		lastUsed: Number(o.lastUsed) || 0,
	};
}

/** The default machine keeps the pre-machines disk name; others get their own. */
export const diskNameFor = (m: Machine, diskGen: number): string => (m.id === "default" ? `kwdata-g${diskGen}` : `kwdata-${m.id}`);

export const providerLabel = (p: Provider): string => (p === "local" ? "On-device" : p === "opencode-go" ? "OpenCode Go" : "OpenRouter");
export const netLabel = (m: Machine): string => (m.provider === "local" ? "on-device" : m.net === "custom" ? "Custom Wisp" : "Direct");

/** The on-device provider cannot exceed what the tab can spare. */
export const effectiveMemMiB = (m: Machine): number => (m.provider === "local" ? Math.min(m.memMiB, GUEST_MIB_LOCAL) : m.memMiB);

/** Extra CPUs need a worker (Custom Wisp) and isolation; Direct runs on this thread. */
export const effectiveCpus = (m: Machine): number => (m.net === "custom" && m.provider !== "local" ? m.cpus : 1);

/** What the machine editor says about a choice it silently narrowed. */
export function clampNotes(m: Machine | null): string {
	if (!m) return "";
	const notes: string[] = [];
	if (m.provider === "local") notes.push(`The on-device provider caps guest RAM at ${GUEST_MIB_LOCAL} MiB (set ${m.memMiB} MiB).`);
	if (m.cpus > 1 && effectiveCpus(m) === 1)
		notes.push("CPUs are clamped to 1 in Direct mode: extra CPUs need Custom Wisp (worker mode + cross-origin isolation).");
	return notes.join(" ");
}

/**
 * The settings the page actually runs with. Two combinations cannot work and
 * are narrowed here rather than at the call site: OpenCode Go has no CORS on its
 * chat path, so it exists only behind a Wisp proxy; on-device is its own network
 * (the page, not the guest), so it has no Wisp at all.
 */
export function loadSettings(creds: { key?: string; goAuth?: any }, m: Machine | null) {
	const base = m || sanitizeMachine({ provider: "openrouter" });
	const provider: Provider = base.provider === "local" ? "local" : base.provider === "opencode-go" && base.net === "custom" ? "opencode-go" : "openrouter";
	return {
		key: creds.key || "",
		goAuth: creds.goAuth?.access ? creds.goAuth : null, // { access, refresh, expires }
		provider,
		net: (provider !== "local" && base.net === "custom" ? "custom" : "fetch") as NetMode,
		wisp: base.wisp || "",
		model: base.model || "",
	};
}

/** Every machine, migrated from the pre-machines settings on first run. */
export function loadMachines(storage: Storage, now = Date.now()): { machines: Machine[]; activeId: string; migrated: boolean } {
	let list: unknown = null;
	try {
		const parsed = JSON.parse(storage.getItem(MACHINES_KEY) || "null");
		if (Array.isArray(parsed)) list = parsed;
	} catch {
		// a corrupt list falls through to the migration below
	}
	let machines: Machine[] = [];
	if (Array.isArray(list)) {
		const seen = new Set<string>();
		machines = list
			.map((m) => sanitizeMachine(m as Machine))
			.filter((m) => {
				if (seen.has(m.id)) return false;
				seen.add(m.id);
				return true;
			});
	}
	let migrated = false;
	if (!machines.length) {
		// First run of the multi-machine page: adopt the single legacy machine.
		let s: any = {};
		try {
			s = JSON.parse(storage.getItem("bayang.settings") || "{}") || {};
		} catch {}
		const provider: Provider = s.provider === "local" ? "local" : s.provider === "opencode-go" && s.net === "custom" ? "opencode-go" : "openrouter";
		machines = [
			sanitizeMachine({
				id: "default",
				name: "Default",
				memMiB: 2048,
				cpus: 1,
				provider,
				model: s.model || "",
				net: provider !== "local" && s.net === "custom" ? "custom" : "fetch",
				wisp: s.wisp || "",
				createdAt: now,
				lastUsed: now,
			}),
		];
		// From here on bayang.settings holds credentials only.
		const creds: Record<string, unknown> = {};
		if (s.key) creds.key = s.key;
		if (s.goAuth) creds.goAuth = s.goAuth;
		storage.setItem("bayang.settings", JSON.stringify(creds));
		migrated = true;
	}
	const stored = storage.getItem(ACTIVE_MACHINE_KEY);
	const activeId = machines.some((m) => m.id === stored) ? (stored as string) : (machines.find((m) => m.id === "default") || machines[0]).id;
	return { machines, activeId, migrated };
}

export function persistMachines(storage: Storage, machines: Machine[], activeId: string | null): void {
	storage.setItem(MACHINES_KEY, JSON.stringify(machines));
	if (activeId) storage.setItem(ACTIVE_MACHINE_KEY, activeId);
}

/** The old single-chat index becomes the default machine's, not a copy of it. */
export function migrateLegacyConvos(storage: Storage): void {
	const legacy = storage.getItem("bayang.convos");
	if (legacy === null) return;
	if (storage.getItem("bayang.convos.default") === null) storage.setItem("bayang.convos.default", legacy);
	storage.removeItem("bayang.convos");
}

export function newMachineId(now = Date.now(), rand = Math.random): string {
	return `m-${now.toString(36)}${rand().toString(36).slice(2, 7)}`;
}
