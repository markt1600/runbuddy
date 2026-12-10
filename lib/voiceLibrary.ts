import { PHRASE_LIBRARY } from "./phrases";
import { PACE_FIGURES } from "./paceFigures";
import { PERSONAS } from "./personas";
import { phraseHash } from "./phraseHash";
import type { Persona, Phrase, PersonaId, PhraseCategory } from "./types";

// Client-side registry of the full phrase library — static phrases shipped in
// the bundle plus AI-generated "extra" phrases stored server-side — and which
// of them have real rendered audio (committed static MP3s or Vercel Blob URLs).
// The coach reads it live, so phrases become available the moment they render.

const urls = new Map<string, string>(); // "<persona>/<id>" → audio url
const renderedAt = new Map<string, string>(); // "<persona>/<id>" → ISO recording time
const promoted = new Set<string>(); // "<persona>/<id>" — a real actor's take, not TTS
// Per-clip speech level from Admin's level check, and each trainer's average —
// the input to the play-time boost for clips that render far too soft.
const clipDb = new Map<string, number>(); // "<persona>/<id>" → dBFS
const trainerAvgDb = new Map<PersonaId, number>();
const PERSONA_IDS = Object.keys(PERSONAS) as PersonaId[];

const extras = Object.fromEntries(PERSONA_IDS.map((p) => [p, [] as Phrase[]])) as Record<
  PersonaId,
  Phrase[]
>;
let flags = { blob: false, elevenlabs: false, canRender: false, statusReached: false };
const voiceSpeeds = Object.fromEntries(
  PERSONA_IDS.map((p) => [p, PERSONAS[p].elevenLabsSpeed])
) as Record<PersonaId, number>;
const voiceVolumes = Object.fromEntries(
  PERSONA_IDS.map((p) => [p, PERSONAS[p].playbackVolume])
) as Record<PersonaId, number>;
const renderHashes = Object.fromEntries(
  PERSONA_IDS.map((p) => [p, {} as Record<string, string>])
) as Record<PersonaId, Record<string, string>>;
// Human-corrected wording (accepted studio edits) — applied to every phrase
// text this module hands out, so the coach and admin speak the fixed words.
const textOverrides = Object.fromEntries(
  PERSONA_IDS.map((p) => [p, {} as Record<string, string>])
) as Record<PersonaId, Record<string, string>>;
let stateLoaded = false;

const key = (persona: PersonaId, id: string) => `${persona}/${id}`;

// ---- Admin PIN (kept for the session; sent on credit-spending calls) ----

const PIN_KEY = "runbuddy-admin-pin";

export function storeAdminPin(pin: string) {
  try {
    sessionStorage.setItem(PIN_KEY, pin);
  } catch {
    /* private mode */
  }
}

export function adminPinHeaders(): Record<string, string> {
  try {
    const pin = sessionStorage.getItem(PIN_KEY);
    return pin ? { "x-admin-pin": pin } : {};
  } catch {
    return {};
  }
}

export function getPhraseUrl(persona: PersonaId, id: string): string | undefined {
  return urls.get(key(persona, id));
}

/**
 * Every rendered audio URL this persona could play — what the shell's
 * offline cache warms at run start, so a dead zone only silences the
 * improvised lines while the whole pre-rendered library keeps talking.
 */
export function renderedUrlsFor(persona: PersonaId): string[] {
  const prefix = `${persona}/`;
  const out: string[] = [];
  for (const [k, url] of urls) {
    if (k.startsWith(prefix)) out.push(url);
  }
  return out;
}

/** When this phrase's audio was recorded, if we know. */
export function getPhraseRenderedAt(persona: PersonaId, id: string): Date | null {
  const iso = renderedAt.get(key(persona, id));
  const d = iso ? new Date(iso) : null;
  return d && !isNaN(d.getTime()) ? d : null;
}

export function allPhrasesFor(persona: PersonaId, category?: PhraseCategory): Phrase[] {
  const o = textOverrides[persona];
  const merged = [...PHRASE_LIBRARY[persona], ...extras[persona]].map((p) =>
    o[p.id] ? { ...p, text: o[p.id] } : p
  );
  return category ? merged.filter((p) => p.category === category) : merged;
}

export function renderedCount(persona: PersonaId): number {
  return allPhrasesFor(persona).filter((p) => urls.has(key(persona, p.id))).length;
}

