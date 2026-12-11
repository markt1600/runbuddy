import { allPhrasesFor, getPhraseUrl, getVoiceVolume, renderedCount } from "./voiceLibrary";
import type { Persona, Phrase, PhraseCategory, PhraseCondition, RunStats } from "./types";
import { vibrate, type VoiceEngine } from "./audio";
import type { RunEnvironment } from "./enviro";
import type { RunHistoryDigest } from "./history";
import { recentLines, rememberLine } from "./lineMemory";
import { hsFinishMs, wrFinishMs } from "./records";
import { PERSONAS } from "./personas";
import { paceFigureFor } from "./paceFigures";
import type { PersonaId } from "./types";

/** A friend's shoutout as the deliver endpoint hands it over, ready to play. */
export interface DeliveredShoutout {
  /** The queued message's id — reported back the moment it starts playing. */
  id?: string;
  fromName: string;
  kind: "voice" | "trainer";
  slot: "now" | "start" | "middle" | "end";
  text?: string;
  audioBase64: string;
  mime?: string;
  introBase64?: string;
}

// CoachEngine — decides WHAT the trainer says and WHEN.
// tick() is called ~1x/second by the run screen with fresh stats.

const ENCOURAGE_GAP_MS: [number, number] = [50_000, 95_000];
const ANECDOTE_GAP_MS: [number, number] = [180_000, 300_000];
const PACE_COOLDOWN_MS = 120_000;
// Target-pace mode: how far off the target counts as "off it". The dead band
// between the two keeps a marginal runner from being praised and scolded on
// alternating checks; being 2 min in is enough for the rolling pace to mean
// something (vs 3 min for the self-relative comparison, which needs an
// average worth deviating from).
const PACE_TARGET_SLOW = 1.04; // >4% over target pace = too slow
const PACE_TARGET_GOOD = 1.0; // at or under target = on pace
const PACE_TARGET_MIN_ELAPSED_MS = 120_000;
// Fractions of the target distance that earn a callout. The requested
// checkpoints, then a tighter run-in over the last stretch.
const PROGRESS_MARKS = [0.1, 0.25, 1 / 3, 0.5, 2 / 3, 0.75, 0.9, 0.94, 0.97, 0.99, 1];
/**
 * The chatter dial's bottom stop is not "rarely" but "essentials only": the
 * trainer marks the start, the finish, pauses and resumes, the target being
 * hit, and each kilometre with its split — and nothing else, so music or a
 * podcast can play through the run without being talked over. Friends'
 * shout-outs still get through: those are a person, not the trainer.
 */
const ESSENTIALS_AT = 0.5;
/**
 * One stop below that is silent: the five-second call before the start, one
 * short line when the run begins, one when it ends — and nothing in between.
 * No kilometres, no splits, no target, no words on a pause (the run screen's
 * pause and resume beeps still sound; they are not the trainer). A friend's
 * shout-out still gets through, for the same reason as above.
 */
const SILENT_AT = 0.25;

const FRESH_ANECDOTE_CHANCE = 0.5; // odds an anecdote slot asks the API for new material
const FRESH_ENCOURAGE_CHANCE = 0.25; // odds regular encouragement is freshly generated
// Pace reactions fire often, so a finite bank starts repeating inside one run
// however deep it is. Some of them come from the API instead.
const FRESH_PACE_CHANCE = 0.35;
// Duo mode: how often an ambient/pace slot becomes the pair talking to each
// other instead of one of them addressing the runner.
const DUO_BANTER_CHANCE = 0.5;
const DUO_PACE_BANTER_CHANCE = 0.4;

// How long a stop is allowed to run before the trainer starts commenting on it,
// and how often they come back to it. Scaled by the chatter setting like
// everything else.
const LOITER_FIRST_MS = 45_000;
const LOITER_REPEAT_MS: [number, number] = [40_000, 70_000];

