/**
 * Finding the server of a UDP-only match.
 *
 * The capture itself needs an administrator prompt, which no test can click, so `run` is
 * injected: the script text, the parse, the ranking and all four answers are checked here, and
 * the shape of the capture answer matches the one the real script assigns (measured on this
 * machine: event 42 of Microsoft-Windows-Kernel-Network, with the ports byte-swapped).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  MIN_DATAGRAMS,
  UDP_CAPTURE_CANCELLED,
  UDP_CAPTURE_EMPTY,
  UDP_CAPTURE_NEEDS_ADMIN,
  UDP_CAPTURE_REFUSED,
  udpCaptureScript,
  udpServers,
  parseUdpPeers,
  rankUdpPeers,
} from "./live-udp.mjs";
import { createLiveSession } from "./live-session.mjs";

console.log("udp capture");

/* 1. The script asks for the provider Windows exposes UDP peers through, for a bounded time. */
{
  const script = udpCaptureScript(10);
  assert.match(script, /Microsoft-Windows-Kernel-Network/, "the kernel network provider is named");
  assert.match(script, /logman create trace/, "the trace is started with logman");
  assert.match(script, /Start-Sleep -Seconds 10/, "the window is the one that was asked for");
  assert.match(script, /logman stop/, "and the trace is always stopped");
  assert.match(script, /-band 255/, "the byte-swapped port is turned back (53 arrived as 13568)");
  assert.equal(udpCaptureScript(999).includes("Start-Sleep -Seconds 30"), true, "the window is bounded");
  console.log("  script      kernel network provider, 10 s window, port bytes swapped back");
}

/* 2. A parse keeps public IPv4 peers with a real port, and drops anything else. */
{
  const peers = parseUdpPeers({
    ok: true,
    peers: [
      { host: "203.0.113.9", port: 27015, process: "cs2", datagrams: 430 },
      { host: "127.0.0.1", port: 27015, process: "cs2", datagrams: 9 },
      { host: "not-an-ip", port: 27015, process: "cs2", datagrams: 9 },
      { host: "203.0.113.9", port: 0, process: "cs2", datagrams: 9 },
      { host: "2001:db8::1", port: 27015, process: "cs2", datagrams: 9 },
    ],
  });
  assert.equal(peers.length, 1, `one public IPv4 peer: ${JSON.stringify(peers)}`);
  assert.equal(peers[0].port, 27015);
  assert.equal(peers[0].datagrams, 430);
  console.log("  parse       one public IPv4 peer kept; loopback, IPv6, bad host and port 0 dropped");
}

/* 3. Only a game's stream is a match: a known title, and more than a lookup's worth of sends. */
{
  const ranked = rankUdpPeers([
    { host: "203.0.113.9", port: 27015, process: "cs2", datagrams: 120 },
    { host: "203.0.113.10", port: 27016, process: "CS2", datagrams: 400 },
    { host: "203.0.113.11", port: 53, process: "cs2", datagrams: 2 },
    { host: "203.0.113.12", port: 443, process: "chrome", datagrams: 900 },
    { host: "203.0.113.13", port: 51820, process: "wireguard", datagrams: 800 },
  ]);
  assert.equal(ranked.length, 2, `two game streams: ${JSON.stringify(ranked)}`);
  assert.equal(ranked[0].host, "203.0.113.10", "most datagrams first, and the name matches case-insensitively");
  assert.equal(ranked[0].connections, 400, "the datagram count becomes the connection count the watch names");
  assert.equal(ranked[0].ip, "203.0.113.10", "the flow's address is the one the watch and counters use");
  assert.equal(ranked[0].unverified, undefined, "a captured flow is not labelled unverified");
  assert.ok(ranked.every((peer) => peer.port !== 53), `a lookup is not a match server (min ${MIN_DATAGRAMS})`);
  console.log("  rank        game streams only, lookups and browsers dropped, most datagrams first");
}

/* 4. A closed prompt and an empty capture are different answers, each with its own sentence. */
{
  const cancelled = await udpServers({ run: async () => ({ ok: false, cancelled: true }) });
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.reason, "cancelled");
  assert.equal(cancelled.message, UDP_CAPTURE_CANCELLED, "the sentence says the prompt was closed");
  assert.match(UDP_CAPTURE_NEEDS_ADMIN, /administrator rights/, "and the surfaces can say why a prompt appears");

  const refused = await udpServers({ run: async () => ({ ok: false, cancelled: false }) });
  assert.equal(refused.reason, "refused");
  assert.match(refused.message, /host:port/, "a refusal offers the way that needs no prompt");

  // The script's own access-denied answer (measured: exit -2147024891 without rights) is the
  // same refusal, not a raw HRESULT on screen.
  const denied = await udpServers({
    run: async () => ({ ok: true, data: { ok: false, message: "logman could not start the trace (exit -2147024891)" } }),
  });
  assert.equal(denied.reason, "refused");
  assert.equal(denied.message, UDP_CAPTURE_REFUSED, "an access-denied trace reads as a refusal");

  const empty = await udpServers({
    run: async () => ({ ok: true, data: { ok: true, seconds: 10, peers: [{ host: "203.0.113.9", port: 443, process: "chrome", datagrams: 900 }] } }),
  });
  assert.equal(empty.ok, false);
  assert.equal(empty.reason, "no-udp");
  assert.equal(empty.message, UDP_CAPTURE_EMPTY, "a capture with nothing from a game says so");
  console.log("  answers     cancelled, refused and empty each carry their own sentence");
}

