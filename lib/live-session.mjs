/**
 * The live watch as one shared object, so the terminal, the desktop window and the page all
 * start, stop and read the same measurement instead of each keeping its own loop.
 *
 * `lib/live.mjs` owns what a watch is (one TCP handshake and one UDP query per interval). This
 * module owns only the state around it: which server, whether it is running, the samples so far,
 * the summary the UI draws, plus the region comparison and the route trace, each run once and
 * cached until the next request. It is deliberately free of terminal/HTML/WinForms code.
 */
import {
  LIVE_CAVEAT,
  LIVE_STARTING_TEXT,
  NO_GAME_TEXT,
  compareRegions,
  counterDelta,
  liveServers,
  readCounters,
  regionVerdict,
  spikeText,
  summarizeWatch,
  tcpSilenceText,
  traceJumpText,
  traceRoute,
  udpSilenceText,
  watchServer,
} from "./live.mjs";
import { round } from "./probe.mjs";

export const LIVE_DEFAULT_SECONDS = 120;
export const LIVE_MIN_SECONDS = 5;
export const LIVE_MAX_SECONDS = 3600;
/** How many samples one status answer carries; the summary always covers all of them. */
export const LIVE_STATUS_SAMPLES = 60;

export function createLiveSession({
  endpoints = () => [],
  watch = watchServer,
  detect = liveServers,
  regions = compareRegions,
  trace = traceRoute,
  counters = readCounters,
  now = () => Date.now(),
} = {}) {
  const state = {
    running: false,
    stopRequested: false,
    stopped: false,
    reason: null,
    message: null,
    error: null,
    target: null,
    candidates: [],
    samples: [],
    startedAt: null,
    endedAt: null,
    seconds: LIVE_DEFAULT_SECONDS,
    intervalMs: 1000,
    countersBefore: null,
    countersAfter: null,
    regions: null,
    trace: null,
  };
  let loop = null;
  let regionsBusy = false;
  let traceBusy = false;

  // The endpoint list may come from an async source (the server re-reads config.json per
  // request); awaiting a plain array is harmless, so one shape covers both.
  const gameEndpoints = async () => ((await endpoints()) || []).filter((endpoint) => endpoint.kind === "game");

  const clampSeconds = (value) => {
    const number = Number(value);
    if (!Number.isFinite(number)) return LIVE_DEFAULT_SECONDS;
    return Math.max(LIVE_MIN_SECONDS, Math.min(LIVE_MAX_SECONDS, Math.round(number)));
  };

  const elapsedMs = () => {
    if (!state.startedAt) return 0;
    const end = state.endedAt ?? (state.running ? now() : state.startedAt);
    return Math.max(0, end - state.startedAt);
  };

  /** Everything a surface needs to draw the section, in one plain object. */
  function status() {
    const summary = summarizeWatch(state.samples);
    return {
      running: state.running,
      stopping: state.running && state.stopRequested,
      stopped: state.stopped,
      reason: state.reason,
      message: state.message,
      error: state.error,
      target: state.target,
      candidates: state.candidates.slice(0, 6),
      startedAt: state.startedAt,
      seconds: state.seconds,
      intervalMs: state.intervalMs,
      elapsedSeconds: round(elapsedMs() / 1000),
      ticks: state.samples.length,
      summary,
      // A query that never came back has no figure to print: the sentence is built here, once,
      // so no surface puts a dash where "ms" should follow.
      udpSilence: summary.udp.avg === null ? udpSilenceText(summary.udp) : null,
      tcpSilence: summary.tcp.avg === null ? tcpSilenceText(summary.tcp) : null,
      // The spike sentence is built here, once, so page, window and terminal word it alike.
      spikes: { tcp: spikeText(summary.spikes.tcp), udp: spikeText(summary.spikes.udp) },
      local: counterDelta(state.countersBefore, state.countersAfter),
      samples: state.samples.slice(-LIVE_STATUS_SAMPLES),
      caveat: LIVE_CAVEAT,
      starting: LIVE_STARTING_TEXT,
      regions: state.regions,
      trace: state.trace,
    };
  }

  /**
   * Start watching. Without `host` the current match server is detected; `host` + `port` pins a
   * server the user named, which is the only way to watch a UDP-only match on Windows.
   */
  async function start({ host = null, port = null, seconds, intervalMs = 1000 } = {}) {
    if (state.running) return { ok: true, already: true, message: "A live watch is already running.", status: status() };
    const total = clampSeconds(seconds ?? LIVE_DEFAULT_SECONDS);
    state.samples = [];
    state.stopped = false;
    state.error = null;
    state.message = null;
    state.reason = null;
    state.candidates = [];
    state.countersBefore = null;
    state.countersAfter = null;
    state.endedAt = null;

    let target;
    if (host) {
      const wantedPort = Number(port);
      if (!Number.isInteger(wantedPort) || wantedPort < 1 || wantedPort > 65535) {
        const message = "A pinned server needs host:port, with a port from 1 to 65535 — for example 203.0.113.9:27015.";
        state.reason = "bad-target";
        state.message = message;
        return { ok: false, reason: "bad-target", message, status: status() };
      }
      target = {
        host: String(host),
        port: wantedPort,
        ip: null,
        process: null,
        label: `${host}:${wantedPort}`,
        configured: false,
        pinned: true,
      };
    } else {
      try {
        state.candidates = await detect({ endpoints: await gameEndpoints() });
      } catch (error) {
        const message = `Windows' connection table could not be read (${String(error?.message || error).trim()}), so no match server can be found. Enter the server as host:port to monitor it anyway.`;
        state.reason = "detect-failed";
        state.message = message;
        return { ok: false, reason: "detect-failed", message, status: status() };
      }
      target = state.candidates[0] || null;
      if (!target) {
        state.reason = "no-game";
        state.message = NO_GAME_TEXT;
        return { ok: false, reason: "no-game", message: NO_GAME_TEXT, status: status() };
      }
    }

    state.target = target;
    state.seconds = total;
    state.intervalMs = intervalMs;
    state.startedAt = now();
    state.running = true;
    state.stopRequested = false;

    loop = (async () => {
      state.countersBefore = await counters().catch(() => null);
      let finished = false;
      try {
        const result = await watch(target.host, target.port, {
          seconds: total,
          intervalMs,
          shouldStop: () => state.stopRequested,
          onSample: (sample) => state.samples.push(sample),
          // The session reads the adapter counters once around the whole watch; the loop does
          // not read them a second time (each read is a PowerShell start).
          counters: async () => null,
        });
        state.stopped = Boolean(result.stopped);
        finished = true;
      } catch (error) {
        state.error = String(error?.message || error).trim();
        state.message = `Monitoring could not continue: ${state.error}`;
      } finally {
        state.countersAfter = await counters().catch(() => null);
        state.running = false;
        state.stopRequested = false;
        state.endedAt = now();
        if (finished) {
          const count = state.samples.length;
          state.message = state.stopped
            ? `Stopped after ${count} sample${count === 1 ? "" : "s"}; the figures below cover what was measured.`
            : `${target.host}:${target.port} watched for ${round(elapsedMs() / 1000)} s — ${count} sample${count === 1 ? "" : "s"}.`;
        }
        loop = null;
      }
    })();

    return { ok: true, target, seconds: total, status: status() };
  }

  /** Ask the loop to stop between probes; it keeps its samples and summarises them. */
  async function stop() {
    if (!state.running) return { ok: true, stopped: false, message: "No live watch is running.", status: status() };
    state.stopRequested = true;
    return {
      ok: true,
      stopped: true,
      message: "Stopping the live watch — the samples so far stay on screen.",
      status: status(),
    };
  }

  /** Wait for the loop to finish (used by tests and by a clean shutdown). */
  async function wait() {
    if (loop) await loop;
    return status();
  }

  /** Compare the route to each region anchor, once per press. */
  async function runRegions() {
    if (regionsBusy) return { ok: false, busy: true, message: "A region comparison is already running.", status: status() };
    regionsBusy = true;
    try {
      const result = await regions();
      state.regions = { ...result, at: now(), verdict: regionVerdict(result) };
      return { ok: true, regions: state.regions, message: state.regions.verdict, status: status() };
    } catch (error) {
      const message = `The region comparison did not complete: ${String(error?.message || error).trim()}`;
      state.regionsError = message;
      return { ok: false, message, status: status() };
    } finally {
      regionsBusy = false;
    }
  }

  /** Trace the route to the watched server, a named host, or the first configured game endpoint. */
  async function runTrace(host = null) {
    if (traceBusy) return { ok: false, busy: true, message: "A route trace is already running.", status: status() };
    const configured = await gameEndpoints();
    const wanted = String(host || state.target?.host || configured[0]?.host || "").trim();
    if (!wanted || !/^[A-Za-z0-9._:-]+$/.test(wanted)) {
      return {
        ok: false,
        message: "Name a host to trace — no match server is known and no game endpoint is configured.",
        status: status(),
      };
    }
    traceBusy = true;
    try {
      const result = await trace(wanted);
      state.trace = { ...result, at: now(), sentence: traceJumpText(result) };
      return { ok: true, trace: state.trace, message: state.trace.sentence, status: status() };
    } catch (error) {
      const message = `The route trace did not complete: ${String(error?.message || error).trim()}`;
      state.traceError = message;
      return { ok: false, message, status: status() };
    } finally {
      traceBusy = false;
    }
  }

  return { start, stop, wait, status, runRegions, runTrace };
}
