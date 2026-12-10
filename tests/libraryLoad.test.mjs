// The clip registry must survive a bad moment at launch.
//
// Field report: a whole run with Ah Beng came out in the phone's own
// voice. The registry is filled by one status fetch at app launch, and a
// "loaded" latch was set BEFORE that fetch — so one failure was never
// retried, every phrase looked unrendered, and the shell keeps its page
// alive for days. Now: a failed load retries, a later call retries, and
// the last good answer is kept on the device as a fallback.
//
// Run: node --import ./tests/ts-resolve.mjs tests/libraryLoad.test.mjs
import assert from "node:assert";

const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => void mem.set(k, String(v)),
  removeItem: (k) => void mem.delete(k),
};
globalThis.sessionStorage = globalThis.localStorage;

const STATUS = {
  blob: true,
  elevenlabs: true,
  canRender: true,
  rendered: { "ahbeng/ab-enc-1": "https://blob.example/audio/ahbeng/ab-enc-1.mp3" },
  renderedAt: { "ahbeng/ab-enc-1": "2026-08-01T02:15:00.000Z" },
  promoted: ["ahbeng/ab-enc-1"],
  extras: {},
  voiceSettings: { ahbeng: { speed: 1.2, volume: 1.6 } },
};

let mode = "down";
let statusCalls = 0;
globalThis.fetch = async (url) => {
  if (String(url).includes("/manifest.json")) return { ok: false };
  statusCalls++;
  if (mode === "down") throw new Error("network down");
  if (mode === "500") return { ok: false };
  return { ok: true, json: async () => structuredClone(STATUS) };
};

const lib = await import("../lib/voiceLibrary.ts");

// 1. Launch with no signal and nothing cached: nothing to play — but not final.
await lib.loadLibraryState();
assert.strictEqual(lib.getPhraseUrl("ahbeng", "ab-enc-1"), undefined);
assert.strictEqual(lib.libraryStatusReached(), false);

// 2. The next call (setup opening, a run starting) tries again instead of
//    trusting the latch — and this time the server answers.
mode = "up";
const before = statusCalls;
await lib.loadLibraryState();
assert.strictEqual(statusCalls, before + 1, "a failed load must not be final");
assert.match(lib.getPhraseUrl("ahbeng", "ab-enc-1") ?? "", /ab-enc-1\.mp3\?v=\d+$/);
assert.strictEqual(lib.libraryStatusReached(), true);
assert.strictEqual(lib.isPromoted("ahbeng", "ab-enc-1"), true);
assert.strictEqual(lib.getVoiceVolume("ahbeng"), 1.6);
assert.ok(mem.get("runbuddy-library-status"), "the good answer was not kept on the device");

// 3. Once reached, further calls cost nothing.
await lib.loadLibraryState();
assert.strictEqual(statusCalls, before + 1, "a loaded registry refetched");

// 4. A cold start with the server erroring: the cached copy speaks meanwhile,
//    with the actor's take and the trainer's level intact.
mode = "500";
const cold = await import("../lib/voiceLibrary.ts?cold-start");
assert.notStrictEqual(cold, lib, "test needs a fresh module instance");
await cold.loadLibraryState();
assert.strictEqual(cold.libraryStatusReached(), false);
assert.match(cold.getPhraseUrl("ahbeng", "ab-enc-1") ?? "", /ab-enc-1\.mp3\?v=\d+$/, "cache not used");
assert.strictEqual(cold.isPromoted("ahbeng", "ab-enc-1"), true);
assert.strictEqual(cold.getVoiceVolume("ahbeng"), 1.6);

// 5. When the server is back, a re-render there replaces the cached URL.
mode = "up";
STATUS.renderedAt["ahbeng/ab-enc-1"] = "2026-12-01T00:00:00.000Z";
await cold.loadLibraryState();
assert.strictEqual(cold.libraryStatusReached(), true);
assert.ok(
  cold.getPhraseUrl("ahbeng", "ab-enc-1").endsWith(`?v=${Date.parse("2026-12-01T00:00:00.000Z") / 1000}`),
  "the newer render did not replace the cached one"
);

console.log("libraryLoad: a failed launch load retries and falls back to the cached library — passed");
process.exit(0); // a retry timer from step 1 or 4 may still be pending
