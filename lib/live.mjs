/**
 * The server you are actually playing on, measured over a whole session instead of one burst.
 *
 * The rest of PingLab measures endpoints from a list. This module answers the other question:
 * which server is this machine talking to right now, and how does the connection to it behave
 * over time - jitter between consecutive probes, spikes that the average hides, replies that
 * never came - plus the route to it and to other regions.
 *
 * What can and cannot be seen here:
 *   - Windows exposes established TCP connections per process, so a game that talks TCP over
 *     its match connection is found by `liveServers()`.
 *   - It does not expose the remote peer of a UDP socket: `Get-NetUDPEndpoint` and `netstat`
 *     have no remote column, and reading the 5-tuple needs a packet capture that requires
 *     administrator rights. A UDP-only match therefore cannot be discovered automatically; it
 *     is named with `--watch host:port`, and the watch then measures it.
 *   - Loss has two directions and a client can only prove one of them: a probe that was sent
 *     and never answered may have been dropped on the way out, on the way back, or ignored by
 *     the server. The watch reports that as unanswered (and conditional loss once the service
 *     has answered), and reads the local adapter's discard/error counters for the same window,
 *     which is the part of "both directions" a client can actually measure.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { PS_EXE } from "./powershell-path.mjs";
import { runPsJson } from "./ps.mjs";
import { probeUdp, resolveHost, round, sleep, summarize, tcpPing } from "./probe.mjs";

/**
 * Region anchors: one HTTPS endpoint per cloud region, used only to compare the route this
 * machine takes to each region. They are deliberately not game servers (other people's match
 * servers move and shut down); the verdict says so. All five answered a TCP handshake on
 * 2026-12-02 from the audit machine, and a region that stops answering is reported as such,
 * never as a latency figure.
 */
export const REGION_ANCHORS = [
  { id: "eu-central", label: "EU central (Frankfurt)", host: "dynamodb.eu-central-1.amazonaws.com", port: 443 },
  { id: "us-east", label: "US east (Virginia)", host: "dynamodb.us-east-1.amazonaws.com", port: 443 },
  { id: "us-west", label: "US west (Oregon)", host: "dynamodb.us-west-2.amazonaws.com", port: 443 },
  { id: "ap-southeast", label: "Asia Pacific (Singapore)", host: "dynamodb.ap-southeast-1.amazonaws.com", port: 443 },
  { id: "ap-northeast", label: "Asia Pacific (Tokyo)", host: "dynamodb.ap-northeast-1.amazonaws.com", port: 443 },
];

/** Processes whose connections are never a game's match server. */
const NOISE_PROCESSES = new Set([
  "system",
  "idle",
  "svchost",
  "lsass",
  "services",
  "wininit",
  "explorer",
  "chrome",
  "msedge",
  "firefox",
  "brave",
  "opera",
  "node",
  "code",
  "onedrive",
  "searchapp",
  "teams",
  "slack",
  "spotify",
  "steamwebhelper",
]);

/**
 * Processes that can own a match connection. A fixed list cannot know every title, which is why
 * a server configured in config.json is accepted regardless of its process name, and why an
 * unknown game is not guessed from "some process I do not recognise": it is named with
 * `--watch host:port`. The alternative - treating every non-browser process as a game - reports
 * a VPN daemon or a desktop app as a match server the moment one holds an HTTPS connection.
 */
