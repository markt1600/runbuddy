"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { formatElapsed } from "@/lib/geo";
import { VoiceEngine, coachIsSpeaking } from "@/lib/audio";
import HealthPanel from "./HealthPanel";
import type { SpeedUnit } from "@/lib/units";
import { loadCardBg } from "@/lib/prefs";
import { drawRunCard, saveCardToDevice, shareCard } from "@/lib/runCard";
import { recentLines, rememberLine } from "@/lib/lineMemory";
import { rewardsFor } from "@/lib/rewards";
import type { RunHistoryDigest } from "@/lib/history";
import type { Persona, RunStats } from "@/lib/types";

// The post-run screen. The shareable card is the thing, so it fills the top
// with Share and Save right under it; everything else — the Watch check,
// splits, the route, who cheered — collapses into rows beneath.

interface Props {
  persona: Persona;
  /** Duo partner when the run had two trainers — both go on the card. */
  duo?: Persona | null;
  stats: RunStats;
  /** The saved run's id — null for guests or while the save is in flight. */
  runId: string | null;
  speedUnit: SpeedUnit;
  /** The saved-run digest — the trainer's memory, and what the card's stamp counts. */
  history?: RunHistoryDigest | null;
  /** Today's mood id for the trainer (lib/moods). */
  mood?: string | null;
  /** Whether the plan includes generated lines — the memory is only kept for those. */
  generated?: boolean;
  /** Silent runs: the closing line is written on the card but not spoken. */
  silent?: boolean;
  onDone: () => void;
}

/** Strava-style route silhouette drawn from the GPS path — no map tiles, no keys. */
function RouteMap({ route, accent }: { route: RunStats["route"]; accent: string }) {
  if (route.length < 2) {
    return <div className="route-empty">No GPS route recorded for this run</div>;
  }
  // Equirectangular projection with latitude correction, fitted to the viewBox.
  const W = 320;
  const H = 190;
  const PAD = 18;
  const midLat = (route[0].lat + route[route.length - 1].lat) / 2;
  const cosLat = Math.cos((midLat * Math.PI) / 180);
  const xs = route.map((p) => p.lon * cosLat);
  const ys = route.map((p) => p.lat);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const scale = Math.min(
    (W - 2 * PAD) / Math.max(maxX - minX, 1e-9),
    (H - 2 * PAD) / Math.max(maxY - minY, 1e-9)
  );
  const ox = (W - (maxX - minX) * scale) / 2;
  const oy = (H - (maxY - minY) * scale) / 2;
  const pts = route.map((p, i) => ({
    x: ox + (xs[i] - minX) * scale,
    y: H - (oy + (ys[i] - minY) * scale), // invert: north is up
  }));
  const path = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const start = pts[0];
  const end = pts[pts.length - 1];

  return (
    <svg className="route-map" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Map of your run">
      <polyline
        points={path}
        fill="none"
        stroke={accent}
        strokeWidth={3.5}
        strokeLinecap="round"
        strokeLinejoin="round"
        opacity={0.9}
      />
      <circle cx={start.x} cy={start.y} r={5.5} fill="#30d158" stroke="#000" strokeWidth={1.5} />
      <circle cx={end.x} cy={end.y} r={5.5} fill="#ff453a" stroke="#000" strokeWidth={1.5} />
    </svg>
  );
}

/** One collapsible row: a title, a one-line answer, and the detail on tap. */
function SumRow({
  title,
  sub,
  children,
}: {
  title: string;
  sub: string;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`sum-row-wrap${open ? " open" : ""}`}>
      <div className="sum-row">
        <button className="sum-row-main" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          <span className="sum-row-title">{title}</span>
          <span className="sum-row-sub">{sub}</span>
        </button>
        <button
          className="sum-row-chev"
          aria-label={open ? `Hide ${title}` : `Show ${title}`}
          onClick={() => setOpen((o) => !o)}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
            <path d="M9 6l6 6-6 6" />
          </svg>
        </button>
      </div>
      {open && <div className="sum-row-body">{children}</div>}
    </div>
  );
}

