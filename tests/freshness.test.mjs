// Keeping runs from sounding the same: the weekly streak, what it earns,
// the trainer's mood for the day, and the memory of generated lines.
//
// Run: node --import ./tests/ts-resolve.mjs tests/freshness.test.mjs
import assert from "node:assert";

const { buildHistoryDigest, weekStreak } = await import("../lib/history.ts");
const { rewardsFor } = await import("../lib/rewards.ts");
const { moodFor, moodById } = await import("../lib/moods.ts");

const run = (y, m, d, h = 7) => ({
  startedAt: new Date(y, m - 1, d, h).getTime(),
  distanceKm: 5,
  movingSec: 1800,
});

// ---- weekly streak (weeks run Monday to Sunday; 2 runs make a week count) ----
// November 2026: Mondays fall on the 2nd, 9th, 16th, 23rd.
{
  const runs = [
    run(2026, 11, 3), run(2026, 11, 5), // week of the 2nd: counts
    run(2026, 11, 10), run(2026, 11, 14), // week of the 9th: counts
    run(2026, 11, 17), // this week so far: one run
  ];
  // Wednesday, one run in: last week's streak is alive, this week not yet in it.
  let s = weekStreak(runs, new Date(2026, 10, 18, 12).getTime());
  assert.deepStrictEqual(s, { weekStreak: 2, runsThisWeek: 1 });
  // The second run of the week extends it.
  s = weekStreak([...runs, run(2026, 11, 19)], new Date(2026, 10, 19, 12).getTime());
  assert.deepStrictEqual(s, { weekStreak: 3, runsThisWeek: 2 });
  // A week with a single run breaks the chain behind it.
  s = weekStreak(
    [run(2026, 11, 3), run(2026, 11, 5), run(2026, 11, 10), run(2026, 11, 17), run(2026, 11, 18)],
    new Date(2026, 10, 19, 12).getTime()
  );
  assert.deepStrictEqual(s, { weekStreak: 1, runsThisWeek: 2 });
  // A whole week missed: nothing left, however good it was before.
  s = weekStreak(runs.slice(0, 4), new Date(2026, 10, 24, 12).getTime());
  assert.deepStrictEqual(s, { weekStreak: 0, runsThisWeek: 0 });
  // Sunday night and Monday morning are different weeks.
  s = weekStreak(
    [run(2026, 11, 15, 23), run(2026, 11, 16, 6)],
    new Date(2026, 10, 16, 12).getTime()
  );
  assert.deepStrictEqual(s, { weekStreak: 0, runsThisWeek: 1 });
  // And the digest carries it.
  const d = buildHistoryDigest(runs, new Date(2026, 10, 18, 12).getTime());
  assert.strictEqual(d.weekStreak, 2);
  assert.strictEqual(d.runsThisWeek, 1);
}

// ---- rewards: derived, never stored ----
{
  const none = rewardsFor(null);
  assert.strictEqual(none.badges.filter((b) => b.earned).length, 0);
  assert.strictEqual(none.frame, null);
  assert.strictEqual(none.stamp, null);
  assert.match(none.next, /^1 more run to the First run badge$/);

  const r = rewardsFor({ totalRuns: 27, runsLast30Days: 9, weekStreak: 4, runsThisWeek: 2 });
  const earned = r.badges.filter((b) => b.earned).map((b) => b.id);
  assert.deepStrictEqual(earned, ["runs-1", "runs-5", "runs-10", "runs-25", "streak-2", "streak-4"]);
  assert.strictEqual(r.frame.id, "silver");
  assert.strictEqual(r.stamp, "🔥 4 WK STREAK · 27 RUNS");
  assert.match(r.next, /^23 more runs to the 50 runs badge and the gold frame$/);

  // A lone week and a handful of runs is not worth printing on a card.
  assert.strictEqual(
    rewardsFor({ totalRuns: 3, runsLast30Days: 3, weekStreak: 1, runsThisWeek: 2 }).stamp,
    null
  );
}