/* 5. A capture with a game stream answers with that peer, ranked. */
{
  const found = await udpServers({
    run: async () => ({
      ok: true,
      data: {
        ok: true,
        seconds: 10,
        peers: [
          { host: "203.0.113.20", port: 27015, process: "cs2", datagrams: 64 },
          { host: "203.0.113.21", port: 27015, process: "cs2", datagrams: 512 },
        ],
      },
    }),
  });
  assert.equal(found.ok, true);
  assert.equal(found.seconds, 10);
  assert.equal(found.peers[0].host, "203.0.113.21", "the stream with the most datagrams is the target");
  console.log("  found       the busiest game stream becomes the target");
}

/* 6. The session uses the capture only when asked, and then watches the peer it named. */
{
  const watched = [];
  const session = createLiveSession({
    detect: async () => [],
    udp: async () => ({
      ok: true,
      seconds: 10,
      peers: [{ host: "203.0.113.9", port: 27015, process: "cs2", connections: 430, datagrams: 430, configured: false, label: null }],
    }),
    watch: async (host, port, { onSample }) => {
      watched.push(`${host}:${port}`);
      onSample?.({ at: 1, tcpMs: 1.2, tcpState: "answered", udpMs: 1.1, udpState: "answered" });
      return { host, port, stopped: false };
    },
    counters: async () => null,
  });

  const started = await session.start({ findUdp: true, seconds: 5, intervalMs: 200 });
  assert.equal(started.ok, true, JSON.stringify(started.message));
  assert.equal(started.target.host, "203.0.113.9", "the captured peer is watched");
  assert.equal(started.target.port, 27015);
  assert.equal(started.target.process, "cs2", "and its process is named");
  await session.wait();
  assert.deepEqual(watched, ["203.0.113.9:27015"], "the watch measured the captured server, not something else");
  assert.equal(session.status().ticks, 1);
  console.log("  session     asked for: capture ran, the peer was watched");

  const plain = createLiveSession({ detect: async () => [], udp: async () => assert.fail("no capture without a request") });
  const refusedPlain = await plain.start({ seconds: 5 });
  assert.equal(refusedPlain.reason, "no-game", "a plain start keeps the old answer");
  await plain.wait();
  console.log("  session     not asked for: no capture, the same no-game sentence as before");
}

/* 7. The CLI's --udp flag, without elevation: the documented sentence, promptly, and the
 * machine as clean as it was. This is the real path, not an injected one. */
{
  const root = fileURLToPath(new URL("..", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "pinglab-udp-cli-"));
  const before = Date.now();
  let out = "";
  let code = 0;
  try {
    out = execFileSync(process.execPath, [join(root, "pinglab.mjs"), "--live", "5", "--udp"], {
      cwd: root,
      env: { ...process.env, PINGLAB_DATA_DIR: dir, PINGLAB_ELEVATION: "refuse" },
      encoding: "utf8",
      timeout: 60_000,
    });
  } catch (error) {
    code = error.status ?? 1;
    out = `${error.stdout || ""}${error.stderr || ""}`;
  }
  const spent = Date.now() - before;
  assert.equal(code, 0, `the CLI exits cleanly:\n${out.slice(-600)}`);
  assert.match(out, /administrator rights/, `the CLI prints the documented sentence:\n${out.slice(-600)}`);
  assert.ok(spent < 30_000, `it returns promptly (${spent} ms)`);
  const sessions = execFileSync("logman", ["query", "-ets"], { encoding: "utf8" });
  assert.doesNotMatch(sessions, /PingLabUdpWatch/, "no capture session is left behind");
  const files = readdirSync(tmpdir()).filter((name) => name.startsWith("pinglab-udp-") && name.endsWith(".etl"));
  assert.deepEqual(files, [], `no capture file is left behind: ${files.join(", ")}`);
  rmSync(dir, { recursive: true, force: true });
  console.log(`  cli         --live --udp without elevation: sentence in ${spent} ms, no trace, no temp file`);
}

console.log("\nall UDP capture checks passed");