export function libraryFlags() {
  return { ...flags };
}

export interface GenerationProgress {
  state: "idle" | "checking" | "generating" | "done" | "unavailable" | "error";
  done: number; // phrases with audio (all personas)
  total: number; // all library phrases (static + extras)
  message?: string;
}

function allPhrasesAllPersonas(only?: PersonaId): { persona: PersonaId; id: string }[] {
  const ids = only ? [only] : PERSONA_IDS;
  return ids.flatMap((persona) =>
    allPhrasesFor(persona).map((p) => ({ persona, id: p.id }))
  );
}

function countKnown(only?: PersonaId): number {
  return allPhrasesAllPersonas(only).filter(({ persona, id }) => urls.has(key(persona, id)))
    .length;
}

function unavailableReason(): string {
  if (!flags.statusReached) return "Couldn't reach the server to check the voice library.";
  if (!flags.elevenlabs && !flags.blob)
    return "Set ELEVENLABS_API_KEY and connect a Vercel Blob store to enable voice rendering.";
  if (!flags.elevenlabs) return "ELEVENLABS_API_KEY is not set on the server.";
  if (!flags.blob)
    return "No Vercel Blob store connected — in Vercel: Storage → Create Database → Blob, then redeploy.";
  return "Voice rendering is not available.";
}

type LibraryStatus = {
  blob: boolean;
  elevenlabs: boolean;
  canRender: boolean;
  rendered: Record<string, string>;
  renderedAt?: Record<string, string>;
  renderHashes?: Record<string, Record<string, string>>;
  promoted?: string[];
  overrides?: Record<string, Record<string, string>>;
  extras: Record<string, Phrase[]>;
  voiceSettings?: Record<PersonaId, { speed: number; volume: number }>;
  loudness?: Record<
    PersonaId,
    { avgDb: number; files: Record<string, number> } | null
  >;
};

/** Fold a status payload into the registry. `live` is false for the cached copy. */
function applyStatus(data: LibraryStatus, live: boolean) {
  flags = { ...data, statusReached: live };
  for (const [k, url] of Object.entries(data.rendered)) {
    // A clip committed with the app wins; anything else follows the server,
    // so a newer render replaces what the cached copy pointed at.
    if (staticKeys.has(k)) continue;
    // Version the URL with its render moment. Audio blobs overwrite in
    // place at a stable pathname with a year of CDN cache, so a
    // re-render is otherwise invisible to BOTH the shell's on-disk
    // voice cache (keyed by URL hash) and any CDN copy — the old
    // recording would play forever. A changed ?v= makes it a new URL
    // everywhere at once.
    const at = data.renderedAt?.[k];
    const stamp = at ? Date.parse(at) : NaN;
    urls.set(k, isFinite(stamp) ? `${url}?v=${Math.floor(stamp / 1000)}` : url);
  }
  for (const [k, at] of Object.entries(data.renderedAt ?? {})) {
    renderedAt.set(k, at);
  }
  promoted.clear();
  for (const k of data.promoted ?? []) promoted.add(k);
  for (const persona of Object.keys(extras) as PersonaId[]) {
    extras[persona] = data.extras?.[persona] ?? [];
    renderHashes[persona] = data.renderHashes?.[persona] ?? {};
    textOverrides[persona] = data.overrides?.[persona] ?? {};
    const speed = data.voiceSettings?.[persona]?.speed;
    if (typeof speed === "number") voiceSpeeds[persona] = speed;
    const volume = data.voiceSettings?.[persona]?.volume;
    if (typeof volume === "number") voiceVolumes[persona] = volume;
    const loud = data.loudness?.[persona];
    if (loud && isFinite(loud.avgDb)) {
      trainerAvgDb.set(persona, loud.avgDb);
      for (const [id, db] of Object.entries(loud.files ?? {})) {
        if (isFinite(db)) clipDb.set(key(persona, id), db);
      }
    }
  }
}

// The last status the server gave us, kept on the device. Without it, one
// failed fetch at launch left the registry empty, and an empty registry
// means every line of the run comes out in the phone's own voice — even
// though the shell has the clips themselves cached on disk.
const STATUS_CACHE_KEY = "runbuddy-library-status";

function readCachedStatus(): LibraryStatus | null {
  try {
    const raw = localStorage.getItem(STATUS_CACHE_KEY);
    const data = raw ? (JSON.parse(raw) as LibraryStatus) : null;
    return data && typeof data.rendered === "object" ? data : null;
  } catch {
    return null;
  }
}

