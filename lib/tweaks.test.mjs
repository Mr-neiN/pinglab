/**
 * The apply / revert table, driven on a fake Windows.
 *
 * Every outcome a user can meet is pinned here without a UAC prompt:
 *   applied            - the restore point is written before the elevated call, and kept
 *   already in place   - success with no elevation and no second restore point
 *   unavailable        - refused with a reason, nothing written, no prompt
 *   refused            - the prompt or a policy refused it: nothing written, point discarded
 *   failed after a write - the point is kept, because a partial change still needs it
 *   denial words        - text alone never discards a point after execution started
 *   reverted           - the inverse comes from the recorded values, then the point goes
 *
 * The fake is lib/ps-fake.mjs, loaded through PINGLAB_PS_STUB (see lib/ps.mjs). It answers
 * the real scripts by matching what they ask for and logs every call, so "no elevation was
 * requested" is asserted, not assumed.
 *
 * Nothing here touches this machine: the working directory is a throwaway folder, so
 * data/backups.json is the temp one, and no PowerShell process is started at all.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "pinglab-tweaks-"));
const logFile = join(dir, "ps-calls.ndjson");
// PingLab writes its restore points to a per-user folder unless this names one; the whole
// suite must stay inside the throwaway directory, so it does.
process.env.PINGLAB_DATA_DIR = join(dir, "data");
process.env.PINGLAB_PS_STUB = join(ROOT, "lib", "ps-fake.mjs");
process.env.PINGLAB_PS_LOG = logFile;
delete process.env.PINGLAB_ELEVATION; // the cancel/refuse stubs would pre-empt the fake

const tw = await import("../lib/tweaks.mjs");
const { actionSpec, elevationText } = tw;
const BACKUP_FILE = join(dir, "data", "backups.json");
const EMPTY_BACKUPS = { dns: {}, planPower: {}, nicPower: {}, nagle: {}, adapterTuning: {}, wifiOrder: {}, history: [] };

/* ------------------------------------------------------------------ harness */

