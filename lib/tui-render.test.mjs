/**
 * The terminal app was split into views (lib/tui-views.mjs), the GUI bridge
 * (lib/gui-bridge.mjs) and the shell in pinglab.mjs. `--once` draws the opening frame through
 * the same render() the interactive session uses, so it is the cheapest proof that the split
 * did not break the wiring: state is read, the views are built, and the footer is drawn.
 *
 * It also proves the quick/full UDP switch is a working control and not only a key in the
 * source: PINGLAB_TUI_KEYS feeds characters through the same handleKey() the raw TTY loop
 * calls, and KEYSTATE reports what the key changed (the chosen series, the series the run
 * measured, the one the database recorded) plus the two lines the user reads it from. A real
 * `--probe` against a loopback UDP port this process keeps bound but silent then shows the
 * series in the result itself: full sends ten probes, quick stops after three.
 *
 * The fake Windows answers the state reads; the update check points at a closed loopback port
 * so the test never waits for GitHub.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import dgram from "node:dgram";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "pinglab-tui-"));

// A loopback UDP port that is bound but never answers, so an echo probe times out: quick mode
// stops after three such probes and full sends all ten. The socket stays bound here while the
// child probes it; a closed port would answer with an ICMP refusal ("port closed"), which is
// not the silence this switch is about.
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

const baseEnv = {
  ...process.env,
  PINGLAB_DATA_DIR: dir,
  PINGLAB_UPDATE_URL: "http://127.0.0.1:9/releases/latest",
  PINGLAB_PS_STUB: join(ROOT, "lib", "ps-fake.mjs"),
  PINGLAB_PS_SCENARIO: JSON.stringify({
    elevatedUser: false,
    machines: { WLAN: {} },
    wlan: { wifi: true, joined: "HomeNet", profiles: ["HomeNet"] },
  }),
};

const plain = (out) => out.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");

function run(args, extraEnv = {}) {
  return plain(
    execFileSync(process.execPath, [join(ROOT, "pinglab.mjs"), ...args], {
      cwd: ROOT,
      env: { ...baseEnv, ...extraEnv },
      encoding: "utf8",
      timeout: 120_000,
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
}

/** The state the fed keys left behind, from the line the app prints for the test. */
function state(out) {
  const line = out
    .split(/\r?\n/)
    .find((l) => l.startsWith("KEYSTATE "));
  assert.ok(line, `no KEYSTATE line:\n${out.slice(-600)}`);
  return JSON.parse(line.slice("KEYSTATE ".length));
}

try {
  console.log("\ntui render");

  // The opening frame: still the cheapest proof that the split did not break the wiring, and
  // now also that the persistent key line names the series that is actually selected.
  const opening = run(["--once"]);
  assert.match(opening, /PingLab v\d+\.\d+\.\d+ · network doctor/, "the title line is drawn");
  assert.match(opening, /Overview/, "the dashboard view is selected");
  assert.match(opening, /Connection/, "the connection box is drawn");
  assert.match(opening, /p probe · b bloat/, "the footer is drawn");
  assert.match(opening, /u udp quick/, "the footer names the default quick UDP series");
  assert.doesNotMatch(opening, /PingLab failed/, "the shell did not fall back to its error line");

  // `u` through handleKey, the function the raw TTY loop calls.
  const toFull = state(run(["--once"], { PINGLAB_TUI_KEYS: "u" }));
  assert.equal(toFull.udpMode, "full", "u switched the series to full");
  assert.match(toFull.nav, /u udp full/, "the persistent footer names full after the key");
  assert.match(toFull.message ?? "", /UDP series: full/, "the confirmation names full");
  assert.match(toFull.footer, /UDP series: full/, "and the footer line carries it");

  // Twice returns to quick: the key is a switch, not a one-way flag.
  const backToQuick = state(run(["--once"], { PINGLAB_TUI_KEYS: "uu" }));
  assert.equal(backToQuick.udpMode, "quick", "a second u switched back to quick");
  assert.match(backToQuick.nav, /u udp quick/, "the footer follows the state back to quick");
  assert.match(backToQuick.message ?? "", /UDP series: quick/, "the confirmation names quick");

  // The help line reports the state that is in effect, not a fixed label.
  const help = state(run(["--once"], { PINGLAB_TUI_KEYS: "u?" }));
  assert.match(help.message ?? "", /u quick\/full UDP \(now full\)/, "the help names the current series");

  // The CLI flag reaches the probe itself: full sends all ten probes to a silent endpoint.
  const flagged = run(["--probe", "--udp-mode", "full"]);
  assert.match(flagged, /UDP series: full/, "the probe view names the full series");
  assert.match(flagged, /0\/10 probes completed/, "full sent ten probes to the silent endpoint");

  // And the key, not just the flag: `u` then a real probe, with the run's series written down.
  const keyedText = run(["--probe"], { PINGLAB_TUI_KEYS: "u" });
  assert.match(keyedText, /0\/10 probes completed/, "the keyed run sent the full series");
  const keyed = state(keyedText);
  assert.equal(keyed.udpMode, "full", "the key left the selection on full");
  assert.equal(keyed.probeMode, "full", "the run that followed measured full");
  assert.equal(keyed.savedMode, "full", "and the stored run records full");
  assert.match(keyed.nav, /u udp full/, "the footer still names full afterwards");
  assert.match(keyed.footer, /\(full UDP series\)/, "the completion sentence names the series");

  // The live view's F key, without elevation: the engine's sentence, and nothing started. This
  // is the terminal's own entry into the UDP capture, fed through handleKey like a real key.
  const finder = state(run(["--once"], { PINGLAB_TUI_KEYS: "lF", PINGLAB_ELEVATION: "refuse" }));
  assert.equal(finder.view, "live", "l opens the live view");
  assert.equal(finder.live.reason, "refused", "F asked for the capture and the engine refused it");
  assert.equal(finder.live.running, false, "no watch was started by a refused capture");
  assert.match(finder.message ?? "", /administrator rights/, "the terminal prints the documented sentence");

  console.log("  --once       title, overview, connection box and footer drawn");
  console.log("  F            live view: the refused capture is reported in the engine's sentence");
  console.log("  u            quick -> full through handleKey; footer, message and nav follow");
  console.log("  uu           full -> quick again");
  console.log("  ?            the help line names the series in effect");
  console.log("  --udp-mode   full reaches the probe: 0/10 probes on a silent endpoint");
  console.log("  stored       u + probe: ui.probe and the saved run both carry full");
  console.log("\nall tui render checks passed");
} finally {
  await new Promise((resolve) => silent.close(resolve));
  rmSync(dir, { recursive: true, force: true });
}