const GAME_PROCESSES = new Set([
  "cs2",
  "csgo",
  "valorant",
  "valorant-win64-shipping",
  "r5apex",
  "r5apex_dx12",
  "fortniteclient-win64-shipping",
  "rocketleague",
  "overwatch",
  "destiny2",
  "dota2",
  "league of legends",
  "pubg",
  "tslgame",
  "escapefromtarkov",
  "rustclient",
  "gta5",
  "gtav",
  "rdr2",
  "bf1",
  "bfv",
  "bf2042",
  "titanfall2",
  "squad",
  "arma3",
  "arma3_x64",
  "dayz",
  "dayz_x64",
  "hllclient",
  "insurgencysandstorm",
  "mordhau",
  "chivalry2",
  "deadbydaylight",
  "palworld",
  "valheim",
  "warframe",
  "gw2",
  "wow",
  "wowclassic",
  "ffxiv",
  "ffxiv_dx11",
  "eso",
  "blackdesert64",
  "lostark",
  "albion",
  "eve",
  "starcitizen",
  "minecraft",
  "amongus",
  "fallguys_client",
  "halo_infinite",
  "gears5",
  "sotgame",
  "fsd",
  "vermintide2",
  "killingfloor2",
  "l4d2",
  "tf2",
  "gmod",
  "terraria",
  "f124",
  "eafc24",
  "eafc25",
  "iracing",
  "acc",
  "projectcars2",
  "beamng.drive",
  "deeprockgalactic",
  "splitgate",
  "xdefiant",
  "thefinals",
  "marvel-win64-shipping",
  "huntgame",
  "conanexiles",
  "shootergame",
  "7daystodie",
  "vrising",
  "enshrouded",
  "helldivers2",
  "lethalcompany",
]);

const TRACERT =
  process.env.SystemRoot && existsSync(join(process.env.SystemRoot, "System32", "tracert.exe"))
    ? join(process.env.SystemRoot, "System32", "tracert.exe")
    : "tracert";

/**
 * The live game connections Windows can show: established TCP flows, with the owning process.
 * `run` is injectable so the parser and the ranking are testable without a network.
 */
export async function liveServers({ endpoints = [], run = runPsJson } = {}) {
  const script = `
$names = @{}
Get-Process -ErrorAction SilentlyContinue | ForEach-Object { $names[[int]$_.Id] = $_.ProcessName }
$out = Get-NetTCPConnection -State Established -ErrorAction Stop | ForEach-Object {
  $ip = [string]$_.RemoteAddress
  if ($ip -and $ip -notmatch '^(127\\.|0\\.0\\.0\\.0|::1?$|fe80:|169\\.254\\.)') {
    [pscustomobject]@{
      remote = $ip
      port = [int]$_.RemotePort
      localPort = [int]$_.LocalPort
      process = $names[[int]$_.OwningProcess]
    }
  }
}
ConvertTo-Json -InputObject @($out) -Compress -Depth 4`;
  // runPsJson answers { ok, data } with the parsed objects; a failure is an empty table.
  const parsed = await run(script, { timeout: 20000 });
  const rows = Array.isArray(parsed?.data) ? parsed.data : [];
  const withIps = await Promise.all(
    endpoints.map(async (endpoint) => ({ ...endpoint, ip: (await resolveHost(endpoint.host)).ip })),
  );
  return parseServerTable(rows, { endpoints: withIps });
}

/**
 * Rank the connections a game process is holding, so the watch measures the server in use
 * rather than the one nearest the top of a settings list. A configured endpoint that is in the
 * table is named, because it is the same server the latency card already measures.
 */
export function parseServerTable(rows, { endpoints = [] } = {}) {
  const configured = new Map();
  for (const endpoint of endpoints) {
    if (endpoint?.ip) configured.set(`${endpoint.ip}:${endpoint.port ?? 443}`, endpoint);
  }
  const byKey = new Map();
  for (const row of rows || []) {
    const host = String(row?.remote || "").trim();
    const port = Number(row?.port);
    const process = String(row?.process || "").trim();
    if (!host || !Number.isInteger(port) || !process) continue;
    // Loopback, link-local and the unspecified address are this machine talking to itself or
    // to the network's plumbing; the PowerShell query already drops them, and the parser does
    // the same so a table handed to it directly cannot turn one into a game server.
    if (/^(127\.|0\.0\.0\.0$|::1?$|fe80:|169\.254\.)/i.test(host)) continue;
    const name = process.toLowerCase();
    const key = `${host}:${port}`;
    const match = configured.get(key);
    // A configured game endpoint is a candidate whatever holds it; anything else has to come
    // from a recognised title and not from a browser or a system service.
    if (!match && (NOISE_PROCESSES.has(name) || !GAME_PROCESSES.has(name))) continue;
    const entry = byKey.get(key) ?? {
      host,
      port,
      process,
      connections: 0,
      configured: Boolean(match),
      label: match?.label ?? null,
    };
    entry.connections += 1;
    byKey.set(key, entry);
  }
  return [...byKey.values()].sort(
    (a, b) => Number(b.configured) - Number(a.configured) || b.connections - a.connections,
  );
}

