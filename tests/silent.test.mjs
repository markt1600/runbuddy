// The chatter dial's bottom stop: silent.
//
// The trainer speaks three times at most — five seconds before the start,
// one short line as the run begins, one as it ends. No kilometres, no
// splits, no target, no words on a pause. One stop up (essentials) still
// calls the kilometres, so the two are checked side by side.
//
// Run: node --import ./tests/ts-resolve.mjs tests/silent.test.mjs
import assert from "node:assert";

const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => void mem.set(k, String(v)),
  removeItem: (k) => void mem.delete(k),
};
globalThis.window = {};
Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
globalThis.fetch = async () => {
  throw new Error("silent mode must not call the network");
};

const { CoachEngine } = await import("../lib/coach.ts");
const { PERSONAS } = await import("../lib/personas.ts");
const { PHRASE_LIBRARY } = await import("../lib/phrases.ts");
const { chattinessLabel, CHATTINESS_MIN, CHATTINESS_SILENT } = await import("../lib/prefs.ts");

const categoryOf = (text) =>
  PHRASE_LIBRARY.ahbeng.find((p) => p.text === text)?.category ?? `?? ${text}`;

function runWith(chattiness) {
  const said = [];
  const voice = {
    busy: false,
    say: (text) => void said.push(categoryOf(text)),
    cue: () => {},
    clearPending: () => {},
    setPersona: () => {},
  };
  const coach = new CoachEngine(PERSONAS.ahbeng, voice, chattiness, 5, 0, 0);
  coach.setGenerated(true); // even with generation on, silent asks for nothing
  const stats = (km, sec) => ({
    elapsedMs: sec * 1000,
    distanceKm: km,
    paceSecPerKm: 360,
    avgPaceSecPerKm: 360,
    speedNowKmh: 10,
    lastKmSpeedKmh: 10,
    avgSpeedKmh: 10,
    splits: Array.from({ length: Math.floor(km) }, (_, i) => ({ km: i + 1, sec: 360 })),
    route: [],
  });
  coach.sayCountdown(0); // ten seconds
  coach.sayCountdown(1); // five seconds
  coach.onRunStart();
  coach.tick(stats(0.5, 180));
  coach.tick(stats(1.02, 367)); // first kilometre
  coach.onAutoPause();
  coach.tickPaused(stats(1.02, 367));
  coach.sayCountdown(1); // counting back in from a pause
  coach.onAutoResume();
  coach.onPause();
  coach.onResume();
  coach.tick(stats(2.01, 724));
  coach.tick(stats(5.0, 1800)); // the target
  coach.checkPersonalRecords([{ targetKm: 1, sec: 300 }], stats(5.0, 1800));
  return { said, coach, stats };
}

// ---- silent ----
{
  const { said, coach, stats } = runWith(CHATTINESS_SILENT);
  assert.deepStrictEqual(said, ["countdown", "start"], `silent said: ${said}`);
  // Turning the dial up mid-run starts from here — no replay of old kilometres.
  coach.setChattiness(0.5);
  coach.tick(stats(5.2, 1870));
  assert.deepStrictEqual(said, ["countdown", "start"], `replayed after un-silencing: ${said}`);
  coach.tick(stats(6.01, 2160));
  assert.strictEqual(said[2], "km_marker", "the next kilometre should be called once the dial is up");
  // And back down: the finish is the one line left.
  coach.setChattiness(CHATTINESS_SILENT);
  said.length = 0;
  coach.onFinish();
  assert.deepStrictEqual(said, ["finish"]);
}

// ---- essentials, for contrast: same run, kilometres and pauses are spoken ----
{
  const { said } = runWith(0.5);
  for (const expected of ["km_marker", "auto_paused", "auto_resumed", "paused", "resumed", "target_hit"]) {
    assert.ok(said.includes(expected), `essentials lost its ${expected} line: ${said}`);
  }
  assert.ok(!said.includes("start"), "essentials still opens with the intro, not the short start line");
}

// ---- the dial ----
assert.strictEqual(CHATTINESS_MIN, CHATTINESS_SILENT, "silent is the bottom stop");
assert.strictEqual(chattinessLabel(0.25), "Silent");
assert.strictEqual(chattinessLabel(0.5), "Essentials only");
assert.strictEqual(chattinessLabel(1), "Normal");

console.log("silent: five-second call, start, finish — and nothing in between — passed");
process.exit(0);