/** "23:41" / "1:02:07" — how an effort time reads aloud in a prompt. */
function formatEffort(sec: number): string {
  const total = Math.round(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? `${h}:${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`
    : `${m}:${s.toString().padStart(2, "0")}`;
}

function formatPaceShort(secPerKm: number | null): string | undefined {
  if (secPerKm === null || !isFinite(secPerKm) || secPerKm > 30 * 60) return undefined;
  const m = Math.floor(secPerKm / 60);
  const s = Math.round(secPerKm % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

function between([a, b]: [number, number]) {
  return a + Math.random() * (b - a);
}

/** Who's running — from their account profile, when they're signed in. */
export interface RunnerInfo {
  name?: string;
  age?: number;
  heightCm?: number;
  weightKg?: number;
  gender?: "female" | "male";
  /** Travel mode compares this against the GPS city mid-run. */
  homeCity?: string;
}

/** Highest kilometre with a pre-rendered marker phrase. Beyond it we improvise. */
const MAX_KM_MARKER = 21;

/**
 * The one thing that can't be pre-rendered, written out so the device voice
 * reads it as a duration rather than two bare numbers.
 */
/**
 * Every line about the clock being stopped or going again — pause, resume,
 * auto-pause, auto-resume, the loitering nags — shares one topic, so a
 * flurry of flips plays only the latest state (see say() in lib/audio).
 */
const PAUSE_TOPIC = "pause-state";

function spokenDuration(totalSec: number): string {
  let m = Math.floor(totalSec / 60);
  let s = Math.round(totalSec % 60);
  if (s === 60) {
    m += 1;
    s = 0;
  }
  const mins = `${m} minute${m === 1 ? "" : "s"}`;
  const secs = `${s} second${s === 1 ? "" : "s"}`;
  if (m === 0) return secs;
  if (s === 0) return mins;
  return `${mins} ${secs}`;
}

export class CoachEngine {
  private persona: Persona;
  private voice: VoiceEngine;
  // The no-repeat set persists ACROSS runs. A fresh engine is built per run,
  // and when this set restarted empty each time, every run re-rolled from the
  // full pool — so with ~6 lines heard from a ~23-line category, favourites
  // repeated run after run while others went weeks unplayed. Persisted, each
  // pool now plays through completely before anything repeats. One global set
  // works because phrase ids are unique per persona; pick()'s recycle prunes
  // it per pool, so it never grows past the library.
  private static USED_KEY = "runbuddy-phrases-used";
  private used = CoachEngine.loadUsed();

  private static loadUsed(): Set<string> {
    try {
      const raw = localStorage.getItem(CoachEngine.USED_KEY);
      const arr = raw ? (JSON.parse(raw) as unknown) : [];
      return new Set(Array.isArray(arr) ? (arr as string[]) : []);
    } catch {
      return new Set(); // private mode etc. — per-run rotation still works
    }
  }

  private saveUsed() {
    try {
      localStorage.setItem(CoachEngine.USED_KEY, JSON.stringify([...this.used]));
    } catch {
      /* fine */
    }
  }
  private nextEncourageAt = 0;
  private nextAnecdoteAt = 0;
  private lastPaceEventAt = 0;
  private lastKmAnnounced = 0;
  private disposed = false;
  private env: RunEnvironment | null = null;
  private chattiness = 1.0;
  private targetKm = 0;
  private targetMin = 0;
  private targetPaceSec = 0;
  private progressDone = new Set<number>();
  private openerDone = false;
  private pausedSince = 0;
  private nextLoiterAt = 0;
  private loiterLevel = 0;
  /**
   * True from a deliberate pause until the runner (or their armed resume) ends
   * it. The tracker never auto-pauses or auto-resumes during a manual hold, so
   * these hooks should not be reachable then — but a stop-start announcement
   * over a pause the runner chose is exactly the thing they complained about,
   * so the coach refuses to voice one regardless of how it arrived.
   */
  private manualHold = false;
  private runner: RunnerInfo | null = null;
  private history: RunHistoryDigest | null = null;
  private mood: string | null = null;
  /**
   * Whether this run may ask the model for lines (lib/plan). The server
   * enforces it; this mirror just saves the round trip, so a free run never
   * waits on a request that will be refused. Off means the library, always.
   */
  private generated = true;
  private recordTold = new Set<"wr" | "hs">();
  /** Stored PRs from the account's history, and which have been beaten aloud. */
  private prs: { targetKm: number; sec: number; startedAt: number }[] | null = null;
  private prTold = new Set<number>();
  private cameoAt = 0; // when the second trainer barges in (0 = not scheduled)
  private cameoStarted = false;
  private nowPlaying: string | null = null;
  /** Duo mode: a second trainer coaches the whole run alongside the first. */
  private duo: Persona | null = null;
  private duoTurn = Math.random() < 0.5;
  private runStarted = false;
  /** Whoever spoke the last library line — the duo partner reacts to them. */
  private lastLibSpeaker: Persona | null = null;
  /** Duo set pieces: fired at a clock time (free runs) OR a fraction of the
   *  target (distance/time targets), so short runs still get the argument
   *  mid-run instead of never. */
  private duoPieces: { at?: number; frac?: number; kind: "duet" | "argument" }[] = [];
  /** Friends' shoutouts waiting for their slot in this run. */
  private shoutoutQueue: { at?: number; frac?: number; s: DeliveredShoutout }[] = [];
  /** Set by the run screen: a message just started playing — tell the sender,
   *  and let the run count its cheers. */
  onShoutoutPlayed: ((id: string, fromName: string) => void) | null = null;

  constructor(
    persona: Persona,
    voice: VoiceEngine,
    chattiness = 1.0,
    targetKm = 0,
    targetMin = 0,
    targetPaceSec = 0
  ) {
    this.persona = persona;
    this.voice = voice;
    this.chattiness = Math.min(2, Math.max(SILENT_AT, chattiness));
    this.targetKm = targetKm > 0 ? targetKm : 0;
    this.targetMin = targetMin > 0 ? targetMin : 0;
    this.targetPaceSec = targetPaceSec > 0 ? targetPaceSec : 0;
  }

  /** Treadmill (time-target) runs: checkpoints come off the clock. */
  private announceTimeProgress(stats: RunStats): boolean {
    const totalMs = this.targetMin * 60_000;
    const frac = stats.elapsedMs / totalMs;
    const next = PROGRESS_MARKS.find((m) => !this.progressDone.has(m) && frac >= m);
    if (next === undefined) return false;
    PROGRESS_MARKS.filter((m) => m <= next).forEach((m) => this.progressDone.add(m));

    if (next >= 1) {
      this.sayFromLibrary("target_hit");
      return true;
    }

    const remainingSec = Math.max(0, (totalMs - stats.elapsedMs) / 1000);
    if (!this.sayTargetCheckpoint("progress_time", this.targetMin, next)) {
      // Not a preset target (or not rendered yet) — generic line plus the
      // figures in the device voice.
      const left =
        remainingSec < 90
          ? `${Math.max(10, Math.round(remainingSec / 10) * 10)} seconds to go.`
          : `${Math.round(remainingSec / 60)} minutes to go.`;
      this.sayFromLibrary("progress");
      this.voice.say(
        `${Math.round(next * 100)} percent of your ${this.targetMin} minutes. ${left}`
      );
    }
    void this.fetchFresh("progress", stats, {
      targetMinutes: this.targetMin,
      progressPercent: Math.round(next * 100),
      remainingMinutes: Number((remainingSec / 60).toFixed(1)),
      treadmill: true,
    }).then((line) => {
      if (line && !this.disposed) this.voice.say(line.text, line.url);
    });
    return true;
  }

  /**
   * Fires once per checkpoint on the way to the target: the fractions the
   * runner asked for, then a tighter run-in as the finish approaches.
   * Returns true when something was said this tick.
   */
  private announceTargetProgress(stats: RunStats): boolean {
    const frac = stats.distanceKm / this.targetKm;
    const next = PROGRESS_MARKS.find((m) => !this.progressDone.has(m) && frac >= m);
    if (next === undefined) return false;

    // Everything at or below the crossed mark is now spent — prevents a burst
    // of back-to-back callouts if GPS delivers a big jump.
    PROGRESS_MARKS.filter((m) => m <= next).forEach((m) => this.progressDone.add(m));

    const remainingKm = Math.max(0, this.targetKm - stats.distanceKm);

    // The target landing on a whole kilometre would otherwise be announced twice.
    this.lastKmAnnounced = Math.max(this.lastKmAnnounced, Math.floor(stats.distanceKm));

    if (next >= 1) {
      this.sayFromLibrary("target_hit");
      return true;
    }

    if (!this.sayTargetCheckpoint("progress_km", this.targetKm, next)) {
      // Not a preset target (or not rendered yet) — generic line plus the
      // figures in the device voice.
      this.sayFromLibrary("progress");
      const left =
        remainingKm < 0.2
          ? `${Math.max(50, Math.round((remainingKm * 1000) / 10) * 10)} metres to go.`
          : `${remainingKm.toFixed(1)} kilometres to go.`;
      this.voice.say(`${Math.round(next * 100)} percent of your ${this.targetKm} K. ${left}`);
    }
    void this.fetchFresh("progress", stats, {
      targetKm: this.targetKm,
      progressPercent: Math.round(next * 100),
      remainingKm: Number(remainingKm.toFixed(2)),
    }).then((line) => {
      if (line && !this.disposed) this.voice.say(line.text, line.url);
    });
    return true;
  }

  /** Bottom of the chatter dial: essentials only, see ESSENTIALS_AT. */
  private get essentials(): boolean {
    return this.chattiness <= ESSENTIALS_AT;
  }

  /** The very bottom of the dial, see SILENT_AT. Silent is also essentials. */
  private get silent(): boolean {
    return this.chattiness <= SILENT_AT;
  }

  /** Gap until the next scheduled interjection, scaled by the chatter setting. */
  private gap(range: [number, number]): number {
    return between(range) / this.chattiness;
  }

  /**
   * Retune mid-run. Rescaling whatever is already pending is the point: turning
   * the dial up should be audible soon, not after the interjection that was
   * already scheduled under the old setting finally comes round.
   */
  setChattiness(v: number) {
    const next = Math.min(2, Math.max(SILENT_AT, v));
    if (next === this.chattiness) return;
    const now = Date.now();
    const ratio = this.chattiness / next; // chattier => shorter remaining wait
    this.nextEncourageAt = now + Math.max(0, this.nextEncourageAt - now) * ratio;
    this.nextAnecdoteAt = now + Math.max(0, this.nextAnecdoteAt - now) * ratio;
    this.chattiness = next;
  }

  /** Weather + locality, fetched by the run screen once GPS locks on. */
  setEnvironment(env: RunEnvironment) {
    this.env = env;
  }

  /**
   * Mid-run trainer swap. Run state (records told, PRs beaten, checkpoints
   * crossed) survives — it belongs to the run, not the voice. The newcomer
   * announces themselves with one of their start lines; whatever the old
   * trainer had queued is dropped so the handover is clean.
   */
  setPersona(persona: Persona) {
    if (persona.id === this.persona.id || this.disposed) return;
    this.persona = persona;
    this.voice.setPersona(persona);
    this.voice.clearPending();
    this.sayFromLibrary("start");
  }

  /**
   * Duo mode: a second trainer joins for the whole run. Library lines
   * alternate between the two voices, and the pair break into live duets,
   * banter and one full-blown argument. Works before the run OR mid-run —
   * the chip cycles through duo like any other trainer: joining mid-run,
   * the partner announces themselves and the set pieces reschedule; leaving
   * mid-run, the pieces are dropped.
   */
  setDuo(partner: Persona | null) {
    const next = partner && partner.id !== this.persona.id ? partner : null;
    if ((next?.id ?? null) === (this.duo?.id ?? null)) return;
    this.duo = next;
    if (!this.runStarted || this.disposed) return;
    if (next) {
      this.voice.clearPending();
      const p = this.pick("start", next.id);
      if (p) this.voice.say(p.text, getPhraseUrl(next.id, p.id), undefined, next);
      const now = Date.now();
      this.duoPieces = [
        { at: now + (2 + Math.random() * 2) * 60_000, kind: "duet" },
        { at: now + (7 + Math.random() * 4) * 60_000, kind: "argument" },
      ];
    } else {
      this.duoPieces = [];
    }
  }

  /**
   * Friends' shoutouts, fetched by the run screen. "now" plays at the next
   * quiet moment; the next-run slots land after the intro, mid-run, and on
   * the home stretch — by fraction when a target is set, by clock otherwise.
   */
  addShoutouts(items: DeliveredShoutout[]) {
    const now = Date.now();
    const hasTarget = this.targetKm > 0 || this.targetMin > 0;
    for (const s of items) {
      const slot =
        s.slot === "now"
          ? { at: 0 }
          : s.slot === "start"
            ? { at: now + 90_000 }
            : s.slot === "middle"
              ? hasTarget
                ? { frac: 0.5 }
                : { at: now + 14 * 60_000 }
              : hasTarget
                ? { frac: 0.88 }
                : { at: now + 26 * 60_000 };
      this.shoutoutQueue.push({ ...slot, s });
    }
  }

  private playShoutout(s: DeliveredShoutout) {
    vibrate([60, 80, 60]); // incoming-message buzz — worth a glance at the wrist
    const items: {
      text: string;
      audioUrl?: string;
      speaker?: Persona;
      volume?: number;
      onStart?: () => void;
    }[] = [];
    // The receipt fires when the FIRST piece starts — the intro for a voice
    // message, the line itself for a trainer-spoken one — which is the moment
    // the runner hears that a message has arrived.
    const onStart = s.id ? () => this.onShoutoutPlayed?.(s.id!, s.fromName) : undefined;
    if (s.kind === "voice") {
      if (s.introBase64) {
        items.push({
          text: `Message from ${s.fromName}!`,
          audioUrl: `data:audio/mpeg;base64,${s.introBase64}`,
          speaker: this.persona,
          onStart,
        });
      }
      items.push({
        text: `${s.fromName}'s message`,
        audioUrl: `data:${s.mime ?? "audio/mpeg"};base64,${s.audioBase64}`,
        volume: 1, // the sender's real voice plays at full level
        onStart: s.introBase64 ? undefined : onStart,
      });
    } else {
      items.push({
        text: s.text ?? `Message from ${s.fromName}`,
        audioUrl: `data:audio/mpeg;base64,${s.audioBase64}`,
        speaker: this.persona,
        onStart,
      });
    }
    this.voice.sayBatch(items);
  }

  /**
   * Duo interaction: half the time, the OTHER trainer immediately answers
   * whoever just spoke — a pre-rendered quip aimed at their co-trainer, so
   * the pair feel like they're in the same room, not taking turns at a mic.
   */
  private maybeDuoReact(chance = 0.5) {
    if (this.essentials) return; // the km line alone, no quip on top
    if (!this.duo || !this.lastLibSpeaker || Math.random() >= chance) return;
    const reactor =
      this.lastLibSpeaker.id === this.persona.id ? this.duo : this.persona;
    const phrase = this.pick("duo_react", reactor.id);
    if (!phrase) return;
    this.voice.say(phrase.text, getPhraseUrl(reactor.id, phrase.id), undefined, reactor);
  }

  /**
   * Whose turn to speak: strict alternation in duo mode, so neither trainer
   * hogs the mic. Every call flips the turn — call once per spoken line.
   */
  private speaker(): Persona {
    if (!this.duo) return this.persona;
    this.duoTurn = !this.duoTurn;
    return this.duoTurn ? this.duo : this.persona;
  }

  /** The account's best 1/5/10km efforts, mined from history (lib/efforts). */
  setPersonalRecords(prs: { targetKm: number; sec: number; startedAt: number }[] | null) {
    this.prs = prs;
  }

  /**
   * Called each tick with the run's rolling best efforts: the first moment
   * one dips under the stored PR, the coach celebrates — once per distance
   * per run, with a haptic, in a live-generated line. Beating it "by a
   * clear second" filters float jitter at the boundary.
   */
  checkPersonalRecords(efforts: { targetKm: number; sec: number }[], stats: RunStats) {
    if (!this.prs || this.disposed || this.essentials) return;
    for (const e of efforts) {
      if (this.prTold.has(e.targetKm)) continue;
      const pr = this.prs.find((p) => p.targetKm === e.targetKm);
      if (!pr || e.sec >= pr.sec - 1) continue;
      this.prTold.add(e.targetKm);
      vibrate([60, 80, 60, 80, 120]);
      const s = this.speaker();
      void this.fetchFresh(
        "pr",
        stats,
        {
          prDistanceKm: e.targetKm,
          prNewTime: formatEffort(e.sec),
          prOldTime: formatEffort(pr.sec),
          prDaysAgo: Math.max(0, Math.round((Date.now() - pr.startedAt) / 86_400_000)),
        },
        s.id
      ).then((line) => {
        if (line && !this.disposed) this.voice.say(line.text, line.url, undefined, s);
      });
    }
  }

  /** Signed-in runner's profile — folded into every improvised line's context. */
  setRunner(runner: RunnerInfo | null) {
    this.runner = runner && Object.keys(runner).length > 0 ? runner : null;
  }

  /** The plan's verdict on improvised lines — see lib/plan. */
  setGenerated(on: boolean) {
    this.generated = on;
  }

  /** What the runner has done before — so the trainer can actually remember. */
  /** Today's mood id (lib/moods) — colours generated lines only. */
  setMood(mood: string | null) {
    this.mood = mood;
  }

  setHistory(history: RunHistoryDigest | null) {
    this.history = history;
  }

  /** The runner's current Spotify track ("Song — Artist"), when connected. */
  setNowPlaying(track: string | null) {
    this.nowPlaying = track;
  }

  /** Library size + how much of it has pre-rendered ElevenLabs audio. */
  libraryStats() {
    return {
      total: allPhrasesFor(this.persona.id).length,
      rendered: renderedCount(this.persona.id),
    };
  }

  /** Everything the generator might want to weave into a line. */
  private buildContext(stats: RunStats, extra: Record<string, unknown> = {}) {
    const pace = stats.paceSecPerKm;
    const who = this.runner
      ? {
          runnerName: this.runner.name,
          runnerAge: this.runner.age,
          runnerHeightCm: this.runner.heightCm,
          runnerWeightKg: this.runner.weightKg,
          runnerGender: this.runner.gender,
        }
      : {};
    const past = this.history ? { runnerHistory: this.history } : {};
    const feel = this.mood ? { mood: this.mood } : {};
    const tune = this.nowPlaying ? { nowPlaying: this.nowPlaying } : {};
    // Travel mode: the GPS says a different city from the account's home
    // city — the live-generation prompt leans into running-as-a-visitor.
    const away =
      this.env?.city &&
      this.runner?.homeCity &&
      this.env.city.trim().toLowerCase() !== this.runner.homeCity.trim().toLowerCase()
        ? {
            travelCity: this.env.city,
            travelCountry: this.env.country ?? undefined,
            homeCity: this.runner.homeCity,
          }
        : {};
    // Treadmill runs have no GPS — omit distance, pace, speed and place so the
    // model never invents them.
    if (this.targetMin > 0) {
      return {
        ...who,
        ...past,
        ...feel,
        ...tune,
        elapsedMin: Math.round(stats.elapsedMs / 60000),
        // Weekday, date AND zone — so "yesterday"/"back to back" arithmetic in
        // the model has the runner's calendar to work from, not the server's.
        localTime: `${new Date().toLocaleString([], {
          weekday: "short",
          day: "numeric",
          month: "short",
          hour: "2-digit",
          minute: "2-digit",
        })} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`,
        timeOfDay: this.daypart(),
        treadmill: true,
        targetMinutes: this.targetMin,
        ...extra,
      };
    }
    return {
      ...who,
      ...past,
      ...feel,
      ...tune,
      distanceKm: Number(stats.distanceKm.toFixed(2)),
      elapsedMin: Math.round(stats.elapsedMs / 60000),
      // Same full stamp as the treadmill branch (this one had been time-only),
      // plus the daypart spelled out: "07:42" alone let a loan shark who lives
      // on night imagery say "tonight" to a morning runner.
      localTime: `${new Date().toLocaleString([], {
        weekday: "short",
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      })} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`,
      timeOfDay: this.daypart(),
      paceMinPerKm: formatPaceShort(pace),
      avgPaceMinPerKm: formatPaceShort(stats.avgPaceSecPerKm),
      targetKm: this.targetKm > 0 ? this.targetKm : undefined,
      targetPaceMinPerKm:
        this.targetPaceSec > 0 ? formatPaceShort(this.targetPaceSec) : undefined,
      speedKmh:
        stats.speedNowKmh !== null
          ? Number(stats.speedNowKmh.toFixed(1))
          : pace
            ? Number((3600 / pace).toFixed(1))
            : undefined,
      locality: this.env?.locality ?? undefined,
      ...away,
      weather: this.env?.tempC
        ? `${this.env.weatherDesc ?? "unknown"}, ${this.env.tempC}°C` +
          (this.env.feelsLikeC && this.env.feelsLikeC !== this.env.tempC
            ? ` (feels like ${this.env.feelsLikeC}°C)`
            : "")
        : undefined,
      ...extra,
    };
  }


  /** Does this phrase's time-of-day / weather condition hold right now? */
  private conditionOk(p: Phrase): boolean {
    // Earned lines stay locked until the history says they have been earned.
    if (p.minRuns && (this.history?.totalRuns ?? 0) < p.minRuns) return false;
    if (!p.condition) return true;
    const now = this.currentConditions();
    return Array.isArray(p.condition)
      ? p.condition.some((c) => now.includes(c))
      : now.includes(p.condition);
  }

  private pick(category: PhraseCategory, personaId: PersonaId = this.persona.id): Phrase | null {
    const pool = allPhrasesFor(personaId, category).filter((p) => this.conditionOk(p));
    if (pool.length === 0) return null;
    const fresh = pool.filter((p) => !this.used.has(p.id));
    const source = fresh.length > 0 ? fresh : pool;
    if (fresh.length === 0) pool.forEach((p) => this.used.delete(p.id)); // recycle
    const phrase = source[Math.floor(Math.random() * source.length)];
    this.used.add(phrase.id);
    this.saveUsed();
    return phrase;
  }

  private sayFromLibrary(category: PhraseCategory, opts?: { topic?: string }) {
    const s = this.speaker();
    const phrase = this.pick(category, s.id);
    if (!phrase) return;
    this.lastLibSpeaker = s;
    this.voice.say(phrase.text, getPhraseUrl(s.id, phrase.id), undefined, s, opts);
  }

  /**
   * The last kilometre's split: a lead-in from the library, then the figure
   * in the same trainer's voice — the minutes clip running straight into
   * the seconds clip ("Five minutes," + "twelve seconds per kilometre.") —
   * when both have been rendered (3:00–15:59; Admin renders the set per
   * trainer). Outside that band, or before the clips exist, the number
   * falls through to the device voice as it always did. One speaker for
   * every part, so a duo never hands the sentence to the other trainer.
   */
  private sayPaceSplit(totalSec: number) {
    const s = this.speaker();
    const lead = this.pick("pace_lead", s.id);
    const figure = paceFigureFor(totalSec);
    const minuteUrl = figure ? getPhraseUrl(s.id, figure.minute.id) : undefined;
    const secondUrl = figure ? getPhraseUrl(s.id, figure.second.id) : undefined;
    const inVoice = !!(figure && minuteUrl && secondUrl);
    if (lead) {
      this.lastLibSpeaker = s;
      // One sentence in one voice: no breath between the lead-in and the number.
      this.voice.say(lead.text, getPhraseUrl(s.id, lead.id), undefined, s, { joins: inVoice });
    }
    if (figure && minuteUrl && secondUrl) {
      this.voice.say(figure.minute.text, minuteUrl, undefined, s, { joins: true });
      this.voice.say(figure.second.text, secondUrl, undefined, s);
    } else {
      this.voice.say(spokenDuration(totalSec), undefined, undefined, s);
    }
  }

  onRunStart() {
    const now = Date.now();
    this.runStarted = true;
    this.nextEncourageAt = now + this.gap(ENCOURAGE_GAP_MS);
    this.nextAnecdoteAt = now + this.gap(ANECDOTE_GAP_MS);
    if (this.duo) {
      // Duo runs get their own set pieces: two duets bracketing one full
      // argument. With a target set, they land at fractions of the run —
      // ~20%, ~50%, ~80% — so a 3K and a half marathon both get the full
      // show, paced to the run. Free runs (no way to know the length) fall
      // back to clock times, where late pieces just don't fire. The classic
      // third-trainer cameo still happens sometimes, late, as extra chaos.
      this.duoPieces =
        this.targetKm > 0 || this.targetMin > 0
          ? [
              { frac: 0.17 + Math.random() * 0.08, kind: "duet" },
              { frac: 0.45 + Math.random() * 0.1, kind: "argument" },
              { frac: 0.76 + Math.random() * 0.08, kind: "duet" },
            ]
          : [
              { at: now + (3.5 + Math.random() * 2) * 60_000, kind: "duet" },
              { at: now + (9 + Math.random() * 4) * 60_000, kind: "argument" },
              { at: now + (18 + Math.random() * 5) * 60_000, kind: "duet" },
            ];
      this.cameoAt =
        Math.random() < 0.35 ? now + (26 + Math.random() * 6) * 60_000 : 0;
    } else {
      // Once per run, somewhere in minutes 5–12, a second trainer barges in.
      // Not scaled by chattiness — it's the run's one set-piece.
      this.cameoAt = now + (5 + Math.random() * 7) * 60_000;
    }

    // Silent: one short "we're off" line from the library and no more — no
    // monologue, no generated intro, no partner chiming in behind it.
    if (this.silent) {
      this.sayFromLibrary("start");
      return;
    }

    // ~10s intro at the start line. Prefer a freshly generated one (never the
    // same twice), but don't leave the runner in silence: if the API hasn't
    // answered within 2.5s, fall back to the library rotation and let the
    // stale response die quietly.
    const zeroStats: RunStats = {
      elapsedMs: 0,
      distanceKm: 0,
      paceSecPerKm: null,
      avgPaceSecPerKm: null,
      speedNowKmh: null,
      lastKmSpeedKmh: null,
      avgSpeedKmh: null,
      splits: [],
      route: [],
    };
    const fresh = this.fetchFresh("intro", zeroStats);
    const timeout = new Promise<null>((r) => setTimeout(() => r(null), 2500));
    void Promise.race([fresh, timeout]).then((winner) => {
      if (this.disposed) return;
      if (winner) this.voice.say(winner.text, winner.url);
      else this.sayIntroFromLibrary();
      // Duo mode announces itself from the first minute: the partner throws
      // in one of their own start lines right behind the intro.
      if (this.duo) {
        const p = this.pick("start", this.duo.id);
        if (p) this.voice.say(p.text, getPhraseUrl(this.duo.id, p.id), undefined, this.duo);
      }
    });
  }

  /**
   * A checkpoint on one of the preset targets. Both the target and the
   * fraction are known up front, so the remaining distance or time is exact
   * and lives in the recording — nothing here falls through to the device
   * voice. Returns false for a target we have no line for, so the caller can
   * fall back to reading the figures out.
   */
  private sayTargetCheckpoint(
    category: "progress_km" | "progress_time",
    target: number,
    fraction: number
  ): boolean {
    // Marks are stored as whole percents: 1/3 and 2/3 would never survive a
    // float comparison.
    const mark = Math.round(fraction * 100);
    const s = this.speaker();
    const phrase = allPhrasesFor(s.id, category).find(
      (p) => p.target === target && p.mark === mark
    );
    if (!phrase) return false;
    this.lastLibSpeaker = s;
    this.voice.say(phrase.text, getPhraseUrl(s.id, phrase.id), undefined, s);
    this.maybeDuoReact();
    return true;
  }

  /**
   * Announce the kilometre just completed. Each number has its own pre-rendered
   * line, so "seven kilometres" is spoken by the persona rather than by the
   * device. Past the rendered range it degrades to a generic milestone line
   * plus the bare number.
   */
  private sayKmMarker(km: number) {
    const s = this.speaker();
    const marker = allPhrasesFor(s.id, "km_marker").find((p) => p.km === km);
    if (marker) {
      this.lastLibSpeaker = s;
      this.voice.say(marker.text, getPhraseUrl(s.id, marker.id), undefined, s);
      this.maybeDuoReact();
      return;
    }
    this.sayFromLibrary("milestone");
    this.voice.say(`${km} kilometres.`);
  }

  /**
   * How long the kilometre that just finished took. The recorded split is the
   * truth — it already excludes paused time — but the coach ticks on its own
   * timer and the split lands on a GPS update, so on the odd tick it isn't in
   * yet and the tracker's rolling last-kilometre average stands in.
   */
  private lastKmPaceSec(stats: RunStats, km: number): number | null {
    const split = stats.splits[km - 1];
    let sec: number | null = null;
    if (typeof split === "number" && split > 0) sec = split / 1000;
    else if (stats.lastKmSpeedKmh && stats.lastKmSpeedKmh > 0)
      sec = 3600 / stats.lastKmSpeedKmh;
    // Anything slower than 30 min/km means the data is wrong, not the runner.
    return sec !== null && sec > 60 && sec < 30 * 60 ? sec : null;
  }

  /** Everything true about right now that a pre-rendered line could key off. */
  /**
   * The device clock's part of the day — the same bands the library conditions
   * use. Bands follow what the lines actually say, on a Singapore clock: the
   * "evening" openers talk about the sun going down and golden hour, which is
   * 5–8pm here, not 3pm; "night" lines talk about the dark, so they start
   * once it is.
   */
  private daypart(): "dawn" | "morning" | "midday" | "evening" | "night" {
    const h = new Date().getHours();
    return h < 7 ? "dawn" : h < 12 ? "morning" : h < 17 ? "midday" : h < 20 ? "evening" : "night";
  }

  private currentConditions(): PhraseCondition[] {
    const out: PhraseCondition[] = [];
    const desc = this.env?.weatherDesc?.toLowerCase() ?? "";
    if (/rain|drizzle|shower|thunder/.test(desc)) out.push("rain");
    const feels = this.env?.feelsLikeC ?? this.env?.tempC ?? null;
    if (feels !== null && feels >= 31) out.push("hot");
    if (feels !== null && feels <= 20) out.push("cool");
    out.push(this.daypart());
    return out;
  }

  /**
   * One pre-rendered line, chosen live: an early start, the afternoon heat,
   * the rain you decided to run in anyway. Weather and time-of-day lines are
   * pooled together and picked from at random, so a hot rainy morning doesn't
   * always open the same way.
   */
  private sayConditionalOpener() {
    const conditions = this.currentConditions();
    const s = this.speaker();
    const pool = allPhrasesFor(s.id, "conditional").filter((p) =>
      Array.isArray(p.condition)
        ? p.condition.some((c) => conditions.includes(c))
        : p.condition !== undefined && conditions.includes(p.condition)
    );
    if (pool.length === 0) return;
    const phrase = pool[Math.floor(Math.random() * pool.length)];
    this.voice.say(phrase.text, getPhraseUrl(s.id, phrase.id), undefined, s);
  }

  /**
   * Delayed start marks. The library bank is written in order — [10 seconds,
   * 5 seconds] — so the caller passes the index, and it comes out in the
   * persona's own voice like everything else.
   */
  sayCountdown(index: number) {
    // Silent keeps exactly one call: five seconds before the run starts.
    // The ten-second line goes, and so does the count back in from a pause.
    if (this.silent && (index !== 1 || this.runStarted)) return;
    const pool = allPhrasesFor(this.persona.id, "countdown");
    const phrase = pool[index];
    if (!phrase) return;
    this.voice.say(phrase.text, getPhraseUrl(this.persona.id, phrase.id));
  }

  /** Round-robin through the intro monologues, persisted across runs. */
  private sayIntroFromLibrary() {
    const pool = allPhrasesFor(this.persona.id, "intro").filter((p) => this.conditionOk(p));
    if (pool.length === 0) {
      this.sayFromLibrary("start");
      return;
    }
    const key = `runbuddy-intro-${this.persona.id}`;
    let idx = 0;
    try {
      idx = (parseInt(localStorage.getItem(key) ?? "0", 10) || 0) % pool.length;
      localStorage.setItem(key, String((idx + 1) % pool.length));
    } catch {
      idx = Math.floor(Math.random() * pool.length);
    }
    const phrase = pool[idx];
    this.voice.say(phrase.text, getPhraseUrl(this.persona.id, phrase.id));
  }

  onPause() {
    this.manualHold = true;
    this.beginPause();
    if (!this.silent) this.sayFromLibrary("paused", { topic: PAUSE_TOPIC });
  }

  onResume() {
    this.manualHold = false;
    this.endPause();
    if (!this.silent) this.sayFromLibrary("resumed", { topic: PAUSE_TOPIC });
  }

  /**
   * The app paused itself because the runner stopped moving. Announce it —
   * the phone is in an arm sleeve and the frozen clock is invisible from there.
   * Never over a manual pause: the runner already knows they've stopped.
   */
  onAutoPause() {
    if (this.manualHold) return;
    this.beginPause();
    if (!this.silent) this.sayFromLibrary("auto_paused", { topic: PAUSE_TOPIC });
  }

  onAutoResume() {
    if (this.manualHold) return;
    this.endPause();
    if (!this.silent) this.sayFromLibrary("auto_resumed", { topic: PAUSE_TOPIC });
  }

  private beginPause() {
    const now = Date.now();
    this.pausedSince = now;
    this.loiterLevel = 0;
    this.nextLoiterAt = now + LOITER_FIRST_MS / this.chattiness;
  }

  private endPause() {
    const now = Date.now();
    this.pausedSince = 0;
    this.nextEncourageAt = now + this.gap(ENCOURAGE_GAP_MS) / 2;
  }

  /**
   * Called every second while the run is paused, however it got paused. Stand
   * around long enough and the trainer starts having opinions about it — each
   * one a step further along their persona's escalation.
   */
  tickPaused(stats: RunStats) {
    if (this.disposed || this.voice.busy || this.pausedSince === 0) return;
    if (this.essentials) return; // paused was announced; no nagging after it
    // A pause the runner chose is theirs: the screen promises "your buddies
    // are quiet", and nagging someone who pressed Pause is not coaching.
    // Auto-pauses still escalate — the runner stopped without saying so.
    if (this.manualHold) return;
    const now = Date.now();
    if (now < this.nextLoiterAt) return;

    const stoppedSec = Math.round((now - this.pausedSince) / 1000);
    this.nextLoiterAt = now + this.gap(LOITER_REPEAT_MS);
    const level = this.loiterLevel++;

    // The library lines are written mildest-first, so walking the index is the
    // escalation. Once past the end of the bank, ask for something fresh.
    // In duo mode the two take turns nagging, each at the shared level.
    const s = this.speaker();
    const pool = allPhrasesFor(s.id, "loitering");
    if (level < pool.length) {
      const phrase = pool[level];
      this.voice.say(phrase.text, getPhraseUrl(s.id, phrase.id), undefined, s, {
        topic: PAUSE_TOPIC,
      });
      return;
    }
    // A fresh nag that lands after the runner has moved off again is stale
    // twice over — it would also supersede the resume line. Drop it then.
    void this.sayFresh("loitering", stats, { pausedSeconds: stoppedSec }, {
      topic: PAUSE_TOPIC,
      unless: () => this.pausedSince === 0,
    });
  }

  onFinish() {
    // The run is over: whatever mid-run chatter is still waiting its turn
    // (an anecdote, a pace nudge, a km line) is stale the moment the button
    // is pressed — drop it, let the line already speaking finish, and make
    // the sign-off the only thing left in the queue. Disposing right after
    // slams the door on every in-flight async (a cameo script landing late,
    // a milestone colour line resolving) so nothing new can slip in behind
    // it; the summary screen's closing comment plays through its own player.
    this.voice.clearPending();
    // Library only. The numeric recap that used to follow had no pre-rendered
    // audio by definition, so it always came out in the robotic fallback voice
    // — as the last thing you heard. The summary screen says the same numbers
    // straight after, in-persona and properly voiced, and the card shows them.
    this.sayFromLibrary("finish");
    this.dispose();
  }

  tick(stats: RunStats) {
    // `busy` covers anything still queued, not just what's audible right now —
    // so scheduled interjections wait their turn instead of stacking up.
    if (this.disposed || this.voice.busy) return;
    const now = Date.now();
    const runFrac =
      this.targetKm > 0
        ? stats.distanceKm / this.targetKm
        : this.targetMin > 0
          ? stats.elapsedMs / (this.targetMin * 60_000)
          : null;

    // Essentials only: a friend's shout-out, the target being hit, and the
    // kilometre lines. Everything below this block stays silent, and checking
    // the dial every tick means turning it up mid-run re-opens the floodgates
    // at once while turning it down closes them just as fast.
    if (this.essentials) {
      if (this.playDueShoutout(now, runFrac)) return;
      this.tickEssentials(stats);
      return;
    }

    // 0a. The condition-keyed opener, once, as soon as the intro has finished
    // speaking. Waits briefly for the weather to land, then goes with the time
    // of day alone rather than missing the start of the run entirely.
    if (
      !this.openerDone &&
      stats.elapsedMs > 12_000 &&
      (this.env !== null || stats.elapsedMs > 40_000)
    ) {
      this.openerDone = true;
      this.sayConditionalOpener();
      return;
    }

    // 0a½. The cameo kicks off its API round-trip in the background — nothing
    // is spoken until the finished script arrives, so no return here. Fired
    // from tick so it can't land mid-pause.
    if (this.cameoAt > 0 && !this.cameoStarted && now >= this.cameoAt) {
      this.cameoStarted = true;
      void this.playCameo(stats);
    }

    // 0a¾. Duo set pieces — duets and the argument — fire the same way:
    // background round-trip, spoken only when the finished script lands.
    if (this.duoPieces.length > 0) {
      const due = this.duoPieces.findIndex(
        (p) =>
          (p.at !== undefined && now >= p.at) ||
          (p.frac !== undefined && runFrac !== null && runFrac >= p.frac)
      );
      if (due >= 0) {
        const [piece] = this.duoPieces.splice(due, 1);
        void this.playDuoPiece(piece.kind, stats);
      }
    }

    // 0a⅞. A friend's shoutout whose slot has arrived beats everything except
    // what's already speaking — it's the most human thing the run can say.
    if (this.playDueShoutout(now, runFrac)) return;

    // 0b. Target progress takes priority over everything else.
    if (this.targetMin > 0) {
      // Treadmill: no GPS, so distance and pace cues below don't apply —
      // only clock checkpoints, encouragement and anecdotes.
      if (this.announceTimeProgress(stats)) return;
      this.tickAmbient(stats, now);
      return;
    }
    if (this.targetKm > 0 && this.announceTargetProgress(stats)) return;

    // 0c. Record moments, each once per run, preset distance targets only —
    // the record holder matched to the runner's account gender, male when
    // unset. Two kinds: the US high-school record holder's LITERAL race time
    // at this distance (5 and 10 km only), and the elapsed time where the
    // marathon WR holder's record pace would finish this target. On a male
    // 10K the schoolboy pips the world-record holder by two seconds — both
    // lines fire, back to back, which is exactly the joke.
    if (this.targetKm > 0) {
      const g = this.runner?.gender === "female" ? "female" : "male";
      const moments: ["hs" | "wr", number | null][] = [
        ["hs", hsFinishMs(g, this.targetKm)],
        ["wr", wrFinishMs(g, this.targetKm)],
      ];
      for (const [kind, atMs] of moments) {
        if (atMs === null || this.recordTold.has(kind) || stats.elapsedMs < atMs) continue;
        this.recordTold.add(kind); // never re-check, even when no line exists
        const s = this.speaker();
        const phrase = allPhrasesFor(
          s.id,
          kind === "hs" ? "hs_finish" : "wr_finish"
        ).find((p) => p.target === this.targetKm && p.wr === g);
        if (phrase) {
          // A record moment is the run's fireworks — announce it to the wrist
          // too (real haptics in the shell, silent elsewhere).
          vibrate([60, 80, 60, 80, 120]);
          this.voice.say(phrase.text, getPhraseUrl(s.id, phrase.id), undefined, s);
          return;
        }
      }
    }

    // 1. Kilometre milestones (highest priority). The callout itself is
    // library-only so it lands instantly; improvised colour commentary
    // ("4K down in Bishan, in this rain somemore…") is layered on top when
    // the API answers, and stays silent when it doesn't.
    const km = Math.floor(stats.distanceKm);
    if (km > this.lastKmAnnounced) {
      this.lastKmAnnounced = km;
      this.sayKmMarker(km);
      // The split for the kilometre just finished — not the whole-run average,
      // so it tells you how the last kilometre actually went. Only the figure
      // itself falls through to the device voice; the sentence around it is
      // pre-rendered.
      const lastKmSec = this.lastKmPaceSec(stats, km);
      if (lastKmSec !== null) this.sayPaceSplit(lastKmSec);
      const colorSpeaker = this.duo ? this.speaker() : this.persona;
      void this.fetchFresh(
        "milestone",
        stats,
        {
          kmMarker: km,
          lastKmPaceMinPerKm: lastKmSec !== null ? formatPaceShort(lastKmSec) : undefined,
        },
        colorSpeaker.id
      ).then((color) => {
        if (color && !this.disposed) this.voice.say(color.text, color.url, undefined, colorSpeaker);
      });
      this.nextEncourageAt = now + this.gap(ENCOURAGE_GAP_MS);
      return;
    }

    // 2. Pace reactions. With a target pace set, the yardstick is the target
    // and the coach checks in every cooldown — good pace or pick it up,
    // whichever is true right now. Without one, only a real deviation from
    // the runner's own average earns a comment.
    if (this.targetPaceSec > 0) {
      if (
        now - this.lastPaceEventAt > PACE_COOLDOWN_MS &&
        stats.paceSecPerKm !== null &&
        stats.elapsedMs > PACE_TARGET_MIN_ELAPSED_MS
      ) {
        const ratio = stats.paceSecPerKm / this.targetPaceSec;
        // Inside the dead band (0–4% over): say nothing, check again shortly —
        // half the cooldown, so a marginal stretch resolves quickly.
        if (ratio > PACE_TARGET_SLOW) {
          this.lastPaceEventAt = now;
          this.sayPaceEvent("pace_up", stats);
          return;
        }
        if (ratio <= PACE_TARGET_GOOD) {
          this.lastPaceEventAt = now;
          this.sayPaceEvent("pace_down", stats);
          return;
        }
        this.lastPaceEventAt = now - PACE_COOLDOWN_MS / 2;
      }
    } else if (
      now - this.lastPaceEventAt > PACE_COOLDOWN_MS &&
      stats.paceSecPerKm !== null &&
      stats.avgPaceSecPerKm !== null &&
      stats.elapsedMs > 180_000
    ) {
      const ratio = stats.paceSecPerKm / stats.avgPaceSecPerKm;
      if (ratio > 1.18) {
        this.lastPaceEventAt = now;
        this.sayPaceEvent("pace_up", stats);
        return;
      }
      if (ratio < 0.85) {
        this.lastPaceEventAt = now;
        this.sayPaceEvent("pace_down", stats);
        return;
      }
    }

    this.tickAmbient(stats, now);
  }

  /** Plays the first shout-out whose slot has arrived. True when one did. */
  private playDueShoutout(now: number, runFrac: number | null): boolean {
    if (this.shoutoutQueue.length === 0) return false;
    const due = this.shoutoutQueue.findIndex(
      (q) =>
        (q.at !== undefined && now >= q.at) ||
        (q.frac !== undefined && runFrac !== null && runFrac >= q.frac)
    );
    if (due < 0) return false;
    const [item] = this.shoutoutQueue.splice(due, 1);
    this.playShoutout(item.s);
    return true;
  }

  /**
   * The essentials-only tick: the target being hit (once), and each completed
   * kilometre with its split. No checkpoints on the way, no colour line, no
   * pace reactions, no ambient talk. Bookkeeping is kept in step with the
   * full tick (progress marks, last km) so turning the dial back up mid-run
   * doesn't replay a checkpoint already passed.
   */
  private tickEssentials(stats: RunStats) {
    // Silent still keeps the books — which marks and kilometres have gone by
    // — so turning the dial up mid-run starts from here instead of reading
    // out every kilometre already run.
    const quiet = this.silent;
    if (this.targetMin > 0) {
      const frac = stats.elapsedMs / (this.targetMin * 60_000);
      const passed = PROGRESS_MARKS.filter((m) => frac >= m);
      const hit = passed.includes(1) && !this.progressDone.has(1);
      passed.forEach((m) => this.progressDone.add(m));
      if (hit && !quiet) this.sayFromLibrary("target_hit");
      return; // treadmill: no kilometres to mark
    }
    if (this.targetKm > 0) {
      const frac = stats.distanceKm / this.targetKm;
      const passed = PROGRESS_MARKS.filter((m) => frac >= m);
      const hit = passed.includes(1) && !this.progressDone.has(1);
      passed.forEach((m) => this.progressDone.add(m));
      if (hit) {
        // The target landing on a whole kilometre would otherwise be announced twice.
        this.lastKmAnnounced = Math.max(this.lastKmAnnounced, Math.floor(stats.distanceKm));
        if (!quiet) this.sayFromLibrary("target_hit");
        return;
      }
    }
    const km = Math.floor(stats.distanceKm);
    if (km > this.lastKmAnnounced) {
      this.lastKmAnnounced = km;
      if (quiet) return;
      this.sayKmMarker(km);
      const lastKmSec = this.lastKmPaceSec(stats, km);
      if (lastKmSec !== null) this.sayPaceSplit(lastKmSec);
    }
  }

  /** A pace deviation: solo call-out, fresh line, or — in duo — the pair
   *  sparring about it ("Eh Lian, you see the pace or not?"). */
  private sayPaceEvent(kind: "pace_up" | "pace_down", stats: RunStats) {
    if (this.duo && Math.random() < DUO_PACE_BANTER_CHANCE) {
      void this.playDuoPiece("banter", stats, {
        paceNote:
          kind === "pace_up"
            ? "the runner just SLOWED DOWN — spar over whose job it is to fix that"
            : "the runner just SPED UP — react to it together",
      });
      return;
    }
    if (Math.random() < FRESH_PACE_CHANCE) void this.sayFresh(kind, stats);
    else this.sayFromLibrary(kind);
  }

  /** Anecdotes and periodic encouragement — the cues that need no GPS. */
  private tickAmbient(stats: RunStats, now: number) {
    if (now >= this.nextAnecdoteAt) {
      this.nextAnecdoteAt = now + this.gap(ANECDOTE_GAP_MS);
      // Duo mode: half the ambient slots become the pair talking to each
      // other about the run — the interaction IS the product.
      if (this.duo && Math.random() < DUO_BANTER_CHANCE) {
        void this.playDuoPiece("banter", stats);
      } else if (Math.random() < FRESH_ANECDOTE_CHANCE) {
        void this.sayFresh("anecdote", stats);
      } else {
        this.sayFromLibrary("anecdote");
      }
      return;
    }

    if (now >= this.nextEncourageAt) {
      this.nextEncourageAt = now + this.gap(ENCOURAGE_GAP_MS);
      if (this.duo && Math.random() < DUO_BANTER_CHANCE) {
        void this.playDuoPiece("banter", stats);
      } else if (Math.random() < FRESH_ENCOURAGE_CHANCE) {
        void this.sayFresh("encourage", stats);
      } else {
        this.sayFromLibrary("encourage");
      }
    }
  }

  /**
   * The run's set-piece: a second trainer barges in and the two argue about
   * the runner's live numbers — a fresh four-line script every run, each line
   * voiced by its own speaker. Waits for a quiet moment before queueing so
   * all four lines fit the voice queue intact, and vanishes silently on any
   * failure — a cameo that half-happens is worse than none.
   */
  private async playCameo(stats: RunStats) {
    // In duo mode the barger-in must be a genuine third voice.
    const others = (Object.keys(PERSONAS) as PersonaId[]).filter(
      (id) => id !== this.persona.id && id !== this.duo?.id
    );
    const cameoId = others[Math.floor(Math.random() * others.length)];
    try {
      const res = await fetch("/api/cameo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          persona: this.persona.id,
          cameo: cameoId,
          context: this.buildContext(stats),
        }),
      });
      if (!res.ok) return;
      const data: { lines: { persona: PersonaId; text: string; audioBase64: string }[] } =
        await res.json();
      if (this.disposed || !data.lines?.length) return;
      // Let whatever is playing finish: the queue holds exactly four entries,
      // so queueing into a busy moment would clip the skit's opening.
      const waitStart = Date.now();
      while (this.voice.busy && Date.now() - waitStart < 45_000) {
        await new Promise((r) => setTimeout(r, 300));
        if (this.disposed) return;
      }
      if (this.disposed) return;
      for (const line of data.lines.slice(0, 4)) {
        const name = PERSONAS[line.persona]?.shortName ?? "";
        // Each line at its OWN speaker's admin level — without this, the
        // guest's lines play at the host persona's setting.
        this.voice.say(
          `${name}: ${line.text}`,
          `data:audio/mpeg;base64,${line.audioBase64}`,
          getVoiceVolume(line.persona),
          PERSONAS[line.persona]
        );
      }
    } catch {
      /* no keys, offline, model hiccup — the run just proceeds cameo-less */
    }
  }

  /**
   * Duo mode's live set pieces. A duet is three lines of the pair talking
   * about the runner; the argument is the run's centrepiece — 10 to 12 lines
   * that start on the runner's numbers, derail into the pair's own feud, and
   * snap back together behind the runner. Same wait-for-quiet discipline as
   * the cameo, and the same rule: it plays whole or not at all.
   */
  private async playDuoPiece(
    kind: "duet" | "argument" | "banter",
    stats: RunStats,
    extra: Record<string, unknown> = {}
  ) {
    if (!this.duo || !this.generated) return;
    try {
      const res = await fetch("/api/cameo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          persona: this.persona.id,
          cameo: this.duo.id,
          mode: kind,
          context: this.buildContext(stats, extra),
        }),
      });
      if (!res.ok) return;
      const data: { lines: { persona: PersonaId; text: string; audioBase64: string }[] } =
        await res.json();
      if (this.disposed || !data.lines?.length) return;
      const waitStart = Date.now();
      while (this.voice.busy && Date.now() - waitStart < 45_000) {
        await new Promise((r) => setTimeout(r, 300));
        if (this.disposed) return;
      }
      if (this.disposed) return;
      // Batched past the queue cap: the argument is 10–12 lines by design.
      this.voice.sayBatch(
        data.lines.slice(0, 12).map((line) => ({
          text: `${PERSONAS[line.persona]?.shortName ?? ""}: ${line.text}`,
          audioUrl: `data:audio/mpeg;base64,${line.audioBase64}`,
          speaker: PERSONAS[line.persona],
        }))
      );
    } catch {
      /* no keys, offline, model hiccup — the run proceeds without the piece */
    }
  }

  /** Fetch a freshly generated phrase (Claude + ElevenLabs). Null on any failure. */
  private async fetchFresh(
    category: PhraseCategory,
    stats: RunStats,
    extra: Record<string, unknown> = {},
    asPersona: PersonaId = this.persona.id
  ): Promise<{ text: string; url?: string } | null> {
    if (!this.generated) return null;
    try {
      const res = await fetch("/api/phrase", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          persona: asPersona,
          category,
          context: {
            ...this.buildContext(stats, extra),
            // What this trainer already improvised for this runner, so the
            // writer does not open the same way twice.
            recentLines: recentLines(asPersona),
          },
        }),
      });
      if (!res.ok) return null;
      const data: { text: string; audioBase64?: string } = await res.json();
      if (data.text) rememberLine(asPersona, data.text);
      return {
        text: data.text,
        url: data.audioBase64 ? `data:audio/mpeg;base64,${data.audioBase64}` : undefined,
      };
    } catch {
      return null;
    }
  }

  /** Speak a freshly generated phrase, falling back to the library. */
  private async sayFresh(
    category: PhraseCategory,
    stats: RunStats,
    extra: Record<string, unknown> = {},
    opts: { topic?: string; unless?: () => boolean } = {}
  ) {
    const s = this.duo ? this.speaker() : this.persona;
    const fresh = await this.fetchFresh(category, stats, extra, s.id);
    if (this.disposed || opts.unless?.()) return;
    if (fresh) this.voice.say(fresh.text, fresh.url, undefined, s, { topic: opts.topic });
    else this.sayFromLibrary(category, { topic: opts.topic }); // library always has our back
  }

  dispose() {
    this.disposed = true;
  }
}