/**
 * How many samples were more than `thresholdMs` above the series' own median. This is the
 * spike the average hides: ten 20 ms samples and one 180 ms sample still average 35 ms, but
 * the player felt the 180 ms. Fewer than three samples make no baseline, so nothing is claimed.
 */
export function spikesOverTime(samples, { thresholdMs = 50, min = 3 } = {}) {
  const values = (samples || []).filter((sample) => Number.isFinite(sample?.ms));
  if (values.length < min) {
    return { count: 0, thresholdMs, baselineMs: null, worstMs: null, worstAt: null };
  }
  const sorted = values.map((sample) => sample.ms).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const hits = values.filter((sample) => sample.ms - median >= thresholdMs);
  const worst = hits.reduce((w, sample) => (w && w.ms >= sample.ms ? w : sample), null);
  return {
    count: hits.length,
    thresholdMs,
    baselineMs: round(median),
    worstMs: worst ? round(worst.ms) : null,
    worstAt: worst ? worst.at : null,
  };
}

/** The local adapter's discard and error counters, summed over every adapter. */
export async function readCounters({ run = runPsJson } = {}) {
  const script = `
$s = @(Get-NetAdapterStatistics -ErrorAction Stop)
[pscustomobject]@{
  receivedDiscarded = [int](($s | Measure-Object -Property ReceivedDiscardedPackets -Sum).Sum)
  outboundDiscarded = [int](($s | Measure-Object -Property OutboundDiscardedPackets -Sum).Sum)
  receivedErrors = [int](($s | Measure-Object -Property ReceivedPacketErrors -Sum).Sum)
  outboundErrors = [int](($s | Measure-Object -Property OutboundPacketErrors -Sum).Sum)
} | ConvertTo-Json -Compress`;
  const parsed = await run(script, { timeout: 15000 });
  return parsed?.data?.[0] ?? null;
}

/** What the adapter counters moved by during the watch; null when they were not readable. */
export function counterDelta(before, after) {
  if (!before || !after) return null;
  const delta = (key) =>
    Number.isFinite(before[key]) && Number.isFinite(after[key]) ? Math.max(0, after[key] - before[key]) : null;
  return {
    receivedDiscarded: delta("receivedDiscarded"),
    outboundDiscarded: delta("outboundDiscarded"),
    receivedErrors: delta("receivedErrors"),
    outboundErrors: delta("outboundErrors"),
  };
}

/**
 * One TCP handshake and one UDP query per interval, for the whole watch. The TCP handshake is
 * the network path (it does not depend on the game answering); the UDP query is the game's own
 * protocol, timed only when the service answered it.
 */