let manifestsLoaded = false;
const staticKeys = new Set<string>(); // clips shipped in the bundle's /audio folder
let loading: Promise<void> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryDelayMs = 5_000;

/** True once the server's own answer is in (not merely the cached copy). */
export function libraryStatusReached(): boolean {
  return flags.statusReached;
}

/**
 * Load static manifests + server status (flags, blob URLs, extra phrases).
 *
 * A load that never reached the server is NOT final. It used to be: the
 * "loaded" latch was set before the fetch, so a single failure at launch —
 * the app opened in a lift, a slow first request — was never retried, and
 * the shell keeps its page alive for days. Now a failed load falls back to
 * the cached copy, retries by itself with a growing delay, and any later
 * call (every visit to setup, the start of every run) tries again too.
 */
export async function loadLibraryState(force = false): Promise<void> {
  if (stateLoaded && flags.statusReached && !force) return;
  if (loading) return loading;
  loading = loadOnce().finally(() => {
    loading = null;
  });
  return loading;
}

async function loadOnce(): Promise<void> {
  stateLoaded = true;

  if (!manifestsLoaded) {
    manifestsLoaded = true;
    for (const persona of Object.keys(PHRASE_LIBRARY) as PersonaId[]) {
      try {
        const res = await fetch(`/audio/${persona}/manifest.json`);
        if (res.ok) {
          const ids: string[] = await res.json();
          ids.forEach((id) => {
            staticKeys.add(key(persona, id));
            urls.set(key(persona, id), `/audio/${persona}/${id}.mp3`);
          });
        }
      } catch {
        /* no static library — fine */
      }
    }
  }

  let reached = false;
  try {
    // Bounded: a request that hangs on a bad connection must fail and be
    // retried, not hold the registry empty for as long as it likes.
    const res = await fetch("/api/library/status", {
      signal: typeof AbortSignal !== "undefined" && "timeout" in AbortSignal
        ? AbortSignal.timeout(20_000)
        : undefined,
    });
    if (res.ok) {
      const data = (await res.json()) as LibraryStatus;
      applyStatus(data, true);
      reached = true;
      try {
        localStorage.setItem(STATUS_CACHE_KEY, JSON.stringify(data));
      } catch {
        /* quota or private mode — the cache is a safety net, not a need */
      }
    }
  } catch {
    /* offline, timed out or route missing */
  }

  if (reached) {
    retryDelayMs = 5_000;
    return;
  }
  // Not reached: speak from the last known library meanwhile, and keep trying.
  if (!flags.statusReached) {
    const cached = readCachedStatus();
    if (cached) applyStatus(cached, false);
    if (!retryTimer && typeof setTimeout !== "undefined") {
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void loadLibraryState();
      }, retryDelayMs);
      retryDelayMs = Math.min(retryDelayMs * 2, 60_000);
    }
  }
}

// ---- promoted audio: a real actor's take, promoted from the studio ----

/** True when this phrase's live audio is a studio-promoted actor recording. */
export function isPromoted(persona: PersonaId, id: string): boolean {
  return promoted.has(key(persona, id));
}

/** Ids of this persona's phrases whose live audio is a real actor's take. */
export function promotedPhrases(persona: PersonaId): string[] {
  return allPhrasesFor(persona)
    .filter((p) => promoted.has(key(persona, p.id)))
    .map((p) => p.id);
}

// ---- stale audio: the MP3 exists, but it says the old words ----

/**
 * True when a phrase has rendered audio that was cut from different text than
 * the phrase carries now. Editing wording without changing the id leaves the
 * old recording in place, because the gap-filling pass only looks for missing
 * files.
 *
 * Provenance only ever comes from a render that actually happened. Audio cut
 * before this tracking existed has none, and is reported current rather than
 * guessed at — an earlier version assumed such audio matched the text as it
 * read at a fixed commit, which flagged phrases that had since been correctly
 * re-rendered. Silence beats a false alarm: this now only flags a mismatch it
 * can prove, at the cost of saying nothing until a phrase has been voiced once
 * under the new bookkeeping.
 */