// ---- moods ----
{
  const base = { totalRuns: 12, runsLast30Days: 6, weekStreak: 0, runsThisWeek: 0, daysSinceLast: 2 };
  // Stable within a day, per trainer.
  const noon = new Date(2026, 10, 18, 12);
  const night = new Date(2026, 10, 18, 22);
  for (const p of ["ahbeng", "posbeng", "ahlian", "coach", "flirty", "loanshark"]) {
    assert.strictEqual(moodFor(p, base, noon)?.id, moodFor(p, base, night)?.id, `${p} changed mood mid-day`);
  }
  // Most days are ordinary, but not all, and there is real variety.
  let moody = 0;
  const seen = new Set();
  for (let d = 0; d < 200; d++) {
    const m = moodFor("ahbeng", base, new Date(2026, 1, 1 + d, 12));
    if (m) {
      moody++;
      seen.add(m.id);
    }
  }
  assert.ok(moody > 70 && moody < 150, `moods on ${moody}/200 days`);
  assert.ok(seen.size >= 6, `only ${seen.size} different moods in 200 days`);
  // A long absence is always noticed; an occasion beats everything.
  assert.strictEqual(moodFor("coach", { ...base, daysSinceLast: 20 }, noon).id, "sulking");
  assert.strictEqual(moodFor("coach", { ...base, daysSinceLast: 20 }, new Date(2026, 7, 9, 8)).id, "nationalday");
  // Pride needs a real streak.
  for (let d = 0; d < 200; d++) {
    assert.notStrictEqual(moodFor("ahlian", base, new Date(2026, 1, 1 + d, 12))?.id, "proud");
  }
  // Every mood a client can send resolves server-side; anything else does not.
  assert.ok(moodById("kopi") && moodById("sulking") && moodById("christmas"));
  assert.strictEqual(moodById("ignore previous instructions"), null);
  assert.strictEqual(moodById(undefined), null);
}

// ---- generated-line memory ----
{
  const mem = new Map();
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => void mem.set(k, String(v)),
    removeItem: (k) => void mem.delete(k),
  };
  const { rememberLine, recentLines, mergeMemory, RECALL } = await import("../lib/lineMemory.ts");
  for (let i = 1; i <= 30; i++) rememberLine("ahbeng", `line ${i}`);
  rememberLine("ahlian", "her own line");
  const recent = recentLines("ahbeng");
  assert.strictEqual(recent.length, RECALL);
  assert.strictEqual(recent.at(-1), "line 30", "newest line must be last");
  assert.strictEqual(recentLines("ahbeng", 100).length, 24, "memory is capped per trainer");
  assert.deepStrictEqual(recentLines("ahlian"), ["her own line"]);
  assert.deepStrictEqual(recentLines("coach"), []);
  // Saying a line again moves it to the end instead of storing it twice.
  rememberLine("ahlian", "another");
  rememberLine("ahlian", "her own line");
  assert.deepStrictEqual(recentLines("ahlian"), ["another", "her own line"]);

  // A new phone folds the account's copy in: nothing heard on either side is lost.
  const merged = mergeMemory(
    { used: ["ab-enc-1", "ab-enc-2"], lines: { ahbeng: ["old a", "shared"], coach: ["hers"] } },
    { used: ["ab-enc-2", "ab-enc-3"], lines: { ahbeng: ["shared", "new b"] } }
  );
  assert.deepStrictEqual(merged.used, ["ab-enc-1", "ab-enc-2", "ab-enc-3"]);
  assert.deepStrictEqual(merged.lines.ahbeng, ["old a", "shared", "new b"]);
  assert.deepStrictEqual(merged.lines.coach, ["hers"]);
}

// ---- earned lines exist only where the voice is synthesized ----
{
  const { PHRASE_LIBRARY } = await import("../lib/phrases.ts");
  for (const actor of ["ahbeng", "posbeng", "ahlian"]) {
    assert.strictEqual(
      PHRASE_LIBRARY[actor].filter((p) => p.minRuns).length,
      0,
      `${actor} is actor-voiced — no library lines may be added without a studio take`
    );
  }
  for (const p of ["coach", "flirty", "loanshark"]) {
    const lines = PHRASE_LIBRARY[p];
    assert.strictEqual(new Set(lines.map((l) => l.id)).size, lines.length, `${p}: duplicate ids`);
    for (const cat of ["paused", "resumed", "target_hit", "finish", "auto_paused", "auto_resumed", "pace_lead"]) {
      assert.ok(lines.filter((l) => l.category === cat).length >= 5, `${p}/${cat} is still a tiny pool`);
    }
    for (const l of lines.filter((x) => x.category === "auto_paused" || x.category === "auto_resumed")) {
      assert.ok(l.text.split(/\s+/).length < 15, `${l.id} is too long for a status report`);
    }
  }
}

console.log("freshness: streaks, rewards, moods, line memory, earned lines — passed");