const resetLog = () => writeFileSync(logFile, "", "utf8");
const calls = () =>
  readFileSync(logFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
const elevatedCalls = () => calls().filter((c) => c.kind === "elevated");
const lastElevatedScript = () => elevatedCalls().at(-1)?.script || "";

const clearBackups = () => {
  rmSync(BACKUP_FILE, { force: true });
  tw.writeBackups(structuredClone(EMPTY_BACKUPS));
};

const seed = (sections) => {
  clearBackups();
  const b = tw.readBackups();
  Object.assign(b, sections);
  tw.writeBackups(b);
};

/** The machine a case needs: one adapter, a WLAN list, and whose DNS servers are known. */
function machineFor(alias, spec = {}, extra = {}) {
  return {
    elevatedUser: false,
    machines: { [alias]: spec },
    wlan: {
      wifi: true,
      joined: "HomeNet",
      profiles: ["Neighbour", "HomeNet"],
      profilesAfter: ["HomeNet", "Neighbour"],
      ...(spec.wlan || {}),
    },
    ...extra,
  };
}

async function act(alias, scenario, action, opts) {
  process.env.PINGLAB_PS_SCENARIO = JSON.stringify(scenario);
  resetLog();
  return tw.runTweakAction(alias, action, opts);
}

const expectOk = (res) => assert.equal(res.ok, true, `expected success, got: ${res.data?.message || res.error}`);
const expectFail = (res, pattern) => {
  assert.equal(res.ok, false, "expected a failure");
  assert.match(String(res.data?.message || res.error || ""), pattern);
};
const expectElevations = (n) =>
  assert.equal(elevatedCalls().length, n, `expected ${n} elevation prompt(s), saw ${elevatedCalls().length}`);

/* -------------------------------------------------------------------- cases */

const cases = [
  {
    name: "plan-power-off: writes the restore point first, then the elevated 0/0",
    run: () => act("planApply", machineFor("planApply", { power: { planAc: 1, planDc: 2 } }), "plan-power-off"),
    check: (res) => {
      expectOk(res);
      assert.equal(res.executionState, "completed", "a returned success is explicitly complete");
      expectElevations(1);
      assert.match(lastElevatedScript(), /powercfg \/setacvalueindex \$scheme \$sub \$setting 0/);
      assert.match(lastElevatedScript(), /powercfg \/setdcvalueindex \$scheme \$sub \$setting 0/);
      assert.match(lastElevatedScript(), /\$scheme = 'SCHEME-1'/, "the plan the values belong to is written explicitly");
      const b = tw.readBackups();
      assert.deepEqual({ ac: b.planPower["scheme-1"].ac, dc: b.planPower["scheme-1"].dc }, { ac: 1, dc: 2 });
      assert.equal(b.planPower["scheme-1"].scheme, "SCHEME-1", "the restore point is keyed by the scheme, not the adapter");
      assert.equal(b.history[0].action, "plan-power-off");
      assert.equal(res.elevation.needed, true, "a standard account must be told the prompt is coming");
      assert.equal(res.elevation.command, "node pinglab.mjs --apply plan");
    },
  },
  {
    name: "plan-power-off again: already at maximum, no prompt, original point untouched",
    seed: { planPower: { "scheme-1": { scheme: "SCHEME-1", ac: 1, dc: 2, at: "2026-01-01T00:00:00.000Z" } } },
    run: () => act("planAlready", machineFor("planAlready", { power: { planAc: 0, planDc: 0 } }), "plan-power-off"),
    check: (res) => {
      expectOk(res);
      assert.match(res.data.message, /already at maximum performance/);
      expectElevations(0);
      const b = tw.readBackups();
      assert.equal(b.planPower["scheme-1"].ac, 1, "a no-op must not record 0/0 as the original");
      assert.equal(b.history.length, 0, "a no-op is not history");
    },
  },
  {
    name: "plan-power-on with nothing recorded: refused, no prompt",
    run: () => act("planRevertMissing", machineFor("planRevertMissing"), "plan-power-on"),
    check: (res) => {
      expectFail(res, /Nothing recorded to restore for wireless power saving/);
      expectElevations(0);
      assert.deepEqual(tw.readBackups().planPower, {});
    },
  },
  {
    name: "plan-power-on: restores the recorded AC/DC values and drops the point",
    seed: { planPower: { "scheme-1": { scheme: "SCHEME-1", ac: 1, dc: 2, acSource: "user", dcSource: "user" } } },
    run: () => act("planRevert", machineFor("planRevert", { power: { planAc: 0, planDc: 0 } }), "plan-power-on"),
    check: (res) => {
      expectOk(res);
      expectElevations(1);
      assert.match(lastElevatedScript(), /\$scheme = 'SCHEME-1'/, "restore writes the recorded scheme");
      assert.match(lastElevatedScript(), /powercfg \/setacvalueindex \$scheme \$sub \$setting 1/);
      assert.match(lastElevatedScript(), /powercfg \/setdcvalueindex \$scheme \$sub \$setting 2/);
      const b = tw.readBackups();
      assert.deepEqual(b.planPower, {}, "the point is dropped only after the write is reported");
      assert.equal(b.history[0].action, "plan-power-on");
    },
  },
  {
    name: "plan-power-off with the prompt closed: one sentence, point discarded",
    run: () => act("planCancel", machineFor("planCancel", { power: { planAc: 1, planDc: 2 }, elevated: { mode: "cancel" } }), "plan-power-off"),
    check: (res) => {
      expectFail(res, /administrator prompt was closed/);
      assert.equal(res.cancelled, true);
      assert.equal(res.executionState, "cancelled", "the prompt never connected, so nothing ran");
      assert.equal(res.needsAdmin, true);
      expectElevations(1);
      assert.equal(
        res.data.message,
        elevationText(actionSpec("plan-power-off"), { cancelled: true }),
        "the TUI, GUI and web all print this exact sentence",
      );
      assert.deepEqual(tw.readBackups().planPower, {}, "a prompt that never ran leaves no restore point");
    },
  },
  {
    name: "plan-power-off refused by policy: nothing written, point discarded",
    run: () =>
      act(
        "planDenied",
        machineFor("planDenied", {
          power: { planAc: 1, planDc: 2 },
          elevated: { mode: "fail", error: "Access is denied", executionState: "not_started" },
        }),
        "plan-power-off",
      ),
    check: (res) => {
      expectFail(res, /needs administrator rights/);
      assert.match(res.data.message, /nothing was written/);
      assert.equal(res.executionState, "not_started", "the elevated side never ran");
      assert.equal(res.needsAdmin, true);
      assert.deepEqual(tw.readBackups().planPower, {}, "a proven no-write refusal discards the point");
    },
  },
  {
    name: "plan-power-off failing after the write: the point is kept",
    run: () =>
      act(
        "planFail",
        machineFor("planFail", {
          power: { planAc: 1, planDc: 2 },
          elevated: {
            mode: "fail",
            error: "Power plan did not take the new value (AC=1 DC=2)",
            executionState: "failed_after_write",
          },
        }),
        "plan-power-off",
      ),
    check: (res) => {
      expectFail(res, /did not take the new value/);
      assert.equal(res.executionState, "failed_after_write");
      assert.notEqual(res.needsAdmin, true, "a driver failure is not an elevation problem");
      const b = tw.readBackups();
      assert.equal(b.planPower["scheme-1"].ac, 1, "a partial change still needs its restore point");
      assert.equal(b.history.length, 0, "nothing changed, so nothing is logged as applied");
    },
  },
  {
    name: "a point kept after an interrupted apply is what the next revert writes back",
    run: async () => {
      const apply = await act(
        "planInterrupted",
        machineFor("planInterrupted", {
          power: { planAc: 1, planDc: 2 },
          elevated: { mode: "fail", error: "the elevated process was interrupted", executionState: "unknown" },
        }),
        "plan-power-off",
      );
      const kept = tw.readBackups().planPower["scheme-1"];
      const revert = await act(
        "planInterrupted",
        machineFor("planInterrupted", { power: { planAc: 1, planDc: 2 } }),
        "plan-power-on",
      );
      return { apply, kept, revert };
    },
    check: ({ apply, kept, revert }) => {
      expectFail(apply, /was interrupted/);
      assert.equal(apply.executionState, "unknown");
      assert.deepEqual(
        { ac: kept?.ac, dc: kept?.dc },
        { ac: 1, dc: 2 },
        "the interrupted attempt kept the original values it recorded",
      );
      expectOk(revert);
      expectElevations(1);
      assert.match(lastElevatedScript(), /powercfg \/setacvalueindex \$scheme \$sub \$setting 1/);
      assert.match(lastElevatedScript(), /powercfg \/setdcvalueindex \$scheme \$sub \$setting 2/);
      assert.deepEqual(
        tw.readBackups().planPower,
        {},
        "the kept point is consumed only after the restore succeeds",
      );
    },
  },
  {
    name: "plan-power-off whose denial text arrives after the script started: the point is kept",
    run: () =>
      act(
        "planDeniedLate",
        machineFor("planDeniedLate", {
          power: { planAc: 1, planDc: 2 },
          elevated: {
            mode: "fail",
            error: "Access is denied while writing the power scheme",
            executionState: "failed_after_write",
          },
        }),
        "plan-power-off",
      ),
    check: (res) => {
      expectFail(res, /Access is denied/);
      assert.equal(res.executionState, "failed_after_write");
      assert.notEqual(
        res.needsAdmin,
        true,
        "a denial word after execution started must not be sold as a refused prompt",
      );
      assert.equal(
        tw.readBackups().planPower["scheme-1"].ac,
        1,
        "words in an error message are not proof that no write happened",
      );
    },
  },
  {
    name: "plan-power-off whose result cannot say what happened: the point is kept",
    run: () =>
      act(
        "planUnknown",
        machineFor("planUnknown", {
          power: { planAc: 1, planDc: 2 },
          elevated: { mode: "fail", error: "the elevated process disappeared", executionState: "unknown" },
        }),
        "plan-power-off",
      ),
    check: (res) => {
      expectFail(res, /elevated process disappeared/);
      assert.equal(res.executionState, "unknown");
      assert.equal(tw.readBackups().planPower["scheme-1"].ac, 1, "an unclassified attempt keeps the point");
    },
  },
  {
    name: "plan-power-off that failed before any write: the point is discarded",
    run: () =>
      act(
        "planBeforeWrite",
        machineFor("planBeforeWrite", {
          power: { planAc: 1, planDc: 2 },
          elevated: {
            mode: "fail",
            error: "the elevated script could not be compiled",
            executionState: "failed_before_write",
          },
        }),
        "plan-power-off",
      ),
    check: (res) => {
      expectFail(res, /could not be compiled/);
      assert.equal(res.executionState, "failed_before_write");
      assert.deepEqual(tw.readBackups().planPower, {}, "a script that never ran leaves no point");
    },
  },
  {
    name: "plan-power-on after switching plans: restores the recorded scheme, not the active one",
    seed: { planPower: { "scheme-1": { scheme: "SCHEME-1", ac: 1, dc: 2, acSource: "user", dcSource: "user" } } },
    run: () =>
      act(
        "planSwitched",
        machineFor("planSwitched", { power: { planAc: 0, planDc: 0, scheme: "SCHEME-2" } }),
        "plan-power-on",
      ),
    check: (res) => {
      expectOk(res);
      expectElevations(1);
      const script = lastElevatedScript();
      assert.match(script, /\$scheme = 'SCHEME-1'/, "the record's own scheme is the target");
      assert.equal(script.includes("$scheme = 'SCHEME-2'"), false, "the plan in use now is not rewritten");
      assert.match(script, /if \(\$active -eq \$scheme\) \{ powercfg \/setactive \$scheme \}/, "a plan the user left is not activated again");
      assert.deepEqual(tw.readBackups().planPower, {});
    },
  },
  {
    name: "plan-power-off from a second adapter in the same scheme: one restore point, the original values",
    seed: {
      planPower: { "scheme-1": { scheme: "SCHEME-1", ac: 1, dc: 2, acSource: "user", dcSource: "user", at: "2026-01-01T00:00:00.000Z" } },
    },
    run: () =>
      act(
        "planOtherAdapter",
        machineFor("planOtherAdapter", { power: { planAc: 2, planDc: 3, scheme: "SCHEME-1" } }),
        "plan-power-off",
      ),
    check: (res) => {
      expectOk(res);
      const b = tw.readBackups();
      assert.deepEqual(Object.keys(b.planPower), ["scheme-1"], "one scheme has one restore point");
      assert.deepEqual({ ac: b.planPower["scheme-1"].ac, dc: b.planPower["scheme-1"].dc }, { ac: 1, dc: 2 });
    },
  },
  {
    name: "nic-power-off on a driver without the setting: unavailable, no prompt",
    run: () =>
      act(
        "nicUnsupported",
        machineFor("nicUnsupported", { power: { ndis: "unreadable", wmiEnable: null } }),
        "nic-power-off",
      ),
    check: (res) => {
      expectFail(res, /no device power-management setting/);
      assert.equal(res.unsupported, true);
      expectElevations(0);
    },
  },
  {
    name: "nic-power-off: records what the device reported before disabling it",
    run: () => act("nicApply", machineFor("nicApply", { power: { ndis: "Enabled", wmiEnable: true } }), "nic-power-off"),
    check: (res) => {
      expectOk(res);
      expectElevations(1);
      assert.match(lastElevatedScript(), /Disable-NetAdapterPowerManagement -Name \$alias/);
      assert.equal(tw.readBackups().nicPower.nicApply.before, "Enabled");
    },
  },
  {
    name: "nagle-off: records absent values as absent, not as a default",
    run: () => act("nagleApply", machineFor("nagleApply", { ack: null, nodelay: null }), "nagle-off"),
    check: (res) => {
      expectOk(res);
      expectElevations(1);
      assert.match(lastElevatedScript(), /Set-ItemProperty -Path \$key -Name TcpAckFrequency -Value 1 -Type DWord/);
      const point = tw.readBackups().nagle.nagleApply;
      assert.deepEqual(point.before, { TcpAckFrequency: null, TCPNoDelay: null });
    },
  },
  {
    name: "nagle-off with only one value set: writes both instead of claiming it is done",
    run: () => act("nagleHalf", machineFor("nagleHalf", { ack: 1, nodelay: null }), "nagle-off"),
    check: (res) => {
      expectOk(res);
      expectElevations(1);
      assert.equal(res.data.message.includes("already disabled"), false, "a half-applied adapter is not disabled");
      assert.match(lastElevatedScript(), /Set-ItemProperty -Path \$key -Name TCPNoDelay -Value 1 -Type DWord/);
      assert.deepEqual(
        tw.readBackups().nagle.nagleHalf.before,
        { TcpAckFrequency: 1, TCPNoDelay: null },
        "the half-applied state before the change is the restore point",
      );
    },
  },
  {
    name: "nagle-off with both values 1: no prompt and no new restore point",
    run: () => act("nagleAlready", machineFor("nagleAlready", { ack: 1, nodelay: 1 }), "nagle-off"),
    check: (res) => {
      expectOk(res);
      assert.match(res.data.message, /already disabled/);
      expectElevations(0);
      assert.deepEqual(tw.readBackups().nagle, {}, "recording 1/1 as the original would restore nothing");
    },
  },
  {
    name: "tweak-state keeps TcpAckFrequency and TCPNoDelay apart",
    run: async () => {
      process.env.PINGLAB_PS_SCENARIO = JSON.stringify(machineFor("nagleState", { ack: 1, nodelay: null }));
      resetLog();
      return tw.tweakState("nagleState");
    },
    check: (twState) => {
      assert.equal(twState.nagleDisabled, false, "one value is not the combined state");
      assert.equal(twState.nagleAckDisabled, true, "the ACK value is reported on its own");
      assert.equal(twState.nagleNoDelayDisabled, false, "the Nagle value is reported on its own");
      assert.deepEqual(twState.nagleValues, { tcpAckFrequency: 1, tcpNoDelay: null });
    },
  },
  {
    name: "nagle-on: removes what was absent and puts back the recorded number",
    seed: { nagle: { nagleRevert: { before: { TcpAckFrequency: null, TCPNoDelay: 3 }, guid: "GUID-nagleRevert" } } },
    run: () => act("nagleRevert", machineFor("nagleRevert"), "nagle-on"),
    check: (res) => {
      expectOk(res);
      expectElevations(1);
      const script = lastElevatedScript();
      assert.match(script, /Remove-ItemProperty -Path \$key -Name TcpAckFrequency -ErrorAction SilentlyContinue/);
      assert.match(script, /Set-ItemProperty -Path \$key -Name TCPNoDelay -Value 3 -Type DWord/);
      assert.deepEqual(tw.readBackups().nagle, {});
    },
  },
  {
    name: "dns-apply: records the servers in use, writes the chosen pair",
    run: () =>
      act("dnsApply", machineFor("dnsApply", {}, { dns: { dnsApply: ["192.168.1.1", "1.1.1.1"] } }), "dns-apply", {
        servers: ["9.9.9.9", "149.112.112.112"],
      }),
    check: (res) => {
      expectOk(res);
      expectElevations(1);
      const script = lastElevatedScript();
      assert.match(script, /'9\.9\.9\.9', '149\.112\.112\.112'/);
      assert.match(script, /DNS did not take the new servers/, "the write must compare what the adapter kept");
      const point = tw.readBackups().dns.dnsApply;
      assert.deepEqual(point.servers, ["192.168.1.1", "1.1.1.1"]);
      assert.equal(point.staticDns, false, "the record says the pair came from the router");
    },
  },
  {
    name: "dns-apply with an unreadable current list: refuses before writing",
    run: () => act("dnsUnreadable", machineFor("dnsUnreadable"), "dns-apply", { servers: ["9.9.9.9"] }),
    check: (res) => {
      expectFail(res, /Could not read the current DNS servers/);
      expectElevations(0);
      assert.deepEqual(tw.readBackups().dns, {});
    },
  },
  {
    name: "dns-reset on a record that says nothing about the DNS source: refuses instead of guessing DHCP",
    seed: { dns: { dnsReset: { servers: ["192.168.1.1"], at: "2026-01-01T00:00:00.000Z" } } },
    run: () => act("dnsReset", machineFor("dnsReset"), "dns-reset"),
    check: (res) => {
      // The first builds wrote only the list. Handing it to DHCP can throw a Pi-hole away and
      // writing it back as static can pin the router's list, so neither is chosen for the user.
      expectFail(res, /does not say whether its DNS servers/);
      expectElevations(0);
      assert.deepEqual(tw.readBackups().dns.dnsReset.servers, ["192.168.1.1"], "the record is kept");
    },
  },
  {
    name: "dns-reset on a legacy record whose address came from DHCP: automatic, the meaning it had then",
    seed: { dns: { dnsResetLegacyDhcp: { servers: ["192.168.1.1"], dhcp: true, at: "2026-01-01T00:00:00.000Z" } } },
    run: () => act("dnsResetLegacyDhcp", machineFor("dnsResetLegacyDhcp"), "dns-reset"),
    check: (res) => {
      expectOk(res);
      expectElevations(1);
      assert.match(lastElevatedScript(), /-ResetServerAddresses/, "an old dhcp:true record still means automatic");
      assert.deepEqual(tw.readBackups().dns, {});
    },
  },
  {
    name: "dns source: staticDns answers directly, dhcp keeps its old meaning, neither is unknown",
    run: async () => [
      tw.dnsSourceOf({ staticDns: true, dhcp: true }),
      tw.dnsSourceOf({ staticDns: false, dhcp: false }),
      tw.dnsSourceOf({ dhcp: false }),
      tw.dnsSourceOf({ dhcp: true }),
      tw.dnsSourceOf({ servers: ["1.1.1.1"] }),
      tw.dnsSourceOf(null),
    ],
    check: (sources) =>
      assert.deepEqual(sources, ["static", "automatic", "static", "automatic", "unknown", "unknown"]),
  },
  {
    name: "dns-reset on a static DNS list: writes the recorded servers back, not DHCP",
    seed: {
      dns: { dnsResetStatic: { servers: ["192.168.1.1", "192.168.1.2"], staticDns: true, at: "2026-01-01T00:00:00.000Z" } },
    },
    run: () => act("dnsResetStatic", machineFor("dnsResetStatic", {}, { dns: { dnsResetStatic: ["9.9.9.9"] } }), "dns-reset"),
    check: (res) => {
      expectOk(res);
      expectElevations(1);
      const script = lastElevatedScript();
      assert.match(script, /\$servers = @\('192\.168\.1\.1', '192\.168\.1\.2'\)/);
      assert.match(script, /-ServerAddresses \$servers/);
      assert.equal(script.includes("-ResetServerAddresses"), false, "a static config must not be replaced by DHCP");
      assert.deepEqual(tw.readBackups().dns, {});
    },
  },
  {
    name: "dns-reset on a DHCP-provided DNS list: hands the adapter back to automatic",
    seed: { dns: { dnsResetDhcp: { servers: ["192.168.1.1"], staticDns: false, at: "2026-01-01T00:00:00.000Z" } } },
    run: () => act("dnsResetDhcp", machineFor("dnsResetDhcp"), "dns-reset"),
    check: (res) => {
      expectOk(res);
      expectElevations(1);
      assert.match(lastElevatedScript(), /-ResetServerAddresses/);
      assert.deepEqual(tw.readBackups().dns, {});
    },
  },
  {
    name: "dns-reset on a record written before the staticDns note, when it said static: writes the servers back",
    seed: { dns: { dnsResetLegacy: { servers: ["192.168.1.1"], dhcp: false, at: "2026-01-01T00:00:00.000Z" } } },
    run: () => act("dnsResetLegacy", machineFor("dnsResetLegacy"), "dns-reset"),
    check: (res) => {
      expectOk(res);
      const script = lastElevatedScript();
      assert.match(script, /\$servers = @\('192\.168\.1\.1'\)/);
      assert.equal(script.includes("-ResetServerAddresses"), false, "an old static record keeps its old meaning");
      assert.deepEqual(tw.readBackups().dns, {});
    },
  },
  {
    name: "dns: DHCP address plus hand-set DNS is static, so its undo writes the servers back",
    run: async () => {
      // The case the address's DHCP state gets wrong: the router hands out the IP, but the
      // resolvers were typed in (a Pi-hole). Undo must put them back, not reset the adapter.
      const scenario = machineFor(
        "dnsMixed",
        {},
        { dns: { dnsMixed: ["192.168.1.1", "10.0.0.53"] }, dnsStatic: { dnsMixed: true } },
      );
      const applied = await act("dnsMixed", scenario, "dns-apply", { servers: ["9.9.9.9"] });
      const point = { ...tw.readBackups().dns.dnsMixed };
      const reset = await act("dnsMixed", scenario, "dns-reset");
      return { applied, point, reset, resetScript: lastElevatedScript() };
    },
    check: ({ applied, point, reset, resetScript }) => {
      expectOk(applied);
      assert.equal(point.staticDns, true, "NameServer says these servers were set by hand");
      expectOk(reset);
      assert.match(resetScript, /\$servers = @\('192\.168\.1\.1', '10\.0\.0\.53'\)/);
      assert.equal(
        resetScript.includes("-ResetServerAddresses"),
        false,
        "the address came from DHCP, but the DNS list did not: resetting would lose the Pi-hole",
      );
      assert.deepEqual(tw.readBackups().dns, {});
    },
  },
  {
    name: "wifi-order-first: records the whole order, then moves the joined profile to #1",
    run: () => act("orderFirst", machineFor("orderFirst"), "wifi-order-first"),
    check: (res) => {
      expectOk(res);
      expectElevations(1);
      assert.match(res.data.message, /is now first/);
      assert.match(lastElevatedScript(), /netsh wlan set profileorder name="\$n" interface="\$alias" priority=1/);
      assert.deepEqual(tw.readBackups().wifiOrder.orderFirst.profiles, ["Neighbour", "HomeNet"]);
    },
  },
  {
    name: "wifi-order-first when it is already first: no prompt, nothing recorded",
    run: () =>
      act(
        "orderAlready",
        machineFor("orderAlready", { wlan: { joined: "HomeNet", profiles: ["HomeNet", "Neighbour"] } }),
        "wifi-order-first",
      ),
    check: (res) => {
      expectOk(res);
      assert.match(res.data.message, /already first/);
      expectElevations(0);
      assert.deepEqual(tw.readBackups().wifiOrder, {});
    },
  },
  {
    name: "wifi-order-first on a wired adapter: refused with the reason",
    run: () => act("orderNotWifi", machineFor("orderNotWifi", { wlan: { wifi: false } }), "wifi-order-first"),
    check: (res) => {
      expectFail(res, /not wireless/);
      expectElevations(0);
    },
  },
  {
    name: "wifi-order-first whose read-back disagrees: reported as failed, point kept",
    run: () =>
      act(
        "orderMismatch",
        machineFor("orderMismatch", { wlan: { profilesAfter: ["Neighbour", "HomeNet"] } }),
        "wifi-order-first",
      ),
    check: (res) => {
      expectFail(res, /still reads/);
      expectElevations(1);
      assert.deepEqual(tw.readBackups().wifiOrder.orderMismatch.profiles, ["Neighbour", "HomeNet"]);
    },
  },
  {
    name: "an action the dispatch table does not know: an error, not a crash",
    run: () => act("unknownAction", machineFor("unknownAction"), "not-a-tweak"),
    check: (res) => {
      expectFail(res, /Unknown action: not-a-tweak/);
      expectElevations(0);
    },
  },
  {
    name: "safe preset: counts already-in-place and unavailable steps instead of failing",
    seed: { planPower: { "scheme-1": { scheme: "SCHEME-1", ac: 0, dc: 0, at: "2026-01-01T00:00:00.000Z" } } },
    run: async () => {
      process.env.PINGLAB_PS_SCENARIO = JSON.stringify(
        machineFor("presetSafe", {
          power: { planAc: 0, planDc: 0, ndis: "unreadable", wmiEnable: null },
          wlan: { joined: "HomeNet", profiles: ["HomeNet", "Neighbour"] },
        }),
      );
      resetLog();
      return tw.applyPreset("presetSafe", "safe");
    },
    check: (res) => {
      expectOk(res);
      assert.deepEqual(
        res.data.steps.map((s) => [s.id, s.status]),
        [
          ["plan-power", "already"],
          ["nic-power", "skipped"],
          ["wifi-order", "already"],
        ],
      );
      assert.match(res.data.message, /2 already in place/);
      assert.match(res.data.message, /1 skipped/);
      expectElevations(0);
    },
  },
  {
    name: "latency preset with the first prompt closed: stops, reports what was not reached",
    run: async () => {
      process.env.PINGLAB_PS_SCENARIO = JSON.stringify(
        machineFor("presetCancel", { power: { planAc: 1, planDc: 2 }, elevated: { mode: "cancel" } }),
      );
      resetLog();
      return tw.applyPreset("presetCancel", "latency");
    },
    check: (res) => {
      assert.equal(res.ok, false);
      assert.equal(res.data.steps.length, 1, "a closed prompt must not be asked for again");
      assert.equal(res.data.steps[0].id, "plan-power");
      assert.equal(res.data.steps[0].status, "skipped");
      assert.match(res.data.steps[0].message, /administrator prompt closed/);
      assert.match(res.data.message, /3 not reached/);
      expectElevations(1);
      assert.deepEqual(tw.readBackups().planPower, {});
    },
  },
  {
    name: "unknown preset: the error lists the real ones",
    run: async () => {
      resetLog();
      return tw.applyPreset("presetUnknown", "turbo");
    },
    check: (res) => {
      expectFail(res, /Unknown preset "turbo"/);
      assert.match(res.error, /safe \(Safe \/ recommended\)/);
      expectElevations(0);
    },
  },
  {
    name: "unreadable backups.json blocks a preset before the first step",
    run: async () => {
      resetLog();
      writeFileSync(BACKUP_FILE, '{"planPower": [}', "utf8");
      return tw.applyPreset("presetBlocked", "safe");
    },
    check: (res) => {
      expectFail(res, /Refusing to change anything/);
      assert.equal(res.backupProblem, true);
      expectElevations(0);
    },
  },
];

/* -------------------------------------------------------------- restore-all */

const at = "2026-01-01T00:00:00.000Z";

const restoreCases = [
  {
    name: "restore-all with nothing recorded: says so, no prompt",
    run: async () => {
      resetLog();
      return tw.restoreAll();
    },
    check: (res) => {
      expectOk(res);
      assert.match(res.data.message, /Nothing to restore/);
      expectElevations(0);
    },
  },
  {
    name: "restore-all: every recorded area verified, all points dropped, history kept",
    seed: {
      planPower: { "scheme-1": { scheme: "SCHEME-1", ac: 1, dc: 2, acSource: "user", dcSource: "user", at } },
      nicPower: { "WLAN-r2": { before: "Disabled", at } },
      nagle: { "WLAN-r2": { before: { TcpAckFrequency: null, TCPNoDelay: 3 }, guid: "GUID-WLAN-r2", at } },
      dns: { "WLAN-r2": { servers: ["192.168.1.1"], staticDns: true, at } },
      adapterTuning: { "WLAN-r2": { values: { MIMOPowerSaveMode: 3, RoamAggressiveness: 0 }, at } },
      wifiOrder: { "WLAN-r2": { profiles: ["Neighbour", "HomeNet"], joined: "HomeNet", at } },
      history: [{ action: "nagle-off", detail: { alias: "WLAN-r2" }, at }],
    },
    run: async () => {
      process.env.PINGLAB_PS_SCENARIO = JSON.stringify(
        machineFor(
          "WLAN-r2",
          {
            ack: null,
            nodelay: 3,
            tuning: { MIMOPowerSaveMode: 3, RoamAggressiveness: 0 },
            wlan: { profiles: ["Neighbour", "HomeNet"], profilesAfter: ["Neighbour", "HomeNet"] },
          },
          { dns: { "WLAN-r2": ["192.168.1.1"] }, dnsStatic: { "WLAN-r2": true } },
        ),
      );
      resetLog();
      return tw.restoreAll();
    },
    check: (res) => {
      expectOk(res);
      expectElevations(1);
      const script = lastElevatedScript();
      assert.match(script, /powercfg \/setacvalueindex \$scheme [^\n]* 1/);
      assert.match(script, /powercfg \/setdcvalueindex \$scheme [^\n]* 2/);
      assert.match(script, /Remove-ItemProperty -Path \$k -Name TcpAckFrequency/);
      assert.match(script, /Set-DnsClientServerAddress -InterfaceAlias 'WLAN-r2' -ServerAddresses @\('192\.168\.1\.1'\)/);
      assert.match(script, /Set-PingLabTuning -Alias 'WLAN-r2'/);
      const b = tw.readBackups();
      for (const area of ["dns", "planPower", "nicPower", "nagle", "adapterTuning", "wifiOrder"]) {
        assert.deepEqual(b[area], {}, `${area} should have no restore point left`);
      }
      assert.equal(b.history[0].action, "restore-all");
      assert.ok(
        b.history.some((h) => h.action === "nagle-off"),
        "a full restore must not erase the change history it just acted on",
      );
    },
  },
  {
    name: "restore-all after switching plans: writes the recorded scheme, not the active one",
    seed: { planPower: { "scheme-1": { scheme: "SCHEME-1", ac: 1, dc: 2, at } } },
    run: async () => {
      process.env.PINGLAB_PS_SCENARIO = JSON.stringify({
        ...machineFor("WLAN-switched", { power: { planAc: 0, planDc: 0, scheme: "SCHEME-2" } }),
        schemes: { "SCHEME-1": { ac: 1, dc: 2 } },
      });
      resetLog();
      return tw.restoreAll();
    },
    check: (res) => {
      expectOk(res);
      expectElevations(1);
      const script = lastElevatedScript();
      assert.match(script, /\$scheme = 'SCHEME-1'/, "restore-all targets the recorded plan");
      assert.equal(script.includes("$scheme = 'SCHEME-2'"), false, "the plan in use now is not rewritten");
      assert.deepEqual(tw.readBackups().planPower, {}, "verified against the recorded scheme, so the point is dropped");
    },
  },
  {
    name: "restore-all power record without a scheme: refused, record kept",
    seed: { planPower: { "WLAN-old": { ac: 1, dc: 2, at } } },
    run: async () => {
      process.env.PINGLAB_PS_SCENARIO = JSON.stringify(machineFor("WLAN-old"));
      resetLog();
      return tw.restoreAll();
    },
    check: (res) => {
      assert.equal(res.ok, false, "a record that cannot name its plan is not restored by guessing");
      assert.match(String(res.data?.message || res.error), /do not name a power scheme/);
      expectElevations(0);
      assert.deepEqual(tw.readBackups().planPower["WLAN-old"], { ac: 1, dc: 2, at });
    },
  },
  {
    name: "restore-all with a deleted scheme: reported, record kept",
    seed: { planPower: { "scheme-1": { scheme: "SCHEME-1", ac: 1, dc: 2, at } } },
    run: async () => {
      process.env.PINGLAB_PS_SCENARIO = JSON.stringify({
        ...machineFor("WLAN-gone", { power: { scheme: "SCHEME-1" } }),
        schemes: { "SCHEME-1": { exists: false } },
      });
      resetLog();
      return tw.restoreAll();
    },
    check: (res) => {
      assert.equal(res.ok, false, "a scheme that no longer exists is not a clean restore");
      assert.match(String(res.data?.message || res.error), /scheme no longer exists|did not come back/);
      assert.ok(tw.readBackups().planPower["scheme-1"], "the values are still the only way back if the plan returns");
    },
  },
  {
    name: "restore-all DNS from DHCP: hands the adapter back, does not pin the router's old servers",
    seed: {
      dns: { "WLAN-dhcp": { servers: ["192.168.1.1"], staticDns: false, at } },
      history: [{ action: "dns", detail: { alias: "WLAN-dhcp", from: ["192.168.1.1"], to: ["9.9.9.9"] }, at }],
    },
    run: async () => {
      process.env.PINGLAB_PS_SCENARIO = JSON.stringify(
        machineFor("WLAN-dhcp", {}, { dns: { "WLAN-dhcp": ["192.168.1.1"] }, dnsStatic: { "WLAN-dhcp": false } }),
      );
      resetLog();
      return tw.restoreAll();
    },
    check: (res) => {
      expectOk(res);
      expectElevations(1);
      const script = lastElevatedScript();
      assert.match(script, /-ResetServerAddresses/, "a router-provided list goes back to automatic");
      assert.equal(script.includes("-ServerAddresses @("), false, "undo must not turn DHCP DNS into fixed servers");
      assert.deepEqual(tw.readBackups().dns, {}, "the point is dropped once the adapter is automatic again");
    },
  },
  {
    name: "restore-all DNS from DHCP still static after the reset: reported, point kept",
    seed: { dns: { "WLAN-stillstatic": { servers: ["192.168.1.1"], staticDns: false, at } } },
    run: async () => {
      process.env.PINGLAB_PS_SCENARIO = JSON.stringify(
        machineFor(
          "WLAN-stillstatic",
          {},
          { dns: { "WLAN-stillstatic": ["192.168.1.1"] }, dnsStatic: { "WLAN-stillstatic": true } },
        ),
      );
      resetLog();
      return tw.restoreAll();
    },
    check: (res) => {
      assert.equal(res.ok, false, "a DNS reset that did not take must not report success");
      assert.match(String(res.data?.message || res.error), /DNS (is still static|did not come back)/);
      assert.ok(tw.readBackups().dns["WLAN-stillstatic"], "the recorded servers are the way back, so the point stays");
    },
  },
  {
    name: "restore-all with a DNS record that names no source: nothing is guessed, the point is kept",
    seed: { dns: { "WLAN-legacy": { servers: ["192.168.1.1"], at } } },
    run: async () => {
      process.env.PINGLAB_PS_SCENARIO = JSON.stringify(machineFor("WLAN-legacy"));
      resetLog();
      return tw.restoreAll();
    },
    check: (res) => {
      assert.equal(res.ok, false, "a setting it could not restore is not a clean restore");
      assert.match(String(res.data?.message || res.error), /does not say whether those servers were set by hand/);
      expectElevations(0);
      assert.deepEqual(tw.readBackups().dns["WLAN-legacy"].servers, ["192.168.1.1"], "the record stays");
    },
  },
  {
    name: "restore-all keeps an unknown DNS record while dropping the area it did restore",
    seed: {
      planPower: { "scheme-1": { scheme: "SCHEME-1", ac: 1, dc: 2, at } },
      dns: { "WLAN-mix": { servers: ["192.168.1.1"], at } },
    },
    run: async () => {
      process.env.PINGLAB_PS_SCENARIO = JSON.stringify(machineFor("WLAN-mix"));
      resetLog();
      return tw.restoreAll();
    },
    check: (res) => {
      expectElevations(1);
      assert.match(lastElevatedScript(), /powercfg \/setacvalueindex/);
      assert.equal(res.ok, false, "reported as incomplete, not as a clean restore");
      const b = tw.readBackups();
      assert.deepEqual(b.planPower, {}, "the plan point came back, so it is dropped");
      assert.deepEqual(b.dns["WLAN-mix"].servers, ["192.168.1.1"], "the DNS record it could not use is kept");
    },
  },
  {
    name: "restore-all order replay: a profile deleted since is left out, never recreated",
    seed: {
      wifiOrder: { "WLAN-r3": { profiles: ["Gone", "Neighbour", "HomeNet"], joined: "HomeNet", at } },
    },
    run: async () => {
      process.env.PINGLAB_PS_SCENARIO = JSON.stringify(
        machineFor("WLAN-r3", {
          wlan: { joined: "HomeNet", profiles: ["HomeNet", "Neighbour"], profilesAfter: ["Neighbour", "HomeNet"] },
        }),
      );
      resetLog();
      return tw.restoreAll();
    },
    check: (res) => {
      expectOk(res);
      expectElevations(1);
      const script = lastElevatedScript();
      assert.match(script, /netsh wlan set profileorder name="\$n" interface="\$alias" priority=1/);
      assert.equal(script.includes("Gone"), false, "a deleted profile cannot be put back");
      assert.deepEqual(tw.readBackups().wifiOrder, {}, "the order came back, so the point is dropped");
    },
  },
  {
    name: "restore-all where the radio values did not come back: reported, point kept",
    seed: {
      adapterTuning: { "WLAN-r4": { values: { MIMOPowerSaveMode: 3, RoamAggressiveness: 0 }, at } },
    },
    run: async () => {
      // The driver still reports the vendor values after the restore script ran.
      process.env.PINGLAB_PS_SCENARIO = JSON.stringify(
        machineFor("WLAN-r4", { tuning: { MIMOPowerSaveMode: 0, RoamAggressiveness: 2 } }),
      );
      resetLog();
      return tw.restoreAll();
    },
    check: (res) => {
      assert.equal(res.ok, false, "a restore that did not stick must not report success");
      assert.match(String(res.data?.message || res.error), /did not come back|not complete/i);
      const b = tw.readBackups();
      assert.ok(b.adapterTuning["WLAN-r4"], "the recorded values are the only way back, so the point stays");
    },
  },
  {
    name: "restore-all with the prompt closed: reports it and keeps every point",
    seed: { planPower: { "scheme-1": { scheme: "SCHEME-1", ac: 1, dc: 2, at } } },
    run: async () => {
      process.env.PINGLAB_PS_SCENARIO = JSON.stringify(
        machineFor("WLAN-r5", { power: { planAc: 1, planDc: 2 } }, { elevatedMode: "cancel" }),
      );
      resetLog();
      return tw.restoreAll();
    },
    check: (res) => {
      assert.equal(res.ok, false);
      assert.equal(res.cancelled, true);
      expectElevations(1);
      assert.ok(tw.readBackups().planPower["scheme-1"], "nothing ran, so nothing may be cleared");
    },
  },
];

/* --------------------------------------------------------------------- run */

const passed = [];
for (const c of [...cases, ...restoreCases]) {
  if (c.seed) seed(c.seed);
  else clearBackups();
  const res = await c.run();
  await c.check(res);
  const unknown = calls().filter((call) => call.kind === "unknown");
  assert.deepEqual(unknown, [], `${c.name}: the fake had no answer for a script it was sent`);
  passed.push(c.name);
}

/* The real runElevated stubs, not the fake: a cancelled and a refused prompt must carry the
 * no-write states the backup layer relies on. */
{
  const { runElevated } = await import("../lib/ps.mjs");
  process.env.PINGLAB_ELEVATION = "cancel";
  const cancelled = await runElevated("$result = [ordered]@{ ok = $true }");
  assert.equal(cancelled.executionState, "cancelled");
  process.env.PINGLAB_ELEVATION = "refuse";
  const refused = await runElevated("$result = [ordered]@{ ok = $true }");
  assert.equal(refused.executionState, "not_started");
  delete process.env.PINGLAB_ELEVATION;
  passed.push("elevated prompts carry explicit no-write states");
}

rmSync(dir, { recursive: true, force: true });

console.log("\ntweaks dispatch");
console.log(`  cases        ${passed.length}`);
console.log("  applied      restore point before elevation, kept after success");
console.log("  no-op        no prompt, no second point, original values untouched");
console.log("  unavailable  refused with a reason, no prompt");
console.log("  refused      prompt closed or provably not started: nothing written, point discarded");
console.log("  failed       after a write: point kept; a denial word alone does not discard it");
console.log("  restore all  every area read back, returned points dropped, history kept");
console.log("\nall tweak dispatch checks passed");