export function isPhraseStale(persona: PersonaId, id: string): boolean {
  if (!urls.has(key(persona, id))) return false; // nothing rendered to be stale
  const known = renderHashes[persona]?.[id];
  if (!known) return false;
  const phrase = allPhrasesFor(persona).find((p) => p.id === id);
  return !!phrase && phraseHash(phrase.text) !== known;
}

/** Every phrase whose audio is provably out of date, across one or all personas. */
export function stalePhrases(only?: PersonaId): { persona: PersonaId; id: string }[] {
  const personas = only ? [only] : PERSONA_IDS;
  return personas.flatMap((persona) =>
    allPhrasesFor(persona)
      .filter((p) => isPhraseStale(persona, p.id))
      .map((p) => ({ persona, id: p.id }))
  );
}

/**
 * Re-cut every out-of-date phrase. Sequential and force-rendering, same shape
 * as the gap-filling pass — this spends ElevenLabs credits, one call per phrase.
 * `skipPromoted` leaves real actor recordings alone even when their wording
 * has moved on: a take that says the old words wants a new take, not a
 * synthesized stand-in quietly swapped in by a bulk button.
 */
export async function reRenderStale(
  onProgress: (p: GenerationProgress) => void,
  only?: PersonaId,
  opts?: { skipPromoted?: boolean }
): Promise<void> {
  const stale = stalePhrases(only).filter(
    (s) => !(opts?.skipPromoted && promoted.has(key(s.persona, s.id)))
  );
  const total = stale.length;
  let done = 0;
  const report = (state: GenerationProgress["state"], message?: string) =>
    onProgress({ state, done, total, message });

  if (total === 0) {
    report("done");
    return;
  }
  if (!flags.canRender) {
    report("unavailable", unavailableReason());
    return;
  }

  let consecutiveFailures = 0;
  let lastError = "unknown";
  report("generating");
  for (const { persona, id } of stale) {
    try {
      await reRenderPhrase(persona, id); // records the new hash locally too
      done++;
      consecutiveFailures = 0;
      report("generating");
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      consecutiveFailures++;
      if (consecutiveFailures >= 3) {
        report(
          "error",
          `Voice rendering stopped after 3 straight failures — last error: ${lastError}`
        );
        return;
      }
    }
  }
  report("done");
}

/**
 * Render every phrase that lacks audio, one at a time. Reports progress.
 * Pass a persona to fill only that persona's gaps (e.g. a newly added coach)
 * without touching anything already rendered.
 */
export async function renderMissingPhrases(
  onProgress: (p: GenerationProgress) => void,
  only?: PersonaId
): Promise<void> {
  const report = (state: GenerationProgress["state"], message?: string) =>
    onProgress({
      state,
      done: countKnown(only),
      total: allPhrasesAllPersonas(only).length,
      message,
    });

  const missing = allPhrasesAllPersonas(only).filter(
    ({ persona, id }) => !urls.has(key(persona, id))
  );
  if (missing.length === 0) {
    report("done");
    return;
  }
  if (!flags.canRender) {
    report("unavailable", unavailableReason());
    return;
  }

  await renderList(missing, report);
}

/**
 * Render a list of phrases one by one — ElevenLabs concurrency limits are
 * low, and per-phrase progress is exactly what the UI wants. Stops after
 * three straight failures so a dead key doesn't burn the whole list.
 */
async function renderList(
  items: { persona: PersonaId; id: string }[],
  report: (state: GenerationProgress["state"], message?: string) => void
): Promise<void> {
  let consecutiveFailures = 0;
  let lastError = "unknown";
  report("generating");
  for (const { persona, id } of items) {
    try {
      const res = await fetch("/api/library/render", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ persona, id }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
      const data: { url: string } = await res.json();
      // Same ?v= versioning as the manifest load — a re-render must become a
      // new URL for the shell's disk cache and the CDN alike.
      urls.set(key(persona, id), `${data.url}?v=${Math.floor(Date.now() / 1000)}`);
      renderedAt.set(key(persona, id), new Date().toISOString());
      consecutiveFailures = 0;
      report("generating");
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      consecutiveFailures++;
      if (consecutiveFailures >= 3) {
        report(
          "error",
          `Voice rendering stopped after 3 straight failures — last error: ${lastError}`
        );
        return;
      }
    }
  }
  report("done");
}

// ---- Pace figures: the split read-out, in the trainer's own voice ----
// Outside the library proper (see lib/paceFigures), so they never count
// toward "missing", never enter a studio script, and rendering them can't
// touch a promoted actor take — the ids are their own.

