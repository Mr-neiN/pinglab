/**
 * The desktop window's Live tab, built but not shown.
 *
 * `PINGLAB_GUI_LIVETEST=1 powershell.exe -File PingLab.ps1` drives the shipped bridge and the
 * shipped `Update-Live`: a five-second watch of a loopback host this process keeps answering on
 * TCP and UDP, then a real tracert to loopback. The assertions read the ListView rows, the
 * summary label and the text panel back from the controls, so the numbers are the ones the
 * window drew, not the ones the engine returned.
 *
 * A second run points the same tab at a host that answers TCP and keeps silent on UDP: the
 * panel must say why the UDP line has no figure instead of printing a dash beside "ms".
 *
 * A third run points it at a port with nothing listening: no handshake completes, so the panel
 * must say that instead of offering a figure, and the rows must name the state they saw.
 *
 * The window can only be built on Windows; elsewhere the suite says so and passes.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import dgram from "node:dgram";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

if (process.platform !== "win32") {
  console.log("the GUI live test builds a WinForms window, so it only runs on Windows");
  console.log("\nall GUI live checks passed");
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), "pinglab-gui-live-"));

/** Close a socket or server that may never have started listening. */
function closeQuietly(socket) {
  try {
    socket.close();
  } catch {}
}

/**
 * One loopback port where TCP handshakes are answered and UDP is bound on the same port, either
 * echoing (`echo`) or staying silent. Windows reserves port ranges for Hyper-V, so a port the
 * OS hands out for UDP can refuse a TCP listener with EACCES: another port is drawn until one
 * accepts both.
 */
async function listenPair({ echo }) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const udp = dgram.createSocket("udp4");
    const tcp = net.createServer((socket) => socket.end());
    try {
      await new Promise((resolve, reject) => {
        udp.once("error", reject);
        udp.bind(0, "127.0.0.1", resolve);
      });
      const { port } = udp.address();
      await new Promise((resolve, reject) => {
        tcp.once("error", reject);
        tcp.listen(port, "127.0.0.1", resolve);
      });
      if (echo) udp.on("message", (message, from) => udp.send(message, from.port, from.address));
      return { udp, tcp, port };
    } catch {
      closeQuietly(tcp);
      closeQuietly(udp);
    }
  }
  throw new Error("no loopback port accepted both a TCP listener and a UDP socket");
}

// Both directions to measure: the window must show TCP and UDP figures.
const { udp, tcp, port } = await listenPair({ echo: true });
// The same shape with its UDP socket bound but never replying: the query stays unanswered
// while every TCP handshake still measures.
const { udp: silentUdp, tcp: silentTcp, port: silentPort } = await listenPair({ echo: false });

/** A loopback port with nothing listening: bind one, learn the number, hand it back. */
async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const picked = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return picked;
}

/**
 * Run the shipped window's self-test once against `target` and return what it reported.
 * `expect` names the shape of watch the window asserts: "figures" (default) or "no-handshake".
 */
async function runGuiLive(target, name, expect = "figures") {
  const dataDir = mkdtempSync(join(dir, `${name}-`));
  const child = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(ROOT, "PingLab.ps1")], {
    cwd: ROOT,
    env: {
      ...process.env,
      PINGLAB_DATA_DIR: dataDir,
      PINGLAB_PS_STUB: join(ROOT, "lib", "ps-fake.mjs"),
      PINGLAB_UPDATE_URL: "http://127.0.0.1:9/releases/latest",
      PINGLAB_GUI_LIVETEST: "1",
      PINGLAB_LIVE_TEST_TARGET: target,
      PINGLAB_LIVE_TEST_EXPECT: expect,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let out = "";
  let err = "";
  child.stdout.on("data", (b) => (out += b));
  child.stderr.on("data", (b) => (err += b));

  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`the GUI live self-test did not finish in 180 s\nstdout:\n${out}\nstderr:\n${err}`));
    }, 180_000);
    child.once("exit", (status) => {
      clearTimeout(timer);
      resolve(status);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });

  const line = String(out)
    .split(/\r?\n/)
    .find((l) => l.startsWith("GUILIVETEST "));
  assert.ok(line, `no GUILIVETEST line (exit ${code})\nstdout:\n${out}\nstderr:\n${err}`);
  const resultFile = line.slice("GUILIVETEST ".length).trim();
  assert.ok(existsSync(resultFile), `the self-test result file was not written: ${resultFile}`);
  const seen = JSON.parse(readFileSync(resultFile, "utf8"));
  const failed = Object.entries(seen.checks || {}).filter(([, check]) => !check.ok);
  assert.equal(code, 0, `the GUI live self-test failed\nexit ${code}\n${JSON.stringify(failed, null, 2)}\nstdout:\n${out}\nstderr:\n${err}`);
  return seen;
}