export async function watchServer(
  host,
  port,
  {
    seconds = 60,
    intervalMs = 1000,
    protocol = "echo",
    timeoutMs = 900,
    tcp = tcpPing,
    udp = probeUdp,
    counters = readCounters,
    now = () => Date.now(),
    wait = sleep,
    onSample,
    // The UI stops a watch the user started: checked between probes, so a stop never waits for
    // the whole window, and the samples taken so far are still summarised.
    shouldStop = null,
  } = {},
) {
  const target = await resolveHost(host);
  if (!target.ip) throw new Error(`Could not resolve ${host} (${target.error || "no address"}).`);
  const endpoint = { id: "live", label: host, host, port, ip: target.ip, protocol };
  const ticks = Math.max(1, Math.min(3600, Math.ceil((seconds * 1000) / Math.max(150, intervalMs))));
  const before = await counters().catch(() => null);
  const samples = [];
  let stopped = false;
  for (let i = 0; i < ticks; i++) {
    if (shouldStop?.()) {
      stopped = true;
      break;
    }
    const started = now();
    const tcpHit = await tcp(target.ip, port, timeoutMs);
    const row = await udp(endpoint, { count: 1, timeoutMs, gap: 0, full: true });
    const sample = {
      at: now(),
      tcpMs: typeof tcpHit?.ms === "number" ? tcpHit.ms : null,
      // A refused handshake is the host answering "no service on that port", not a lost
      // packet; it is kept apart so it can never be retold as loss.
      tcpState:
        typeof tcpHit?.ms === "number"
          ? "answered"
          : /ECONNREFUSED|ECONNRESET|ECONNABORTED/.test(String(tcpHit?.error || ""))
            ? "refused"
            : "silent",
      udpMs: typeof row?.avg === "number" ? row.avg : null,
      udpState: typeof row?.state === "string" ? row.state : "timeout",
    };
    samples.push(sample);
    onSample?.(sample, i);
    const spent = now() - started;
    if (i < ticks - 1 && spent < intervalMs) await wait(intervalMs - spent);
  }
  const after = await counters().catch(() => null);
  return {
    host,
    port,
    ip: target.ip,
    protocol,
    durationMs: samples.length ? samples[samples.length - 1].at - samples[0].at : 0,
    stopped,
    ...summarizeWatch(samples),
    local: counterDelta(before, after),
    samples,
  };
}

/**
 * Jitter, spikes, replies and conditional loss over a watch. Conditional loss follows the same
 * rule as a single UDP series: only probes sent after the first reply can be lost, so the
 * service taking a moment to answer is not retold as loss.
 */
export function summarizeWatch(samples = []) {
  const tcpValues = [];
  const tcpTimes = [];
  const udpValues = [];
  const udpTimes = [];
  let replied = false;
  let unanswered = 0;
  let missesAfterReply = 0;
  let closed = 0;
  for (const sample of samples) {
    if (Number.isFinite(sample.tcpMs)) {
      tcpValues.push(sample.tcpMs);
      tcpTimes.push({ at: sample.at, ms: sample.tcpMs });
    }
    const answered = sample.udpState === "answered" && Number.isFinite(sample.udpMs);
    if (answered) {
      udpValues.push(sample.udpMs);
      udpTimes.push({ at: sample.at, ms: sample.udpMs });
      replied = true;
    } else if (sample.udpState === "closed") {
      // The host answered "port closed" (an ICMP rejection): a reachable path with no game
      // service on that port, which is neither silence nor a lost probe.
      closed += 1;
    } else {
      unanswered += 1;
      if (replied) missesAfterReply += 1;
    }
  }
  const tcpRefused = samples.filter((sample) => sample.tcpState === "refused").length;
  const tcpSent = samples.length - tcpRefused;
  const tcpStats = summarize(tcpValues, Math.max(0, tcpSent - tcpValues.length), tcpSent);
  const udpStats = udpValues.length
    ? summarize(udpValues, 0, udpValues.length)
    : { avg: null, p95: null, jitter: null, min: null, max: null };
  const afterReplyBase = Math.max(0, udpValues.length - 1) + missesAfterReply;
  return {
    ticks: samples.length,
    tcp: {
      sent: tcpSent,
      probes: samples.length,
      refused: tcpRefused,
      replies: tcpValues.length,
      // Sent and never answered, with the refused ones counted apart above: the count a line
      // that has no figure names, as udp.unanswered is for the query.
      unanswered: Math.max(0, tcpSent - tcpValues.length),
      avg: tcpStats.avg,
      p95: tcpStats.p95,
      jitter: tcpStats.jitter,
      loss: tcpSent ? tcpStats.loss : null,
    },
    udp: {
      sent: samples.length,
      replies: udpValues.length,
      closed,
      unanswered,
      avg: udpStats.avg,
      p95: udpStats.p95,
      jitter: udpStats.jitter,
      loss: udpValues.length ? (afterReplyBase ? round((missesAfterReply / afterReplyBase) * 100) : 0) : null,
      missesAfterReply,
    },
    spikes: {
      tcp: spikesOverTime(tcpTimes),
      udp: spikesOverTime(udpTimes),
    },
  };
}