export default function SummaryScreen({
  persona,
  duo,
  stats: initialStats,
  runId: initialRunId,
  speedUnit,
  history,
  mood,
  generated = true,
  silent = false,
  onDone,
}: Props) {
  const [comment, setComment] = useState<string | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [cardUrl, setCardUrl] = useState<string | null>(null);
  const [saveNote, setSaveNote] = useState<string | null>(null);
  // A native save/share can take a second or two with no visible response;
  // without immediate feedback + a guard, tapping again saves the card twice.
  const [busy, setBusy] = useState<"share" | "save" | null>(null);
  const busyRef = useRef(false);
  // Local because confirming against the Watch amends them in place — the
  // rows and the card both redraw from whatever is here.
  const [stats, setStats] = useState(initialStats);
  const runIdRef = useRef(initialRunId);
  runIdRef.current = initialRunId ?? runIdRef.current;

  /**
   * Adopt the Watch's distance as the run's official one: persists to the
   * saved run (whose id changes — the pathname encodes distance) and updates
   * everything on this screen. Returns false so the panel can say so.
   */
  const confirmDistance = async (w: { distanceKm: number; source: string }) => {
    const id = runIdRef.current;
    if (!id) return false;
    try {
      const res = await fetch(`/api/runs/${encodeURIComponent(id)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ distanceKm: w.distanceKm, source: w.source }),
      });
      if (!res.ok) return false;
      const data: { id: string; stats: RunStats } = await res.json();
      runIdRef.current = data.id;
      setStats(data.stats);
      // The distance and pace just changed: the card's quote follows them.
      void fetchComment(data.stats, false);
      return true;
    } catch {
      return false;
    }
  };
  // The run's wall-clock window for the Health panel, pinned once — a
  // Date.now() fallback recomputed per render would retrigger the fetch.
  const healthWindow = useRef({
    sinceMs: stats.startedAt ?? Date.now() - stats.elapsedMs,
    untilMs: stats.startedAt
      ? stats.startedAt + (stats.wallElapsedMs ?? stats.elapsedMs)
      : Date.now(),
  }).current;

  // Streak and run count for the card. The digest refreshes once this run
  // has saved, and the card redraws with it counted.
  const rewards = rewardsFor(history ?? null);

  const fallbackSub = persona.positive
    ? "Every step of that was yours. Be proud!"
    : "Don't get cocky ah, kanina. Same time tomorrow.";

  // One in-persona closing comment on the actual numbers. Falls back to the
  // static line if generation is unavailable. Spoken once, at the start;
  // re-written silently when a Watch conform changes the numbers, so the
  // card never quotes a pace the run no longer has.
  const disposedRef = useRef(false);
  // The closing line goes through a voice engine, like every line of the run,
  // never a bare <audio> element. In the shell the engine's native player is
  // what applies the trainer's level (anything above 1 is an amplify only it
  // can do) and ducks the music while the trainer talks; a page element gets
  // neither, and by the time this line arrives the run's engine has already
  // handed the music back to full — so the sum-up came out at a fraction of
  // the run's level and got buried under the runner's playlist.
  const voiceRef = useRef<VoiceEngine | null>(null);
  // Read at call time, not captured: the closing line is fetched once on
  // mount, and again after a Watch conform with whatever is current then.
  const extrasRef = useRef({ mood, history, generated });
  extrasRef.current = { mood, history, generated };
  const fetchComment = useCallback(
    async (s: RunStats, speak: boolean) => {
      const avgKmh = s.elapsedMs > 0 ? s.distanceKm / (s.elapsedMs / 3_600_000) : 0;
      const extras = {
        ...(extrasRef.current.mood ? { mood: extrasRef.current.mood } : {}),
        ...(extrasRef.current.history ? { runnerHistory: extrasRef.current.history } : {}),
        recentLines: recentLines(persona.id),
      };
      try {
        const res = await fetch("/api/phrase", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            persona: persona.id,
            category: "summary",
            // Mood, history and what was already said ride along the same
            // way they do mid-run; `extras` is spread into either context.
            // A treadmill run has no distance, pace or speed to talk about.
            context: s.treadmill
              ? {
                  ...extras,
                  treadmill: true,
                  targetMinutes: s.targetMinutes,
                  elapsedMin: Math.round(s.elapsedMs / 60000),
                  localTime: new Date().toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                  }),
                }
              : {
                  ...extras,
                  distanceKm: Number(s.distanceKm.toFixed(2)),
                  elapsedMin: Math.round(s.elapsedMs / 60000),
                  avgPaceMinPerKm:
                    s.avgPaceSecPerKm !== null
                      ? `${Math.floor(s.avgPaceSecPerKm / 60)}:${Math.round(s.avgPaceSecPerKm % 60)
                          .toString()
                          .padStart(2, "0")}`
                      : undefined,
                  speedKmh: Number(avgKmh.toFixed(1)),
                  localTime: new Date().toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                  }),
                },
          }),
        });
        const data: { text: string; audioBase64?: string } | null = res.ok
          ? await res.json()
          : null;
        if (disposedRef.current || !data?.text) return;
        setComment(data.text);
        if (extrasRef.current.generated) rememberLine(persona.id, data.text);
        if (!speak || !data.audioBase64) return;
        // The run screen's sign-off is still playing out; queue behind it
        // rather than speaking over the top.
        const waitStartedAt = Date.now();
        while (coachIsSpeaking() && Date.now() - waitStartedAt < 15_000) {
          await new Promise((r) => setTimeout(r, 250));
        }
        // Dismissed while the line was generating: stay quiet.
        const voice = voiceRef.current;
        if (disposedRef.current || !voice) return;
        voice.say(data.text, `data:audio/mpeg;base64,${data.audioBase64}`);
      } catch {
        /* generation unavailable — the static line stays */
      }
    },
    [persona.id]
  );

  useEffect(() => {
    disposedRef.current = false;
    // Not start()ed: that is the run engine's job (it claims background
    // audio and registers as the one the wait above listens for). This one
    // only needs to play a single line in the foreground.
    const voice = new VoiceEngine(persona);
    voiceRef.current = voice;
    void fetchComment(stats, !silent);
    return () => {
      disposedRef.current = true;
      voiceRef.current = null;
      // Done tapped mid-line: cut it here and now. Nothing is deferred past
      // the unmount, so a run started straight after finds the native player
      // and the background-audio claim untouched by this screen. An engine
      // that never spoke is left alone — stopping it would silence the
      // shared native player, which may still be on the run's sign-off.
      if (voice.busy) voice.stop();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Redraw whenever the coach's line lands, so the saved card carries it.
  useEffect(() => {
    let cancelled = false;
    // The chosen background photo (account setting, device-local). Drawn
    // without it first so the card is never blank, again once it decodes.
    let bgImg: HTMLImageElement | null = null;
    const draw = () => {
      const canvas = canvasRef.current;
      if (!canvas || cancelled) return;
      drawRunCard(canvas, {
        persona,
        duo,
        stats,
        unit: speedUnit,
        comment: comment ?? fallbackSub,
        background: bgImg,
        stamp: rewards.stamp,
        frameColor: rewards.frame?.color ?? null,
      });
      setCardUrl(canvas.toDataURL("image/png"));
    };
    const bgUrl = loadCardBg();
    if (bgUrl) {
      const img = new Image();
      img.onload = () => {
        bgImg = img;
        draw();
      };
      img.src = bgUrl;
    }
    // Canvas silently falls back to a system font for any family that has not
    // finished loading, and the card is a PNG — whatever it draws is baked in.
    // Draw once now so the card is never blank, then again once the webfonts
    // land. Everything downstream keys off cardUrl, so the second draw just
    // replaces the image.
    draw();
    if (typeof document !== "undefined" && document.fonts?.status !== "loaded") {
      void document.fonts.ready.then(draw).catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [comment, persona, duo, stats, speedUnit, fallbackSub, rewards.stamp, rewards.frame?.color]);

  const withCard = useCallback(
    async (
      kind: "share" | "save",
      run: (canvas: HTMLCanvasElement, name: string) => Promise<string>
    ) => {
      const canvas = canvasRef.current;
      if (!canvas || busyRef.current) return; // guard re-taps while one is in flight
      busyRef.current = true;
      setBusy(kind);
      setSaveNote(null);
      try {
        const stamp = new Date().toISOString().slice(0, 10);
        const result = await run(canvas, `tekan-buddy-${stamp}.png`);
        setSaveNote(
          result === "shared"
            ? null
            : result === "photos"
              ? kind === "share"
                ? "✓ Saved to your Photos — share it from there"
                : "✓ Saved to your Photos"
              : result === "downloaded"
                ? "Saved to your downloads"
                : "Couldn't save — long-press the image to save it instead"
        );
      } finally {
        busyRef.current = false;
        setBusy(null);
      }
    },
    []
  );

  const dateLabel = new Date(stats.startedAt ?? Date.now() - stats.elapsedMs).toLocaleString(
    [],
    { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }
  );
  const fastestSplit = stats.splits.length > 0 ? Math.min(...stats.splits) : null;
  const cheers = stats.cheers;
  const cheerSub = cheers
    ? `${cheers.count} from ${cheers.from.length} friend${cheers.from.length === 1 ? "" : "s"}`
    : "";

  return (
    <div className="fade-in summary">
      <div className="sum-head">
        <h1 className="sum-title">Done</h1>
        <span className="sum-date">{dateLabel}</span>
      </div>

      {/* The shareable square card — what you see is exactly what saves. */}
      <canvas ref={canvasRef} style={{ display: "none" }} />
      {cardUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img className="run-card-img" src={cardUrl} alt="Your run summary card" />
      ) : (
        <div className="card route-card">
          <RouteMap route={stats.route} accent={persona.accent} />
        </div>
      )}

      <div className="sum-actions">
        <button
          className="cta"
          disabled={busy !== null}
          onClick={() => void withCard("share", shareCard)}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M12 16V4" />
            <path d="M6 10l6-6 6 6" />
            <path d="M4 20h16" />
          </svg>
          {busy === "share" ? "Sharing…" : "Share card"}
        </button>
        <button
          className="cta secondary"
          disabled={busy !== null}
          onClick={() => void withCard("save", saveCardToDevice)}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M12 4v12" />
            <path d="M6 10l6 6 6-6" />
            <path d="M4 20h16" />
          </svg>
          {busy === "save" ? "Saving…" : "Save to Photos"}
        </button>
      </div>
      {saveNote && <div className="save-note">{saveNote}</div>}

      <div className="sum-rows">
        <HealthPanel
          variant="row"
          sinceMs={healthWindow.sinceMs}
          untilMs={healthWindow.untilMs}
          appDistanceKm={stats.treadmill ? null : stats.distanceKm}
          confirmed={stats.confirmed ?? null}
          onConfirm={initialRunId && !stats.treadmill ? confirmDistance : undefined}
        />

        {stats.splits.length > 0 && (
          <SumRow
            title="Splits"
            sub={
              fastestSplit !== null
                ? `Fastest ${formatElapsed(fastestSplit)} · ${stats.splits.length} km`
                : `${stats.splits.length} km`
            }
          >
            <div className="card splits">
              {stats.splits.map((ms, i) => (
                <div className="split-row" key={i}>
                  <span className="k">Kilometre {i + 1}</span>
                  <span>{formatElapsed(ms)}</span>
                </div>
              ))}
            </div>
          </SumRow>
        )}

        {!stats.treadmill && (
          <SumRow
            title="Route"
            sub={
              stats.route.length >= 2
                ? stats.locality ?? stats.city ?? "GPS route"
                : "No GPS route recorded"
            }
          >
            <div className="card route-card">
              <RouteMap route={stats.route} accent={persona.accent} />
            </div>
            {/* GPS delivery diagnostics: the difference between "the run was
                short" and "iOS starved us of fixes". Only when we have data. */}
            {stats.gps && stats.gps.avgFixGapSec !== null && (
              <div className="gps-diag">
                GPS fix every {stats.gps.avgFixGapSec.toFixed(1)}s avg · longest gap{" "}
                {Math.round(stats.gps.maxFixGapSec)}s
                {stats.gps.overCapSec >= 1 &&
                  ` · ${Math.round(stats.gps.overCapSec)}s beyond the credit cap`}
                {stats.gps.bridgedKm >= 0.005 &&
                  ` · correction added ${Math.round(stats.gps.bridgedKm * 1000)}m`}
                {(stats.gps.startKm ?? 0) >= 0.005 &&
                  ` · start credit ${Math.round((stats.gps.startKm ?? 0) * 1000)}m`}
              </div>
            )}
          </SumRow>
        )}

        {stats.treadmill && (
          <SumRow
            title="Treadmill"
            sub={`${formatElapsed(stats.elapsedMs)} of a ${stats.targetMinutes ?? 0} min target`}
          >
            <div className="health-line">
              Time-target run: no GPS, so there is no distance, pace or route. Your buddy
              paced you by the clock.
            </div>
          </SumRow>
        )}

        {cheers && cheers.count > 0 && (
          <SumRow title="Cheers received" sub={cheerSub}>
            <div className="card splits">
              {cheers.from.map((name) => (
                <div className="split-row" key={name}>
                  <span className="k">{name}</span>
                  <span>cheered you on</span>
                </div>
              ))}
            </div>
            <div className="health-line">
              Played during the run, in your trainer&apos;s voice or their own. Say thanks
              in the Friends tab.
            </div>
          </SumRow>
        )}
      </div>

      <div className="sum-foot">
        <button className="cta secondary" onClick={onDone}>
          Back to home
        </button>
      </div>
    </div>
  );
}
