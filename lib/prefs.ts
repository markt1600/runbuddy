// Coach chatter frequency: a multiplier on how often the trainer interjects.
// 1.0 = the default cadence; the random jitter between phrases is unchanged,
// only the tendency shifts. Persisted like the speed-unit preference.

const KEY = "runbuddy-chattiness";

export const CHATTINESS_DEFAULT = 1.0;
export const CHATTINESS_MIN = 0.25;
/** The dial's bottom stop: the trainer speaks at the start and the finish only. */
export const CHATTINESS_SILENT = 0.25;
/** One stop up: the start, the finish, pauses, the target and each kilometre. */
export const CHATTINESS_ESSENTIALS = 0.5;
export const CHATTINESS_MAX = 2.0;

export function loadChattiness(): number {
  try {
    const v = Number(localStorage.getItem(KEY));
    if (isFinite(v) && v >= CHATTINESS_MIN && v <= CHATTINESS_MAX) return v;
  } catch {
    /* private mode */
  }
  return CHATTINESS_DEFAULT;
}

export function saveChattiness(v: number) {
  try {
    localStorage.setItem(KEY, String(v));
  } catch {
    /* private mode */
  }
}

// Optional target distance for the run. 0 = no target (default).
// 21.1 is the half marathon (21.0975 rounded the way runners say it).
export const TARGET_OPTIONS = [0, 3, 5, 10, 12, 14, 15, 21.1] as const;

const TARGET_KEY = "runbuddy-target-km";

export function loadTargetKm(): number {
  try {
    const v = Number(localStorage.getItem(TARGET_KEY));
    if (TARGET_OPTIONS.includes(v as (typeof TARGET_OPTIONS)[number])) return v;
  } catch {
    /* private mode */
  }
  return 0;
}

export function saveTargetKm(v: number) {
  try {
    localStorage.setItem(TARGET_KEY, String(v));
  } catch {
    /* private mode */
  }
}

// Optional target duration (minutes). Choosing one puts the app in treadmill
// mode: GPS, speed and route tracking are off and the coach paces by the clock.
export const TARGET_TIME_OPTIONS = [0, 15, 20, 30, 45, 60] as const;

const TARGET_MIN_KEY = "runbuddy-target-min";

export function loadTargetMin(): number {
  try {
    const v = Number(localStorage.getItem(TARGET_MIN_KEY));
    if (TARGET_TIME_OPTIONS.includes(v as (typeof TARGET_TIME_OPTIONS)[number])) return v;
  } catch {
    /* private mode */
  }
  return 0;
}

export function saveTargetMin(v: number) {
  try {
    localStorage.setItem(TARGET_MIN_KEY, String(v));
  } catch {
    /* private mode */
  }
}

// Optional target pace (seconds per km), outdoor only. 0 = no target. Unlike
// the distance/time targets there are no completion checkpoints — the coach
// just keeps judging you against the number: praise on pace, a push off it.
// 5:00–8:30 in 10s steps: pace goals are fine-grained in a way distance
// goals aren't — 6:00 vs 6:10 is a real difference over 10 km.
export const TARGET_PACE_OPTIONS = [
  0,
  ...Array.from({ length: 22 }, (_, i) => 300 + i * 10),
];

const TARGET_PACE_KEY = "runbuddy-target-pace";

export function loadTargetPace(): number {
  try {
    const v = Number(localStorage.getItem(TARGET_PACE_KEY));
    if (TARGET_PACE_OPTIONS.includes(v)) return v;
  } catch {
    /* private mode */
  }
  return 0;
}

export function saveTargetPace(v: number) {
  try {
    localStorage.setItem(TARGET_PACE_KEY, String(v));
  } catch {
    /* private mode */
  }
}

/** "330 → 5:30" — the pace options rendered the way runners read them. */
export function formatTargetPace(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

// One distinct name per slider stop (0.25 → 2.0 in 0.25 steps = 8 positions),
// with "Silent" at the very bottom and "Non-stop" reserved for the very top.
export function chattinessLabel(v: number): string {
  if (v <= CHATTINESS_SILENT) return "Silent";
  if (v <= CHATTINESS_ESSENTIALS) return "Essentials only";
  if (v <= 0.75) return "Quiet";
  if (v <= 1.0) return "Normal";
  if (v <= 1.25) return "Talkative";
  if (v <= 1.5) return "Chatty";
  if (v <= 1.75) return "Motormouth";
  return "Non-stop";
}

// Run-card background photo, stored as a downscaled JPEG data URL. Device
// local by design: the photo never leaves the phone, and localStorage's ~5MB
// budget comfortably holds one card-sized image.
const CARD_BG_KEY = "runbuddy-card-bg";

export function loadCardBg(): string | null {
  try {
    const v = localStorage.getItem(CARD_BG_KEY);
    return v && v.startsWith("data:image/") ? v : null;
  } catch {
    return null;
  }
}

/** Returns false when storage refuses (quota) — the caller says so. */
export function saveCardBg(dataUrl: string | null): boolean {
  try {
    if (dataUrl === null) localStorage.removeItem(CARD_BG_KEY);
    else localStorage.setItem(CARD_BG_KEY, dataUrl);
    return true;
  } catch {
    return false;
  }
}

// Auto-pause: freeze the clock when the runner stops moving, and pick it back
// up when they start again. On by default — it's what every running app does —
// but it needs GPS, so it has no effect in treadmill mode.
const AUTOPAUSE_KEY = "runbuddy-autopause";

export function loadAutoPause(): boolean {
  try {
    return localStorage.getItem(AUTOPAUSE_KEY) !== "0";
  } catch {
    return true; // private mode
  }
}

export function saveAutoPause(on: boolean) {
  try {
    localStorage.setItem(AUTOPAUSE_KEY, on ? "1" : "0");
  } catch {
    /* private mode */
  }
}

// Delayed start: press Start, get the phone into the arm sleeve, and let the
// trainer count you in. Off by default.
export const START_DELAY_SEC = 20;

const START_DELAY_KEY = "runbuddy-start-delay";

export function loadStartDelay(): boolean {
  try {
    return localStorage.getItem(START_DELAY_KEY) === "1";
  } catch {
    return false; // private mode
  }
}

export function saveStartDelay(on: boolean) {
  try {
    localStorage.setItem(START_DELAY_KEY, on ? "1" : "0");
  } catch {
    /* private mode */
  }
}



// Duo mode: Ah Beng and Ah Lian coach the run together — solo lines
// alternate voices, and the pair break into live duets and arguments.
const DUO_KEY = "runbuddy-duo";

export function loadDuoMode(): boolean {
  try {
    return localStorage.getItem(DUO_KEY) === "1";
  } catch {
    return false; // private mode
  }
}

export function saveDuoMode(on: boolean) {
  try {
    localStorage.setItem(DUO_KEY, on ? "1" : "0");
  } catch {
    /* private mode */
  }
}