console.log("gui live tab");

try {
  const seen = await runGuiLive(`127.0.0.1:${port}`, "answered");
  assert.ok(seen.rows.length >= 2, `the grid has sample rows: ${JSON.stringify(seen.rows)}`);
  const numeric = seen.rows.filter((row) => /^\d+\.\d$/.test(row.tcp));
  assert.ok(numeric.length >= 2, `the TCP cells carry measured latency: ${JSON.stringify(seen.rows)}`);
  assert.match(seen.summary, /finished after \d+ samples/, `the summary says the watch finished: ${seen.summary}`);
  assert.match(seen.text, /TCP path: avg \d+\.\d ms \| p95 \d+\.\d ms \| jitter \d+\.\d ms/, "the panel carries the real figures");
  assert.match(seen.text, /UDP query: avg \d+\.\d ms/, "and the UDP direction");
  assert.match(seen.text, /unanswered, not as packet loss/, "and the loss caveat");
  assert.ok(seen.trace, "the route trace returned");
  assert.equal(seen.trace.host, "127.0.0.1");
  assert.ok(seen.trace.hops.length >= 1, "with at least one hop");
  assert.match(seen.text, /Route to 127\.0\.0\.1/, "the route block is in the panel");

  console.log(`  watch       ${seen.rows.length} rows, ${numeric.length} with a measured TCP figure`);
  console.log(`  summary     ${seen.summary}`);
  console.log(`  trace       ${seen.trace.hops.length} hop(s), ${seen.trace.sentence}`);

  const silent = await runGuiLive(`127.0.0.1:${silentPort}`, "silent");
  const probes = silent.text.match(/no answer to the query, (\d+) unanswered probes?/);
  assert.ok(probes, `the panel says why the UDP line has no figure: ${silent.text}`);
  assert.doesNotMatch(silent.text, /— ms/, "no dash is printed next to a unit");
  assert.match(silent.text, /TCP path: avg \d+\.\d ms/, "the measured TCP figures stay");
  console.log(`  silence     UDP query: no answer to the query, ${probes[1]} unanswered probes`);

  // Nothing listens on this port: no handshake completes, so the TCP row must say why rather
  // than print a figure, and no dash may stand where a unit would follow.
  const deadPort = await freePort();
  const refused = await runGuiLive(`127.0.0.1:${deadPort}`, "no-handshake", "no-handshake");
  assert.ok(refused.rows.length >= 2, `the grid has sample rows: ${JSON.stringify(refused.rows)}`);
  assert.match(refused.text, /TCP path: no handshake completed, \d+ refused/, `the panel names the refused handshakes: ${refused.text}`);
  assert.doesNotMatch(refused.text, /— ms/, "no dash is printed next to a unit");
  assert.ok(refused.rows.every((row) => !/^\d+\.\d$/.test(row.tcp)), `no row invents a figure: ${JSON.stringify(refused.rows)}`);
  assert.ok(refused.rows.every((row) => row.tcp === "refused"), `the rows name the state they saw: ${JSON.stringify(refused.rows)}`);
  console.log(`  no tcp      ${refused.text.match(/TCP path: [^\r\n]+/)[0]}`);
  console.log("\nall GUI live checks passed");
} finally {
  await new Promise((resolve) => tcp.close(resolve));
  await new Promise((resolve) => udp.close(resolve));
  await new Promise((resolve) => silentTcp.close(resolve));
  await new Promise((resolve) => silentUdp.close(resolve));
  for (let i = 0; i < 20; i += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}
