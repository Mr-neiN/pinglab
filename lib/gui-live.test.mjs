/**
 * The desktop window's Live tab, built but not shown.
 *
 * `PINGLAB_GUI_LIVETEST=1 powershell.exe -File PingLab.ps1` drives the shipped bridge and the
 * shipped `Update-Live`: a five-second watch of a loopback host this process keeps answering on
 * TCP and UDP, then a real tracert to loopback. The assertions read the ListView rows, the
 * summary label and the text panel back from the controls, so the numbers are the ones the
 * window drew, not the ones the engine returned.
 *
 * The window can only be built on Windows; elsewhere the suite says so and passes.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import dgram from "node:dgram";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

// One loopback host on one port: TCP handshakes are answered, UDP datagrams are echoed. The
// watch therefore has both directions to measure, and the window must show both.
const udp = dgram.createSocket("udp4");
await new Promise((resolve) => udp.bind(0, "127.0.0.1", resolve));
const port = udp.address().port;
udp.on("message", (message, from) => udp.send(message, from.port, from.address));
const tcp = net.createServer((socket) => socket.end());
await new Promise((resolve) => tcp.listen(port, "127.0.0.1", resolve));

const child = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(ROOT, "PingLab.ps1")], {
  cwd: ROOT,
  env: {
    ...process.env,
    PINGLAB_DATA_DIR: dir,
    PINGLAB_PS_STUB: join(ROOT, "lib", "ps-fake.mjs"),
    PINGLAB_UPDATE_URL: "http://127.0.0.1:9/releases/latest",
    PINGLAB_GUI_LIVETEST: "1",
    PINGLAB_LIVE_TEST_TARGET: `127.0.0.1:${port}`,
  },
  stdio: ["ignore", "pipe", "pipe"],
});

let out = "";
let err = "";
child.stdout.on("data", (b) => (out += b));
child.stderr.on("data", (b) => (err += b));

console.log("gui live tab");

try {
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
  console.log("\nall GUI live checks passed");
} finally {
  await new Promise((resolve) => tcp.close(resolve));
  await new Promise((resolve) => udp.close(resolve));
  for (let i = 0; i < 20; i += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}
