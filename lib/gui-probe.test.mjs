/**
 * The desktop window's probe grid, driven headlessly with a synthetic probe result.
 *
 * `PINGLAB_GUI_PROBETEST=1 powershell.exe -File PingLab.ps1` builds the real window without
 * showing it and calls the shipped `Update-Probe` with one completed reply, one challenge-only
 * exchange, one closed port and one silent endpoint. The test reads the ListView rows and the
 * summary label back from the controls: the four stages must be four different sentences, and
 * only the completed reply may carry latency and loss numbers.
 *
 * It then drives the quick/full switch the way a user does: it sets the real checkbox and runs
 * the button's handler twice. The engine probes a loopback UDP port this process keeps bound
 * but silent, so full sends ten probes and quick stops at three; the window's reply column, the
 * status line and the modes of the two answers the bridge returned all have to agree.
 *
 * The window can only be built on Windows; elsewhere the suite says so and passes.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import dgram from "node:dgram";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

if (process.platform !== "win32") {
  console.log("the GUI probe test builds a WinForms window, so it only runs on Windows");
  console.log("\nall GUI probe checks passed");
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), "pinglab-gui-probe-"));

// A loopback UDP port that is bound but never answers: quick mode stops after three probes,
// full sends all ten, so the reply column reads 0/3 or 0/10 without a game server. The socket
// stays bound in this process while the window probes it - a closed port would answer with an
// ICMP refusal, be reported as "port closed" and send all ten probes in both modes.
const silent = dgram.createSocket("udp4");
await new Promise((resolve) => silent.bind(0, "127.0.0.1", resolve));
writeFileSync(
  join(dir, "config.json"),
  JSON.stringify({
    endpoints: [
      { id: "silent", label: "Silent", host: "127.0.0.1", port: silent.address().port, kind: "game", protocol: "echo" },
    ],
  }),
);

const child = spawn(
  "powershell.exe",
  ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(ROOT, "PingLab.ps1")],
  {
    cwd: ROOT,
    env: {
      ...process.env,
      PINGLAB_DATA_DIR: dir,
      PINGLAB_PS_STUB: join(ROOT, "lib", "ps-fake.mjs"),
      PINGLAB_UPDATE_URL: "http://127.0.0.1:9/releases/latest",
      PINGLAB_GUI_PROBETEST: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  },
);

let out = "";
let err = "";
child.stdout.on("data", (b) => (out += b));
child.stderr.on("data", (b) => (err += b));

console.log("gui probe grid");

try {
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`the GUI probe self-test did not finish in 180 s\nstdout:\n${out}\nstderr:\n${err}`));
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
    .find((l) => l.startsWith("GUIPROBETEST "));
  assert.ok(line, `no GUIPROBETEST line (exit ${code})\nstdout:\n${out}\nstderr:\n${err}`);
  const resultFile = line.slice("GUIPROBETEST ".length).trim();
  assert.ok(existsSync(resultFile), `the self-test result file was not written: ${resultFile}`);
  const seen = JSON.parse(readFileSync(resultFile, "utf8"));
  assert.equal(code, 0, `the GUI probe self-test failed (exit ${code})\n${JSON.stringify(seen)}\n${err}`);

  const row = (prefix) => seen.rows.find((r) => r.text.startsWith(prefix));
  const complete = row("UDP: Complete");
  const partial = row("UDP: Partial");
  const closed = row("UDP: Closed");
  const silent = row("UDP: Silent");
  const mismatched = row("UDP: Mismatched");
  const unexpected = row("UDP: Unexpected");
  assert.ok(
    complete && partial && closed && silent && mismatched && unexpected,
    `every stage has a row: ${JSON.stringify(seen.rows)}`,
  );

  assert.deepEqual(complete.cells, ["40.0", "42.0", "1.0", "0.0%", "3/3"], "a completed reply carries its figures");
  assert.match(
    partial.text,
    /challenge answered in 12\.5 ms; follow-up never completed - not a reply/,
    "a challenge-only exchange says it is not a reply",
  );
  assert.deepEqual(partial.cells, ["-", "-", "-", "-", "0/5"], "a partial exchange carries no service figures");
  assert.match(closed.text, /port closed, path 25\.0 ms/, "a closed port keeps its path figure, labelled");
  assert.deepEqual(closed.cells, ["-", "-", "-", "-", "0/2"], "a closed port has no service figures");
  assert.match(silent.text, /no reply/, "silence is named as silence");
  assert.match(mismatched.text, /datagrams from a different address\/port, untimed/, "wrong-source traffic has its own row");
  assert.match(unexpected.text, /replied with something else, untimed/, "wrong-payload traffic has its own row");
  assert.deepEqual(mismatched.cells, ["-", "-", "-", "-", "0/4"], "wrong-source traffic carries no figures");
  assert.deepEqual(unexpected.cells, ["-", "-", "-", "-", "0/4"], "wrong-payload traffic carries no figures");
  assert.match(seen.summary, /UDP 1\/6 answered, 40\.0 ms \| 1 challenge-only/, "the summary counts the partial exchange apart");
  // The sentence the bridge builds with lib/report.mjs lands in the window unchanged: reply
  // rate, conditional loss and unanswered probes are the page's and the terminal's numbers.
  assert.match(seen.udpSentence, /50% of probes completed/, "the window shows the reply rate");
  assert.match(seen.udpSentence, /0% of replies lost/, "and the conditional loss");
  assert.match(seen.udpSentence, /10 of 20 probes produced no completed reply/, "and the unanswered probes");

  console.log("  completed    one row with latency, jitter and loss");
  console.log("  challenge    one row saying the follow-up never completed, no service figures");
  console.log("  closed       one row with the path figure only");
  console.log("  silent       one row with no reply, not loss");
  console.log("  mismatched   one row for wrong-source datagrams, no figures");
  console.log("  unexpected   one row for a wrong-payload reply, no figures");
  console.log("  udp text     reply rate, conditional loss and unanswered probes in one sentence");

  // The switch, executed: a real checkbox state and the button's handler, twice.
  const sw = seen.switch;
  assert.ok(sw, "the switch self-test ran");
  assert.equal(sw.locked, true, "the button and the UDP switch are locked while a test runs");
  assert.equal(sw.completed, true, "both runs finished");
  assert.equal(sw.full.cell, "0/10", "full mode sent all ten probes to the silent endpoint");
  assert.match(sw.full.status, /\(full UDP series\)/, "the status names the full series");
  assert.equal(sw.quick.cell, "0/3", "quick mode stopped after three silent probes");
  assert.match(sw.quick.status, /\(quick UDP series\)/, "and the second run names quick");
  assert.deepEqual(
    sw.requests,
    ["full", "quick"],
    "exactly two probe requests, each carrying the mode its run selected (the mid-run repeat started none)",
  );
  console.log("  switch       checkbox off/on through the button's handler: full sent 10, quick stopped at 3");
  console.log("  locked       a repeated invoke mid-run started no second request");
  console.log("\nall GUI probe checks passed");
} finally {
  await new Promise((resolve) => silent.close(resolve));
  for (let i = 0; i < 20; i += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}