/** Compare the route this machine takes to each region anchor, by TCP handshake. */
export async function compareRegions(
  regions = REGION_ANCHORS,
  { count = 3, timeout = 1500, ping = tcpPing, resolve = resolveHost } = {},
) {
  const measured = [];
  for (const region of regions) {
    const target = await resolve(region.host);
    const samples = [];
    let failures = 0;
    if (target.ip) {
      for (let i = 0; i < count; i++) {
        const hit = await ping(target.ip, region.port ?? 443, timeout);
        if (typeof hit?.ms === "number") samples.push(hit.ms);
        else failures += 1;
      }
    }
    const stats = summarize(samples, target.ip ? failures : count, count);
    measured.push({
      id: region.id,
      label: region.label,
      host: region.host,
      port: region.port ?? 443,
      ip: target.ip,
      avg: stats.avg,
      p95: stats.p95,
      jitter: stats.jitter,
      loss: stats.loss,
      samples,
      error: target.ip ? null : `DNS lookup failed (${target.error})`,
    });
  }
  const ranked = [...measured].sort((a, b) => (a.avg ?? Infinity) - (b.avg ?? Infinity));
  return { regions: ranked, best: ranked[0]?.avg != null ? ranked[0] : null };
}

/** One sentence naming the closest region and what the next one costs, for every surface. */
export function regionVerdict(result) {
  const best = result?.best;
  if (!best) return "No region anchor answered, so there is no route comparison to report.";
  // By id, not identity: a caller may hand in the ranking and a separate best object.
  const others = (result.regions || []).filter((region) => region.id !== best.id && region.avg != null);
  const next = others[0];
  const gap = next ? round(next.avg - best.avg) : null;
  return `${best.label} is closest at ${best.avg} ms${next ? `; ${next.label} adds ${gap} ms` : ""}. These are route anchors in each region, not the game's own match servers.`;
}

/** Parse tracert output: per-hop address and the three probes' round trips. */
export function parseTrace(text) {
  const hops = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const match = line.match(/^\s*(\d+)\s+(.*)$/);
    if (!match) continue;
    const rest = match[2];
    const times = [];
    for (const hit of rest.matchAll(/(<?\d+(?:[.,]\d+)?)\s*ms/gi)) {
      const raw = hit[1].replace(",", ".");
      times.push(raw.startsWith("<") ? 0.5 : Number(raw));
    }
    const values = times.filter((value) => Number.isFinite(value));
    const ip = (rest.match(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/) || [])[1] || null;
    hops.push({
      hop: Number(match[1]),
      ip,
      ms: values.map((value) => round(value)),
      min: values.length ? round(Math.min(...values)) : null,
      avg: values.length ? round(values.reduce((a, b) => a + b, 0) / values.length) : null,
    });
  }
  return hops;
}

/** The hop where the path gained the most latency since the one before it. */
export function routeJump(hops) {
  let worst = null;
  for (let i = 1; i < hops.length; i++) {
    const previous = hops[i - 1];
    const current = hops[i];
    if (previous.avg == null || current.avg == null) continue;
    const addedMs = round(current.avg - previous.avg);
    if (!worst || addedMs > worst.addedMs) {
      worst = { hop: current.hop, from: previous.hop, to: current.hop, addedMs };
    }
  }
  return worst;
}