/** How many of this trainer's 73 split clips (13 minutes + 60 seconds) have audio. */
export function paceFigureStatus(persona: PersonaId): { rendered: number; total: number } {
  const rendered = PACE_FIGURES.filter((p) => urls.has(key(persona, p.id))).length;
  return { rendered, total: PACE_FIGURES.length };
}

/** Render this trainer's split figures that don't have audio yet. */
export async function renderPaceFigures(
  persona: PersonaId,
  onProgress: (p: GenerationProgress) => void
): Promise<void> {
  const report = (state: GenerationProgress["state"], message?: string) => {
    const { rendered, total } = paceFigureStatus(persona);
    onProgress({ state, done: rendered, total, message });
  };
  const missing = PACE_FIGURES.filter((p) => !urls.has(key(persona, p.id))).map((p) => ({
    persona,
    id: p.id,
  }));
  if (missing.length === 0) {
    report("done");
    return;
  }
  if (!flags.canRender) {
    report("unavailable", unavailableReason());
    return;
  }
  await renderList(missing, report);
}

export function getVoiceSpeed(persona: PersonaId): number {
  return voiceSpeeds[persona];
}

/** Playback level for this persona, 0.4–4. Above 1 the native player amplifies. */
export function getVoiceVolume(persona: PersonaId): number {
  return voiceVolumes[persona];
}

// ---- Per-clip boost for soft renders ----
// A clip more than QUIET_FRACTION below its trainer's measured average gets a
// lift at play time: the trainer's level times BOOST_FACTOR, never above
// BOOST_CEILING (whichever is lower). Real actor takes are never touched, and
// a clip with no reading (never measured, or re-rendered since) plays at the
// trainer's level. Readings come from Admin's level check via /status.
const QUIET_FRACTION = 0.5; // "more than 50% below average" = under avg − 6 dB
const BOOST_FACTOR = 1.5;
const BOOST_CEILING = 5;

/** Admin's level check just measured these — apply without a status refetch. */
export function setClipLoudness(persona: PersonaId, avgDb: number, files: Record<string, number>) {
  if (isFinite(avgDb)) trainerAvgDb.set(persona, avgDb);
  for (const [id, db] of Object.entries(files)) {
    if (isFinite(db)) clipDb.set(key(persona, id), db);
    else clipDb.delete(key(persona, id));
  }
}

/** A re-render or promotion invalidates the clip's reading. */
export function forgetClipLoudness(persona: PersonaId, id: string) {
  clipDb.delete(key(persona, id));
}

const stripQuery = (u: string) => u.split("?")[0];

/**
 * The level a queued line should actually play at: the base (trainer level or
 * an explicit override), lifted for a pre-rendered clip known to be far below
 * its trainer's average. Only library URLs qualify — live lines carry no
 * reading and cues aren't speech.
 */
export function boostedVolume(audioUrl: string | undefined, base: number): number {
  if (!audioUrl || audioUrl.startsWith("data:") || audioUrl.startsWith("blob:")) return base;
  const bare = stripQuery(audioUrl);
  let hit: string | null = null;
  for (const [k, u] of urls) {
    if (stripQuery(u) === bare) {
      hit = k;
      break;
    }
  }
  if (!hit || promoted.has(hit)) return base;
  const db = clipDb.get(hit);
  const avg = trainerAvgDb.get(hit.split("/")[0] as PersonaId);
  if (db === undefined || avg === undefined) return base;
  if (db > avg + 20 * Math.log10(1 - QUIET_FRACTION)) return base;
  return Math.min(BOOST_CEILING, base * BOOST_FACTOR);
}

/** Admin: persist a new voice speed server-side. Takes effect on future renders. */
export async function saveVoiceSpeed(persona: PersonaId, speed: number): Promise<void> {
  await saveVoiceSetting(persona, { speed });
  voiceSpeeds[persona] = speed;
}

/** Admin: persist a playback level. Applies on the next run, no re-render. */
export async function saveVoiceVolume(persona: PersonaId, volume: number): Promise<void> {
  await saveVoiceSetting(persona, { volume });
  voiceVolumes[persona] = volume;
}

async function saveVoiceSetting(
  persona: PersonaId,
  patch: { speed?: number; volume?: number }
): Promise<void> {
  const res = await fetch("/api/library/voice-settings", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...adminPinHeaders() },
    body: JSON.stringify({ persona, ...patch }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error ?? `save failed (${res.status})`);
  }
}

