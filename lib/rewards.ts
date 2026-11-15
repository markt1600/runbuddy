// What consistency earns. Everything here is derived from the saved-run
// history, never stored: a reinstall or a second phone shows the same
// badges the moment the run list loads, and there is nothing to sync or
// to forge. Rewards are cosmetic on purpose — the paid plan sells
// features, these only ever mark that someone kept showing up.

import type { RunHistoryDigest } from "./history";

export interface Badge {
  id: string;
  emoji: string;
  label: string;
  /** What it took, for the locked state. */
  how: string;
  earned: boolean;
}

/** The share card's border, earned by total runs. */
export interface CardFrame {
  id: "bronze" | "silver" | "gold" | "black";
  label: string;
  color: string;
  runs: number;
}

export const CARD_FRAMES: CardFrame[] = [
  { id: "bronze", label: "Bronze frame", color: "#A8703A", runs: 10 },
  { id: "silver", label: "Silver frame", color: "#8C9299", runs: 25 },
  { id: "gold", label: "Gold frame", color: "#C29A2B", runs: 50 },
  { id: "black", label: "Black frame", color: "#1C1A17", runs: 100 },
];

const RUN_BADGES: [number, string, string][] = [
  [1, "👟", "First run"],
  [5, "🖐️", "5 runs"],
  [10, "🔟", "10 runs"],
  [25, "🥈", "25 runs"],
  [50, "🥇", "50 runs"],
  [100, "💯", "100 runs"],
];

const STREAK_BADGES: [number, string, string][] = [
  [2, "🔥", "2-week streak"],
  [4, "🔥", "4-week streak"],
  [8, "☄️", "8-week streak"],
  [12, "🌋", "12-week streak"],
  [26, "👑", "Half a year"],
];

export interface Rewards {
  totalRuns: number;
  weekStreak: number;
  runsThisWeek: number;
  badges: Badge[];
  /** The best frame earned so far, if any. */
  frame: CardFrame | null;
  /** The next thing within reach, phrased for the home screen. */
  next: string | null;
  /** One short line for the share card's footer, or null when there is nothing to show. */
  stamp: string | null;
}

export function rewardsFor(history: RunHistoryDigest | null): Rewards {
  const totalRuns = history?.totalRuns ?? 0;
  const streak = history?.weekStreak ?? 0;
  const runsThisWeek = history?.runsThisWeek ?? 0;
  const badges: Badge[] = [
    ...RUN_BADGES.map(([n, emoji, label]) => ({
      id: `runs-${n}`,
      emoji,
      label,
      how: n === 1 ? "Save your first run" : `Save ${n} runs`,
      earned: totalRuns >= n,
    })),
    ...STREAK_BADGES.map(([n, emoji, label]) => ({
      id: `streak-${n}`,
      emoji,
      label,
      how: `Run twice a week, ${n} weeks in a row`,
      earned: streak >= n,
    })),
  ];
  const frame = [...CARD_FRAMES].reverse().find((f) => totalRuns >= f.runs) ?? null;

  const nextRuns = RUN_BADGES.find(([n]) => totalRuns < n);
  const nextFrame = CARD_FRAMES.find((f) => totalRuns < f.runs);
  let next: string | null = null;
  if (nextRuns) {
    const left = nextRuns[0] - totalRuns;
    const prize =
      nextFrame && nextFrame.runs === nextRuns[0]
        ? `the ${nextRuns[2]} badge and the ${nextFrame.label.toLowerCase()}`
        : `the ${nextRuns[2]} badge`;
    next = `${left} more run${left === 1 ? "" : "s"} to ${prize}`;
  }

  const bits = [
    streak >= 2 ? `🔥 ${streak} WK STREAK` : null,
    totalRuns >= 5 ? `${totalRuns} RUNS` : null,
  ].filter(Boolean);
  return {
    totalRuns,
    weekStreak: streak,
    runsThisWeek,
    badges,
    frame,
    next,
    stamp: bits.length ? bits.join(" · ") : null,
  };
}
