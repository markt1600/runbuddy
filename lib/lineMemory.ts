// What each trainer has already said to this runner in GENERATED lines.
// The library has its own no-repeat set (CoachEngine.used); this is the
// same idea for the live writer, which otherwise starts every line with
// no idea it opened the same way yesterday. The most recent lines ride
// along in the prompt as "don't do these again".
//
// Device-local first (it has to work mid-run with no signal), mirrored to
// the account so a reinstall or a second phone carries on where the
// first left off.

import type { PersonaId } from "./types";

const LINES_KEY = "runbuddy-lines-said";
const USED_KEY = "runbuddy-phrases-used"; // CoachEngine's library no-repeat set
const KEEP = 24; // per trainer
/** How many go into each prompt: enough to steer, small enough to stay cheap. */
export const RECALL = 10;
const MAX_LEN = 220;

type Store = Partial<Record<PersonaId, string[]>>;

function load(): Store {
  try {
    const raw = JSON.parse(localStorage.getItem(LINES_KEY) ?? "{}") as unknown;
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Store) : {};
  } catch {
    return {};
  }
}

function save(store: Store) {
  try {
    localStorage.setItem(LINES_KEY, JSON.stringify(store));
  } catch {
    /* private mode, quota — memory is a nicety */
  }
}

/** The trainer's most recent generated lines, oldest first. */
export function recentLines(persona: PersonaId, n = RECALL): string[] {
  return (load()[persona] ?? []).slice(-n);
}

export function rememberLine(persona: PersonaId, text: string) {
  const line = text.trim().slice(0, MAX_LEN);
  if (!line) return;
  const store = load();
  const list = (store[persona] ?? []).filter((l) => l !== line);
  list.push(line);
  store[persona] = list.slice(-KEEP);
  save(store);
}

// ---- account mirror ----

export interface MemorySnapshot {
  /** Library phrase ids already played (the no-repeat set). */
  used: string[];
  lines: Store;
}

const cleanLines = (v: unknown): string[] =>
  Array.isArray(v)
    ? v.filter((l): l is string => typeof l === "string" && l.length > 0).map((l) => l.slice(0, MAX_LEN))
    : [];

/** Fold two memories together: nothing heard on either side is forgotten. */
export function mergeMemory(a: MemorySnapshot, b: MemorySnapshot): MemorySnapshot {
  const lines: Store = {};
  const personas = new Set([...Object.keys(a.lines), ...Object.keys(b.lines)]) as Set<PersonaId>;
  for (const p of personas) {
    // b's lines last: they are the caller's own, the freshest it knows of.
    const merged = [...cleanLines(a.lines[p]), ...cleanLines(b.lines[p])];
    lines[p] = merged.filter((l, i) => merged.lastIndexOf(l) === i).slice(-KEEP);
  }
  return { used: [...new Set([...a.used, ...b.used])], lines };
}

function localSnapshot(): MemorySnapshot {
  let used: string[] = [];
  try {
    const raw = JSON.parse(localStorage.getItem(USED_KEY) ?? "[]") as unknown;
    if (Array.isArray(raw)) used = raw.filter((x): x is string => typeof x === "string");
  } catch {
    /* empty */
  }
  return { used, lines: load() };
}

const PULLED_KEY = "runbuddy-memory-pulled";

/**
 * Mirror the memory to the account. The first time on a device (a new
 * phone, a reinstall) the account's copy is pulled and folded in; after
 * that the device is the authority and simply pushes. A union on every
 * sync would undo the library's recycle — a pool that has played through
 * clears its ids so it can start over, and the account's older copy would
 * put them straight back. Called on sign-in and after each run; every
 * failure is silent, because the device copy keeps working on its own.
 */
export async function syncMemory(): Promise<void> {
  try {
    let snapshot = localSnapshot();
    if (!localStorage.getItem(PULLED_KEY)) {
      const res = await fetch("/api/profile/memory");
      if (!res.ok) return;
      const data = (await res.json()) as { memory?: Partial<MemorySnapshot> | null };
      const remote: MemorySnapshot = {
        used: Array.isArray(data.memory?.used) ? data.memory!.used! : [],
        lines: (data.memory?.lines as Store) ?? {},
      };
      snapshot = mergeMemory(remote, snapshot);
      localStorage.setItem(USED_KEY, JSON.stringify(snapshot.used));
      save(snapshot.lines);
      localStorage.setItem(PULLED_KEY, "1");
    }
    await fetch("/api/profile/memory", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(snapshot),
    });
  } catch {
    /* offline or storage unavailable */
  }
}
