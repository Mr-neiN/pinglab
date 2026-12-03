/**
 * The live session the terminal, the desktop window and the page share.
 *
 * The watch is proven against a real loopback server that answers TCP and echoes UDP on the
 * same port, so the samples come from the shipped probes. Stop, the no-game answer, the pinned
 * server, the region comparison and the route trace use injected runners where the point is
 * the state machine and the sentence, not the network.
 */
import assert from "node:assert/strict";
import dgram from "node:dgram";
import net from "node:net";

import { NO_GAME_TEXT } from "./live.mjs";
import { createLiveSession } from "./live-session.mjs";

const log = [];

const counters = async () => ({
  receivedDiscarded: 0,
  outboundDiscarded: 0,
  receivedErrors: 0,
  outboundErrors: 0,
});

/* A loopback host that answers a TCP handshake and echoes UDP on the same port. */
const udp = dgram.createSocket("udp4");
await new Promise((resolve) => udp.bind(0, "127.0.0.1", resolve));
const port = udp.address().port;
udp.on("message", (message, from) => udp.send(message, from.port, from.address));
const tcp = net.createServer((socket) => socket.end());
await new Promise((resolve) => tcp.listen(port, "127.0.0.1", resolve));

try {
  /* 1. A real watch: per-sample rows, a summary, a message, and it ends by itself. */
  {
    const session = createLiveSession({ counters });
    const started = await session.start({ host: "127.0.0.1", port, seconds: 1.2, intervalMs: 200 });
    assert.equal(started.ok, true, "the watch starts against the pinned server");
    assert.equal(started.status.running, true, "and reports itself running");
    assert.match(started.status.starting, /The watch is starting/, "the first second carries the shared sentence");
    const done = await session.wait();
    assert.equal(done.running, false, "a 1.2 s watch ends by itself");
    assert.ok(done.ticks >= 5, `it took samples (${done.ticks})`);
    assert.equal(done.summary.tcp.replies, done.ticks, "every real handshake completed");
    assert.equal(done.summary.udp.replies, done.ticks, "every real echo came back");
    assert.equal(done.summary.udp.unanswered, 0, "so nothing is unanswered");
    assert.ok(done.summary.tcp.avg > 0, "and a real latency was measured");
    assert.equal(done.samples.length, done.ticks, "the status carries the sample rows");
    assert.ok(done.local, "the adapter counters were read around the watch");
    assert.match(done.message, /watched for .* sample/, "the message says what was measured");
    log.push(`watch       ${done.ticks} real samples, tcp ${done.summary.tcp.avg} ms, udp ${done.summary.udp.avg} ms`);
  }

  /* 1b. A query nobody answers: no average exists, so the status carries the sentence that
   * replaces "avg — ms" on every surface instead of a dash. */
  {
    const silent = dgram.createSocket("udp4");
    await new Promise((resolve) => silent.bind(0, "127.0.0.1", resolve));
    const silentPort = silent.address().port;
    const silentTcp = net.createServer((socket) => socket.end());
    await new Promise((resolve) => silentTcp.listen(silentPort, "127.0.0.1", resolve));
    try {
      const session = createLiveSession({ counters });
      await session.start({ host: "127.0.0.1", port: silentPort, seconds: 5, intervalMs: 300 });
      const done = await session.wait();
      assert.equal(done.summary.udp.replies, 0, "the bound socket answered nothing");
      assert.ok(done.summary.udp.unanswered >= 2, `the queries stayed unanswered (${done.summary.udp.unanswered})`);
      assert.equal(done.summary.udp.avg, null, "so there is no average to print");
      assert.match(done.udpSilence, /^no answer to the query, \d+ unanswered probes$/, "the status carries the sentence");
      assert.doesNotMatch(done.udpSilence, /ms|—/, "with no figure and no dash in it");
      log.push(`silence     ${done.summary.udp.unanswered} unanswered: "${done.udpSilence}"`);
    } finally {
      await new Promise((r) => silentTcp.close(r));
      await new Promise((r) => silent.close(r));
    }
  }

  /* 2. Stop keeps what was measured instead of throwing the window away. */
  {
    const session = createLiveSession({ counters });
    await session.start({ host: "127.0.0.1", port, seconds: 600, intervalMs: 200 });
    const deadline = Date.now() + 5000;
    while (session.status().ticks < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    const asked = await session.stop();
    assert.equal(asked.stopped, true, "stop reaches the running watch");
    assert.equal(asked.status.stopping, true, "and the status says it is stopping");
    const done = await session.wait();
    assert.equal(done.running, false, "the loop ends");
    assert.equal(done.stopped, true, "and is marked as stopped rather than finished");
    assert.ok(done.ticks >= 2, "the samples taken before the stop remain");
    assert.ok(done.ticks < 50, `it did not run the whole 600 s (${done.ticks} samples)`);
    assert.match(done.message, /^Stopped after \d+ sample/, "the message says it was stopped");
    assert.equal((await session.stop()).stopped, false, "stopping again is a no-op, not an error");
    log.push(`stop        ${done.ticks} samples kept; a second stop is a no-op`);
  }

  /* 3. No game: the honest sentence, no watch, nothing running. */
  {
    const session = createLiveSession({ detect: async () => [] });
    const started = await session.start({ seconds: 30 });
    assert.equal(started.ok, false, "no detected server means no watch");
    assert.equal(started.reason, "no-game", "the reason is named");
    assert.equal(started.message, NO_GAME_TEXT, "with the shared no-game sentence");
    assert.equal(started.status.running, false, "and nothing is left running");
    log.push("no game     refusal carries the shared sentence, nothing starts");
  }

  /* 4. The endpoint list may be async (the server re-reads config.json), and detect gets it. */
  {
    let seen = null;
    const session = createLiveSession({
      endpoints: async () => [
        { id: "g", host: "203.0.113.4", port: 27015, kind: "game" },
        { id: "d", host: "1.1.1.1", port: 53, kind: "dns" },
      ],
      detect: async ({ endpoints }) => {
        seen = endpoints;
        return [{ host: "203.0.113.4", port: 27015, process: "cs2", connections: 1, configured: true }];
      },
    });
    const began = await session.start({ seconds: 5 });
    assert.equal(began.ok, true, "an async endpoint source is supported");
    assert.equal(seen.length, 1, "detect receives only the game endpoints");
    assert.equal(seen[0].id, "g");
    await session.stop();
    await session.wait();
    log.push("endpoints   an async source is awaited and filtered to game endpoints");
  }

  /* 5. A bad pinned target is refused before anything is probed. */
  {
    const session = createLiveSession({ detect: async () => assert.fail("detect must not run for a pin") });
    const bad = await session.start({ host: "203.0.113.9", port: 0, seconds: 30 });
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, "bad-target");
    assert.match(bad.message, /port from 1 to 65535/);
    const pinned = await session.start({ host: "203.0.113.9", port: 27015, seconds: 5 });
    assert.equal(pinned.ok, true, "a pinned host:port does not consult the process table");
    await session.stop();
    await session.wait();
    log.push("pin         host:port is accepted without detection; port 0 is refused");
  }

  /* 5. A connection table that cannot be read is reported, not shown as \"no game\". */
  {
    const session = createLiveSession({
      detect: async () => {
        throw new Error("Get-NetTCPConnection is not available");
      },
    });
    const failed = await session.start({ seconds: 30 });
    assert.equal(failed.reason, "detect-failed");
    assert.match(failed.message, /could not be read/);
    assert.match(failed.message, /host:port/);
    log.push("detect      an unreadable table says so, with the manual fallback");
  }

  /* 6. Region comparison: the session keeps the ranking and the verdict for every surface. */
  {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const described = {
      regions: [
        { id: "eu", label: "EU central", host: "eu.example", avg: 24, p95: 30, jitter: 2, loss: 0 },
        { id: "us", label: "US east", host: "us.example", avg: 96, p95: 110, jitter: 3, loss: 0 },
      ],
      best: { id: "eu", label: "EU central", host: "eu.example", avg: 24 },
    };
    const session = createLiveSession({
      regions: async () => {
        await gate;
        return described;
      },
    });
    const first = session.runRegions();
    const second = await session.runRegions();
    assert.equal(second.busy, true, "a second press while one runs is refused, not queued");
    release();
    const answer = await first;
    assert.equal(answer.ok, true);
    assert.match(answer.regions.verdict, /EU central is closest at 24 ms; US east adds 72 ms/);
    assert.match(answer.regions.verdict, /route anchors in each region, not the game's own match servers/);
    assert.equal(session.status().regions.best.id, "eu", "the ranking stays available to the UI");
    log.push("regions     ranking kept; a second press while running is refused");
  }

  /* 7. Route trace: the watched server is the default target, and the sentence names the jump. */
  {
    const hops = [
      { hop: 1, ip: "10.0.0.1", ms: [1], avg: 1 },
      { hop: 2, ip: null, ms: [], avg: null },
      { hop: 3, ip: "172.19.1.1", ms: [38], avg: 38 },
      { hop: 4, ip: "172.17.1.1", ms: [56], avg: 56 },
    ];
    const asked = [];
    const session = createLiveSession({
      trace: async (host) => {
        asked.push(host);
        return { host, hops, jump: { hop: 4, from: 3, to: 4, addedMs: 18 }, reached: true };
      },
      counters,
    });
    await session.start({ host: "203.0.113.9", port: 27015, seconds: 600, intervalMs: 500 });
    const traced = await session.runTrace();
    await session.stop();
    await session.wait();
    assert.deepEqual(asked, ["203.0.113.9"], "the watched server is traced by default");
    assert.match(traced.message, /biggest increase is hop 3 → 4 \(\+18 ms\)/);
    assert.match(traced.message, /1 hop did not answer and carry no figure/);
    assert.equal(session.status().trace.jump.addedMs, 18, "the trace stays available to the UI");
    const bogus = await session.runTrace("not a host!");
    assert.equal(bogus.ok, false, "a malformed host is refused before tracert");
    log.push("trace       default target is the watched server; silent hop named; bad host refused");
  }
} finally {
  await new Promise((resolve) => tcp.close(resolve));
  await new Promise((resolve) => udp.close(resolve));
}

console.log("\nlive session");
for (const line of log) console.log(`  ${line}`);
console.log("\nall live session checks passed");