/**
 * Force re-render every phrase for one persona — used after its ElevenLabs
 * voice ID (or speed) changes. Overwrites blob audio; URLs get a cache-buster
 * so the new voice plays immediately despite long-lived browser caching.
 * `skipPromoted` leaves studio-promoted actor recordings untouched — the mode
 * for refreshing TTS audio on a persona that has a real actor.
 */
export async function reRenderPersona(
  persona: PersonaId,
  onProgress: (p: GenerationProgress) => void,
  opts?: { skipPromoted?: boolean }
): Promise<void> {
  const pool = allPhrasesFor(persona).filter(
    (p) => !(opts?.skipPromoted && promoted.has(key(persona, p.id)))
  );
  const report = (state: GenerationProgress["state"], done: number, message?: string) =>
    onProgress({ state, done, total: pool.length, message });

  if (!flags.canRender) {
    report("unavailable", 0, unavailableReason());
    return;
  }
  let done = 0;
  let consecutiveFailures = 0;
  let lastError = "unknown";
  report("generating", 0);
  for (const phrase of pool) {
    try {
      const res = await fetch("/api/library/render", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...adminPinHeaders() },
        body: JSON.stringify({ persona, id: phrase.id, force: true }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
      const data: { url: string } = await res.json();
      urls.set(key(persona, phrase.id), `${data.url}?v=${Date.now()}`);
      renderedAt.set(key(persona, phrase.id), new Date().toISOString());
      promoted.delete(key(persona, phrase.id)); // now TTS again
      consecutiveFailures = 0;
      done++;
      report("generating", done);
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      consecutiveFailures++;
      if (consecutiveFailures >= 3) {
        report(
          "error",
          done,
          `Re-rendering stopped after 3 straight failures — last error: ${lastError}`
        );
        return;
      }
    }
  }
  report("done", done);
}

/**
 * Force one phrase to be re-rendered — for when its wording changed but its id
 * did not, which the "render missing" pass would otherwise skip entirely
 * because a file already exists at that path.
 */
export async function reRenderPhrase(persona: PersonaId, id: string): Promise<void> {
  const res = await fetch("/api/library/render", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...adminPinHeaders() },
    body: JSON.stringify({ persona, id, force: true }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error ?? `render failed (${res.status})`);
  }
  const data: { url: string } = await res.json();
  // Cache-buster: the blob path is unchanged, so the browser would happily
  // keep serving the old audio.
  urls.set(key(persona, id), `${data.url}?v=${Date.now()}`);
  renderedAt.set(key(persona, id), new Date().toISOString());
  promoted.delete(key(persona, id)); // now TTS again
  clipDb.delete(key(persona, id)); // the reading described the old bytes
  // Mirror the hash the server just recorded, so the row stops reading as
  // stale without waiting for a status refetch.
  const text = allPhrasesFor(persona).find((p) => p.id === id)?.text;
  if (text !== undefined) renderHashes[persona][id] = phraseHash(text);
}

/**
 * Re-render the clips the coach chains into the split sentence — this
 * trainer's pace lead-ins (synthesized ones only; an actor's promoted take
 * is left alone) and whichever split figures already have audio — so they
 * come back trimmed of silence. Sequential, like every other batch.
 */
export async function reRenderPaceAudio(
  persona: PersonaId,
  onProgress: (p: GenerationProgress) => void
): Promise<void> {
  const leads = allPhrasesFor(persona, "pace_lead")
    .filter((p) => urls.has(key(persona, p.id)) && !promoted.has(key(persona, p.id)))
    .map((p) => p.id);
  const figures = PACE_FIGURES.filter((p) => urls.has(key(persona, p.id))).map((p) => p.id);
  const ids = [...leads, ...figures];
  let done = 0;
  const report = (state: GenerationProgress["state"], message?: string) =>
    onProgress({ state, done, total: ids.length, message });
  if (ids.length === 0) {
    report("done");
    return;
  }
  report("generating");
  let failures = 0;
  for (const id of ids) {
    try {
      await reRenderPhrase(persona, id);
      done++;
      failures = 0;
      report("generating");
    } catch (err) {
      if (++failures >= 3) {
        report("error", `Stopped after 3 straight failures — ${err instanceof Error ? err.message : err}`);
        return;
      }
    }
  }
  report("done");
}

