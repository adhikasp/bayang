// The chat index. Every conversation is one named kelir session in the guest
// (`kelir run --name <id>`), so the transcript itself lives on the data disk;
// this is only the list (id, title, last used, and the provider/model pair its
// session was created with), kept in this browser and **keyed by machine**.
//
// A chat carries the provider and model its kelir session ran with: kelir takes
// both from the session log and ignores --provider/--model on a resume, so a
// chat created under one provider must not be continued under another (it would
// call out with no key). That pair is what runTurn compares against.
export type Provider = "openrouter" | "opencode-go" | "local";

export type Convo = {
	id: string;
	title: string;
	used: boolean;
	updated: number;
	provider?: Provider;
	model?: string;
};

export type ConvoIndex = { active: string; list: Convo[] };

export const convoKeyFor = (machineId: string | null): string => `bayang.convos.${machineId || "default"}`;
export const convoTitle = (c: Convo | undefined): string => c?.title || "New chat";

/** The index for one machine, or a fresh one (first run, or an upgrade from the single "browser" session). */
export function loadConvos(storage: Storage, machineId: string | null): ConvoIndex {
	try {
		const c = JSON.parse(storage.getItem(convoKeyFor(machineId)) || "null");
		if (c && Array.isArray(c.list) && c.list.some((x: Convo) => x.id === c.active)) return c;
	} catch {
		// fall through: a corrupt index must not stop the page from booting
	}
	return { active: "browser", list: [{ id: "browser", title: "", used: true, updated: Date.now() }] };
}

export function saveConvos(storage: Storage, machineId: string | null, index: ConvoIndex): void {
	storage.setItem(convoKeyFor(machineId), JSON.stringify(index));
}

export function newConvoId(now = Date.now(), rand = Math.random): string {
	return `c-${now.toString(36)}${rand().toString(36).slice(2, 5)}`;
}

export function findConvo(index: ConvoIndex, id: string): Convo | undefined {
	return index.list.find((x) => x.id === id);
}

/** Called when a message is sent: the first one names the chat and pins its pair. */
export function touchConvo(index: ConvoIndex, text: string, fallback: { provider: Provider; model: string }, now = Date.now()): ConvoIndex {
	const c = findConvo(index, index.active);
	if (!c) return index;
	if (!c.title) c.title = text.replace(/\s+/g, " ").trim().slice(0, 60);
	if (!c.provider) {
		c.provider = fallback.provider;
		c.model = fallback.model;
	}
	c.used = true;
	c.updated = now;
	index.list.sort((a, b) => b.updated - a.updated);
	return index;
}

/** A new chat, optionally carrying the pair the machine is on now. */
export function addConvo(index: ConvoIndex, pair: { provider: Provider; model: string }, now = Date.now()): Convo {
	const fresh: Convo = { id: newConvoId(now), title: "", used: false, updated: now, provider: pair.provider, model: pair.model };
	index.list.unshift(fresh);
	index.active = fresh.id;
	return fresh;
}

/** Don't list a chat nobody wrote in: it leaves no session in the guest either. */
export function dropIfUnused(index: ConvoIndex, id: string): ConvoIndex {
	const c = findConvo(index, id);
	if (c && !c.used) index.list = index.list.filter((x) => x !== c);
	return index;
}

export function removeConvo(index: ConvoIndex, id: string): ConvoIndex & { next: Convo | null } {
	const i = index.list.findIndex((x) => x.id === id);
	if (i >= 0) index.list.splice(i, 1);
	if (!index.list.length) index.list.push({ id: "browser", title: "", used: false, updated: Date.now() });
	const wasActive = index.active === id;
	if (wasActive) index.active = index.list[0].id;
	return Object.assign(index, { next: wasActive ? index.list[0] : null });
}

/** "now", "5m", "3h", "2d": how a chat list shows recency. */
export function ago(ts: number, now = Date.now()): string {
	const m = Math.max(0, Math.round((now - ts) / 60000));
	if (m < 1) return "now";
	if (m < 60) return `${m}m`;
	if (m < 1440) return `${Math.round(m / 60)}h`;
	return `${Math.round(m / 1440)}d`;
}
