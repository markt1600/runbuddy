// The trainer's mood for the day. One mood per trainer per calendar day,
// chosen from the date and the runner's history, so the setup screen and
// the run agree and a second run the same evening finds the same person.
//
// Moods only ever colour GENERATED lines. The pre-recorded library —
// which for Ah Beng, Positive Ah Beng and Ah Lian is a real actor's
// performance — plays exactly as recorded, whatever the mood.
//
// The client sends only the mood's id; the prompt text lives here and is
// looked up server-side, so nothing a client sends lands in the system
// prompt verbatim.

import type { RunHistoryDigest } from "./history";
import type { PersonaId } from "./types";

export interface Mood {
  id: string;
  emoji: string;
  /** Shown under the trainer's name: "Today: running on kopi". */
  label: string;
  /** The situation, written so any persona can play it their own way. */
  prompt: string;
}

const EVERYDAY: Mood[] = [
  {
    id: "kopi",
    emoji: "🥱",
    label: "running on kopi",
    prompt:
      "You were out far too late last night and are running on kopi and regret. It leaks " +
      "out — a stifled yawn, a complaint about your own head — but you still do the job.",
  },
  {
    id: "lovesick",
    emoji: "💔",
    label: "love life in shambles",
    prompt:
      "Your love life went badly this week and it keeps leaking into what you say — a " +
      "bitter aside, an unflattering comparison — before you catch yourself and get back " +
      "to the run.",
  },
  {
    id: "lucky",
    emoji: "🍀",
    label: "suspiciously cheerful",
    prompt:
      "Something went very right for you today — you won't say exactly what, maybe 4D — " +
      "and you are in an unusually good mood, generous by your own standards. Still " +
      "yourself, just with the edges glowing.",
  },
  {
    id: "hangry",
    emoji: "🍜",
    label: "skipped lunch",
    prompt:
      "You skipped a meal and you are hungry. Food keeps creeping into what you say — " +
      "hawker dishes, supper plans, what you would rather be eating right now.",
  },
  {
    id: "philosophical",
    emoji: "🧘",
    label: "feeling philosophical",
    prompt:
      "You are in a reflective mood today, prone to dropping a bit of kopitiam philosophy " +
      "about life into your coaching, delivered entirely in your own style.",
  },
  {
    id: "bet",
    emoji: "🎲",
    label: "has a bet on you",
    prompt:
      "You have a bet riding on this runner with another trainer and you badly want to " +
      "win it. The stakes slip out now and then; you never say exactly how much.",
  },
  {
    id: "rival",
    emoji: "😒",
    label: "annoyed at a rival trainer",
    prompt:
      "Another trainer has been bragging that their runners are better than yours, and " +
      "it has got under your skin. This runner is how you prove them wrong.",
  },
];

const SULKING: Mood = {
  id: "sulking",
  emoji: "🙄",
  label: "noticed you disappeared",
  prompt:
    "The runner vanished for a long while — the history tells you how many days — and " +
    "you took it personally. You are pleased they are back and will not quite admit it.",
};

const PROUD: Mood = {
  id: "proud",
  emoji: "🥹",
  label: "secretly proud of you",
  prompt:
    "This runner has kept a streak going for weeks and, against your own nature, you " +
    "are proud of them. It shows through whatever front you usually put up.",
};

/** Fixed-date occasions (month is 1-based). Lunar ones move; left out on purpose. */
const OCCASIONS: { month: number; day: number; mood: Mood }[] = [
  {
    month: 1,
    day: 1,
    mood: {
      id: "newyear",
      emoji: "🎆",
      label: "New Year's Day",
      prompt:
        "It is New Year's Day. Resolutions, fresh starts and who will have quit by " +
        "February are all on your mind.",
    },
  },
  {
    month: 8,
    day: 9,
    mood: {
      id: "nationalday",
      emoji: "🇸🇬",
      label: "National Day spirit",
      prompt:
        "It is Singapore's National Day and you are feeling it — the parade, the " +
        "fireworks, the songs everybody knows — in your own way.",
    },
  },
  {
    month: 10,
    day: 31,
    mood: {
      id: "halloween",
      emoji: "🎃",
      label: "Halloween",
      prompt: "It is Halloween, and you find the whole thing either delightful or ridiculous.",
    },
  },
  {
    month: 12,
    day: 25,
    mood: {
      id: "christmas",
      emoji: "🎄",
      label: "Christmas",
      prompt:
        "It is Christmas Day. Orchard Road lights, log cake and feasting are on your " +
        "mind, and the runner chose to run anyway.",
    },
  },
  {
    month: 12,
    day: 31,
    mood: {
      id: "nye",
      emoji: "🥂",
      label: "last run of the year",
      prompt:
        "It is New Year's Eve — the last run of the year. You are looking back on the " +
        "year in your own way.",
    },
  },
];

const ALL: Mood[] = [...EVERYDAY, SULKING, PROUD, ...OCCASIONS.map((o) => o.mood)];

export function moodById(id: unknown): Mood | null {
  return typeof id === "string" ? (ALL.find((m) => m.id === id) ?? null) : null;
}

/** Small stable hash — the same trainer on the same day always rolls the same. */
function roll(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967296;
}

/** How long a gap makes a trainer take it personally. */
const SULK_AFTER_DAYS = 14;
/** How long a streak before pride can show. */
const PROUD_AFTER_WEEKS = 4;

/**
 * Today's mood for this trainer, or null for an ordinary day. Most days are
 * ordinary: a mood every run would become the new routine, which is the
 * thing moods exist to break.
 */
export function moodFor(
  persona: PersonaId,
  history: RunHistoryDigest | null,
  now: Date = new Date()
): Mood | null {
  const occasion = OCCASIONS.find(
    (o) => o.month === now.getMonth() + 1 && o.day === now.getDate()
  );
  if (occasion) return occasion.mood;
  // A long absence is the one thing every trainer notices, every time.
  if (history?.daysSinceLast !== undefined && history.daysSinceLast >= SULK_AFTER_DAYS) {
    return SULKING;
  }
  const day = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
  const r = roll(`${persona}|${day}`);
  if (r < 0.45) return null;
  if ((history?.weekStreak ?? 0) >= PROUD_AFTER_WEEKS && r > 0.85) return PROUD;
  return EVERYDAY[Math.floor(roll(`${day}|${persona}|which`) * EVERYDAY.length)];
}