let autoStarted = false;

/** App-launch hook: load state, then top up the library automatically. */
export async function ensureVoiceLibrary(
  onProgress: (p: GenerationProgress) => void
): Promise<void> {
  if (autoStarted) return;
  autoStarted = true;
  onProgress({ state: "checking", done: 0, total: 0 });
  await loadLibraryState();
  await renderMissingPhrases(onProgress);
}

/**
 * Ask the server for `count` brand-new AI-written phrases, then render them.
 * Pass a category to top up just that bank rather than a spread.
 */
export async function expandLibrary(
  persona: PersonaId,
  count: number,
  onProgress: (p: GenerationProgress) => void,
  category?: PhraseCategory
): Promise<Phrase[]> {
  const res = await fetch("/api/library/expand", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...adminPinHeaders() },
    body: JSON.stringify({ persona, count, category }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error ?? `expand failed (${res.status})`);
  }
  const data: { phrases: Phrase[] } = await res.json();
  extras[persona] = [...extras[persona], ...data.phrases];
  await renderMissingPhrases(onProgress);
  return data.phrases;
}

// ---- Lifetime play stats (persisted across runs) ----

export type ServeKind = "prerendered" | "live" | "synth";
const LIFETIME_KEY = "runbuddy-lifetime-plays";

export function recordLifetimePlay(kind: ServeKind) {
  try {
    const cur = JSON.parse(localStorage.getItem(LIFETIME_KEY) ?? "{}");
    cur[kind] = (cur[kind] ?? 0) + 1;
    localStorage.setItem(LIFETIME_KEY, JSON.stringify(cur));
  } catch {
    /* private mode etc. */
  }
}

export function lifetimeStats(): Record<ServeKind, number> {
  try {
    const cur = JSON.parse(localStorage.getItem(LIFETIME_KEY) ?? "{}");
    return { prerendered: cur.prerendered ?? 0, live: cur.live ?? 0, synth: cur.synth ?? 0 };
  } catch {
    return { prerendered: 0, live: 0, synth: 0 };
  }
}

// One shared element for previews, so starting a new one stops the last.
let previewAudio: HTMLAudioElement | null = null;

export function stopPreview() {
  if (previewAudio) {
    previewAudio.pause();
    previewAudio.currentTime = 0;
  }
  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    window.speechSynthesis.cancel();
  }
}

/**
 * Preview a phrase: the pre-rendered ElevenLabs audio if we have it, else
 * synth. `onEnd` fires when the line finishes (not when a newer preview cuts
 * it off), so a play button can show that it is playing.
 */
export function playPhrase(persona: Persona, phrase: Phrase, onEnd?: () => void) {
  stopPreview();
  const url = getPhraseUrl(persona.id, phrase.id);
  if (url) {
    if (!previewAudio) previewAudio = new Audio();
    previewAudio.volume = Math.min(1, voiceVolumes[persona.id]); // levels >1 are native-only
    previewAudio.src = url;
    previewAudio.onended = onEnd ?? null;
    void previewAudio.play().catch(() => speakFallback(persona, phrase.text, onEnd));
  } else {
    speakFallback(persona, phrase.text, onEnd);
  }
}

/**
 * A sample line for auditioning a persona — prefers one that already has
 * rendered audio, so the preview is the real voice rather than the robotic
 * on-device fallback.
 */
export function pickSamplePhrase(persona: PersonaId): Phrase | null {
  const pool = allPhrasesFor(persona, "encourage");
  if (pool.length === 0) return null;
  const rendered = pool.filter((p) => urls.has(key(persona, p.id)));
  const source = rendered.length > 0 ? rendered : pool;
  return source[Math.floor(Math.random() * source.length)];
}

/** Does this persona have any pre-rendered audio at all? */
export function hasRenderedAudio(persona: PersonaId): boolean {
  return renderedCount(persona) > 0;
}

function speakFallback(persona: Persona, text: string, onEnd?: () => void) {
  if (!("speechSynthesis" in window)) {
    onEnd?.();
    return;
  }
  window.speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.rate = persona.tts.rate;
  u.pitch = persona.tts.pitch;
  u.lang = persona.tts.lang;
  if (onEnd) {
    u.onend = onEnd;
    u.onerror = onEnd;
  }
  window.speechSynthesis.speak(u);
}