/** A real `tracert -d` run; injectable so the parser can be tested without a network. */
export function tracertOutput(host, { maxHops = 20, timeoutMs = 900 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      TRACERT,
      ["-d", "-h", String(maxHops), "-w", String(timeoutMs), host],
      { windowsHide: true, timeout: 120000, encoding: "utf8" },
      (err, stdout) => {
        if (err && !stdout) {
          reject(new Error(`tracert failed: ${String(err.message || err).trim()}`));
          return;
        }
        resolve(String(stdout || ""));
      },
    );
  });
}

/** Hops to a host, and where along the path the latency was added. */
export async function traceRoute(host, { maxHops = 20, timeoutMs = 900, run = tracertOutput } = {}) {
  const hops = parseTrace(await run(host, { maxHops, timeoutMs }));
  return { host, hops, jump: routeJump(hops), reached: hops.some((hop) => hop.ip) };
}

/* ------------------------------------------------------------------- wording */

/** Every surface says the same thing when no match server can be found. */
export const NO_GAME_TEXT =
  "No game process with an established connection was found. Windows does not show the remote peer of a UDP socket, and an unfamiliar title is not guessed at, so enter the server as host:port to monitor it anyway.";

/** The first second of a watch, before any sample exists: page, window and terminal say this. */
export const LIVE_STARTING_TEXT =
  "The watch is starting: the first handshake and UDP query are on their way.";

/** The one limit every live figure carries, in the sentence the page, window and terminal print. */
export const LIVE_CAVEAT =
  "A probe that was sent and never answered may have been dropped on the way out or on the way back; a client cannot tell which, so it is reported as unanswered, not as packet loss.";

/**
 * What the UDP half of a summary says when the query never came back. "avg — ms" would put a
 * dash where a measurement belongs, so the line names the silence and its count instead.
 */
export function udpSilenceText(udp = {}) {
  const unanswered = Number.isFinite(udp.unanswered) ? udp.unanswered : 0;
  const closed = Number.isFinite(udp.closed) ? udp.closed : 0;
  const probes = (n) => `${n} ${n === 1 ? "probe" : "probes"}`;
  const parts = [];
  if (unanswered) parts.push(`${unanswered} unanswered ${unanswered === 1 ? "probe" : "probes"}`);
  if (closed) parts.push(`${probes(closed)} closed`);
  return parts.length ? `no answer to the query, ${parts.join(", ")}` : "no answer to the query";
}

/**
 * What the TCP half of a summary says when no handshake completed. A refused handshake (the
 * host answered, no service on that port) and one that went unanswered are different facts, so
 * the summary counts them apart and the line names both, with no figure beside "ms".
 */
export function tcpSilenceText(tcp = {}) {
  const parts = [];
  if (tcp.refused) parts.push(`${tcp.refused} refused`);
  if (tcp.unanswered) parts.push(`${tcp.unanswered} unanswered`);
  return parts.length ? `no handshake completed, ${parts.join(", ")}` : "no handshake completed";
}

/** One spike series in words: how many, against which baseline, the worst and when. */
export function spikeText(series) {
  if (!series || !series.count) return "none";
  const when = Number.isFinite(series.worstAt) ? ` at ${new Date(series.worstAt).toLocaleTimeString()}` : "";
  return `${series.count} over ${series.thresholdMs} ms above the ${series.baselineMs} ms median (worst ${series.worstMs} ms${when})`;
}

/** The route in one sentence: how many hops, where it jumped, which hops stayed silent. */
export function traceJumpText(trace) {
  if (!trace?.hops?.length) return "The route produced no hops.";
  const silent = trace.hops.filter((hop) => hop.avg == null).length;
  const tail = silent ? ` ${silent} hop${silent === 1 ? "" : "s"} did not answer and carry no figure.` : "";
  if (!trace.jump) return `${trace.host}: ${trace.hops.length} hops, no hop-to-hop increase to report.${tail}`;
  return `${trace.host}: ${trace.hops.length} hops; the biggest increase is hop ${trace.jump.from} → ${trace.jump.to} (+${trace.jump.addedMs} ms).${tail}`;
}
