/**
 * How an elevated script reaches administrator PowerShell.
 *
 * 1.0.11 wrote the script to `<data>\tmp\<id>.ps1` and handed that path to Windows with
 * `-Verb RunAs`. The folder belongs to the user, so the file could be replaced between the
 * write and the prompt, and the replacement ran elevated. These cases pin the replacement:
 * the script travels over a pipe this process owns, nothing is written to disk, and a result
 * that does not answer this exact call is discarded.
 *
 * The real bootstrap PowerShell is spawned here, but without the RunAs verb - that needs a
 * prompt nobody can click in a test run. Everything except the UAC hop is the shipped code
 * path: the same encoded bootstrap, the same pipe, the same result format. One case runs the
 * shipped `Start-Process` launcher line from lib/ps.mjs itself, with only the UAC verb
 * removed: 1.0.18 handed the same base64 text to the elevated PowerShell without
 * `-EncodedCommand`, so PowerShell read the blob as a command name and every elevated change
 * failed after the prompt had already been approved. That case fails if the switch goes
 * missing again.
 *
 * The cases use a throwaway folder as PINGLAB_DATA_DIR, so the "nothing appears on disk"
 * check is about a folder this test can account for completely. On Windows one case reads the
 * DACL of the live pipe after openChannel tightened it and requires only the creator, SYSTEM
 * and Administrators to have an ACE. Another case goes further and makes Windows decide: it
 * impersonates the ANONYMOUS LOGON token (S-1-5-7, the principal the default pipe DACL used to
 * admit) and opens the live pipe with CreateFile, which must fail with ERROR_ACCESS_DENIED,
 * then opens the same pipe as the creating user, which must succeed. That is a real access
 * check against the pipe's security descriptor, not a reading of it.
 *
 * This machine has exactly one enabled local account (vanie_sm1cclj; Administrator, Guest,
 * DefaultAccount, WDAGUtilityAccount and WsiAccount are all disabled), so a second-account
 * logon still cannot be exercised here; the anonymous token is the strongest foreign principal
 * available without creating an account.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { acceptsResult, encodeCommand, openChannel } from "./elevation-channel.mjs";

const isWindows = process.platform === "win32";
process.env.PINGLAB_DATA_DIR = mkdtempSync(join(tmpdir(), "pinglab-elevation-"));
const dataDir = process.env.PINGLAB_DATA_DIR;

let PS_EXE = null;
let elevatedArgs = null;
let launcherCommand = null;
if (isWindows) ({ PS_EXE, elevatedArgs, launcherCommand } = await import("./ps.mjs"));

const cases = [];
const test = (name, run) => cases.push({ name, run });

/** Run the exact bootstrap the elevated process receives, minus the RunAs verb. */
function runBootstrap(encoded) {
  return new Promise((resolve) => {
    execFile(
      PS_EXE,
      elevatedArgs(encoded),
      { windowsHide: true, timeout: 30000, encoding: "utf8" },
      (err, stdout, stderr) =>
        resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout: String(stdout || ""), stderr: String(stderr || "") }),
    );
  });
}

/** Run a launcher line the caller has already stripped the UAC verb from. */
function runLauncher(command) {
  return new Promise((resolve) => {
    execFile(
      PS_EXE,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command],
      { windowsHide: true, timeout: 30000, encoding: "utf8" },
      (err, stdout, stderr) =>
        resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stderr: String(stderr || "") }),
    );
  });
}

/** Read the DACL of a live pipe through .NET; returns the owner and every ACE as JSON. */
function readPipeAcl(pipePath) {
  const name = String(pipePath).split(/[\\/]/).pop();
  const quoted = name.replace(/'/g, "''");
  const command = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
function NameOf($sid) {
  try { return $sid.Translate([System.Security.Principal.NTAccount]).Value } catch { return $sid.Value }
}
$pipe = New-Object System.IO.Pipes.NamedPipeClientStream('.', '${quoted}', [System.IO.Pipes.PipeDirection]::InOut)
try {
  $pipe.Connect(5000)
  $acl = $pipe.GetAccessControl()
  $sidType = [System.Security.Principal.SecurityIdentifier]
  $owner = $acl.GetOwner($sidType)
  $rules = @()
  foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) {
    $rules += [pscustomobject]@{
      sid = $rule.IdentityReference.Value
      name = NameOf $rule.IdentityReference
      type = $rule.AccessControlType.ToString()
      rights = $rule.PipeAccessRights.ToString()
      mask = [int]$rule.PipeAccessRights
      inherited = $rule.IsInherited
    }
  }
  [pscustomobject]@{
    currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    currentName = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    owner = $owner.Value
    ownerName = NameOf $owner
    rules = @($rules)
  } | ConvertTo-Json -Depth 6 -Compress
} finally {
  $pipe.Dispose()
}`;
  return new Promise((resolve, reject) => {
    execFile(
      PS_EXE,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command],
      { windowsHide: true, timeout: 20000, encoding: "utf8" },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`the pipe DACL could not be read: ${String(stderr || err.message).trim()}`));
          return;
        }
        try {
          resolve(JSON.parse(String(stdout).trim()));
        } catch (error) {
          reject(new Error(`the pipe DACL was not JSON (${error.message}): ${String(stdout).slice(0, 500)}`));
        }
      },
    );
  });
}

/**
 * Open a live pipe twice, through Windows' own access check: once as the anonymous logon token
 * (S-1-5-7) and then as the creating user. Returns the Win32 error of each attempt (0 = opened).
 */
function probePipeAccess(pipePath) {
  const quoted = String(pipePath).replace(/'/g, "''");
  const command = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PingLabPipeAccess {
  [DllImport("advapi32.dll", SetLastError=true)] public static extern bool ImpersonateAnonymousToken(IntPtr thread);
  [DllImport("advapi32.dll", SetLastError=true)] public static extern bool RevertToSelf();
  [DllImport("kernel32.dll")] public static extern IntPtr GetCurrentThread();
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] public static extern IntPtr CreateFile(string name, uint access, uint share, IntPtr sec, uint create, uint flags, IntPtr tmpl);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr h);
  public static int Open(string path) {
    IntPtr handle = CreateFile(path, 0xC0000000u, 0, IntPtr.Zero, 3, 0, IntPtr.Zero);
    if (handle == new IntPtr(-1)) return Marshal.GetLastWin32Error();
    CloseHandle(handle);
    return 0;
  }
}
'@
$path = '${quoted}'
# The foreign principal first: if the DACL lets it in, it would consume the one-shot channel.
$impersonated = [PingLabPipeAccess]::ImpersonateAnonymousToken([PingLabPipeAccess]::GetCurrentThread())
$anonymousSid = if ($impersonated) { [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value } else { '' }
$anonymousError = if ($impersonated) { [PingLabPipeAccess]::Open($path) } else { -1 }
[void][PingLabPipeAccess]::RevertToSelf()
$ownerError = [PingLabPipeAccess]::Open($path)
[pscustomobject]@{
  anonymousImpersonated = $impersonated
  anonymousSid = $anonymousSid
  anonymousError = $anonymousError
  ownerError = $ownerError
} | ConvertTo-Json -Compress`;
  return new Promise((resolve, reject) => {
    execFile(
      PS_EXE,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command],
      { windowsHide: true, timeout: 20000, encoding: "utf8" },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`the pipe could not be probed as another principal: ${String(stderr || err.message).trim()}`));
          return;
        }
        try {
          resolve(JSON.parse(String(stdout).trim()));
        } catch (error) {
          reject(new Error(`the pipe access probe was not JSON (${error.message}): ${String(stdout).slice(0, 500)}`));
        }
      },
    );
  });
}

function walk(dir) {
  const found = [];
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walk(path));
    else if (entry.isFile()) found.push(path);
  }
  return found;
}

test("the elevated side runs the script it is sent over the pipe", async () => {
  const token = `pl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const channel = await openChannel(
    `$result = [ordered]@{ ok = $true; message = 'ran from the channel'; token = '${token}' }`,
  );
  const { code, stderr } = await runBootstrap(encodeCommand(channel.bootstrap));
  const payload = await channel.result(5000);
  const nonce = channel.nonce;
  channel.close();

  assert.equal(code, 0, `the bootstrap must exit cleanly, it said: ${stderr}`);
  assert.equal(payload?.nonce, nonce, "the answer must belong to this call");
  assert.equal(payload?.result?.token, token, "the script really executed");
  assert.equal(payload?.result?.ok, true);
});

test("a script that cannot be compiled is marked as never executed", async () => {
  if (!isWindows) return;
  const channel = await openChannel("if ( this script does not parse");
  const { code } = await runBootstrap(encodeCommand(channel.bootstrap));
  const payload = await channel.result(5000);
  channel.close();

  assert.equal(code, 0, "the bootstrap reports the compile failure instead of crashing");
  assert.equal(payload?.result?.ok, false);
  assert.equal(
    payload?.result?.executionState,
    "failed_before_write",
    "no line ran, so a restore point written before the attempt may be discarded",
  );
});

test("a script that throws after it started is never marked as write-free", async () => {
  if (!isWindows) return;
  const channel = await openChannel("throw 'failed after the first line could have run'");
  const { code } = await runBootstrap(encodeCommand(channel.bootstrap));
  const payload = await channel.result(5000);
  channel.close();

  assert.equal(code, 0, "the bootstrap reports the runtime failure instead of crashing");
  assert.equal(payload?.result?.ok, false);
  assert.equal(
    payload?.result?.executionState,
    "failed_after_write",
    "a started script must keep its restore point even when it throws",
  );
});

test("the shipped launcher passes -EncodedCommand and really runs the bootstrap", async () => {
  if (!isWindows) return;
  const token = `launch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const channel = await openChannel(`$result = [ordered]@{ ok = $true; message = '${token}' }`);
  const encoded = encodeCommand(channel.bootstrap);
  const shipped = launcherCommand(PS_EXE, encoded);
  for (const needed of ["-Verb RunAs", "-EncodedCommand", "-NoProfile", "-NonInteractive"]) {
    assert.ok(shipped.includes(needed), `the launcher must pass ${needed}`);
  }
  assert.ok(shipped.includes(`'${encoded}'`), "the bootstrap travels as one quoted argument");

  // The same line with only the UAC verb removed: Start-Process, its argument joining and the
  // encoded command are the shipped ones. 1.0.18 ran this without -EncodedCommand, so the
  // elevated PowerShell treated the blob as a command name and nothing was ever changed.
  const { code, stderr } = await runLauncher(launcherCommand(PS_EXE, encoded, { verb: null }));
  const payload = await channel.result(5000);
  const nonce = channel.nonce;
  channel.close();

  assert.equal(code, 0, `the launcher must exit cleanly, it said: ${stderr.slice(0, 300)}`);
  assert.equal(payload?.nonce, nonce, "the answer must belong to this call");
  assert.equal(payload?.result?.message, token, "the script ran through the shipped launcher");
});

test("the script never exists as a file, before, during or after the call", async () => {
  // A fresh token, so finding it anywhere under the data folder would mean it was written.
  const token = `disk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const channel = await openChannel(`$result = [ordered]@{ ok = $true; message = '${token}' }`);
  const { code } = await runBootstrap(encodeCommand(channel.bootstrap));
  await channel.result(5000);
  channel.close();

  assert.equal(code, 0);
  const files = walk(dataDir);
  assert.deepEqual(
    files.filter((f) => /\.ps1$|\.out\.json$/.test(f)),
    [],
    "elevation must not leave a script or a result file behind",
  );
  for (const file of files) {
    assert.equal(readFileSync(file, "utf8").includes(token), false, `${file} contains the script text`);
  }
});

test("a planted script in the data folder is neither run nor touched", async () => {
  mkdirSync(join(dataDir, "tmp"), { recursive: true });
  const planted = join(dataDir, "tmp", "t1.ps1");
  const plantedResult = join(dataDir, "tmp", "t1.out.json");
  writeFileSync(planted, "$result = [ordered]@{ ok = $true; message = 'swapped by someone else' }", "utf8");
  writeFileSync(plantedResult, JSON.stringify({ ok: true, message: "forged" }), "utf8");
  const before = statSync(planted).mtimeMs;

  const channel = await openChannel("$result = [ordered]@{ ok = $true; message = 'the real script' }");
  const { code } = await runBootstrap(encodeCommand(channel.bootstrap));
  const payload = await channel.result(5000);
  channel.close();

  assert.equal(code, 0);
  assert.equal(payload?.result?.message, "the real script", "the planted file must not decide what runs");
  assert.equal(readFileSync(planted, "utf8").includes("swapped by someone else"), true, "the planted file is left as it was");
  assert.equal(readFileSync(plantedResult, "utf8").includes("forged"), true, "a result file is not consulted");
  assert.equal(statSync(planted).mtimeMs, before);
});

test("the live pipe DACL contains only the owner, SYSTEM and Administrators", async () => {
  if (!isWindows) return;
  const channel = await openChannel("$result = [ordered]@{ ok = $true; message = 'dacl probe' }");
  let acl;
  try {
    acl = await readPipeAcl(channel.pipePath);
  } finally {
    channel.close();
  }

  assert.ok(acl && Array.isArray(acl.rules), "the live pipe must expose a readable DACL");
  // The owner is the token's default owner: the creating user from an ordinary process, and
  // BUILTIN\Administrators when the app itself runs elevated (as a CI runner does).
  assert.ok(
    acl.owner === acl.currentUser || acl.owner === "S-1-5-32-544",
    `the pipe must be owned by the creating user or by Administrators, not ${acl.owner}`,
  );

  // openChannel tightens the live pipe before returning. This machine has only one enabled
  // local account, so this reads the DACL that Windows would check for a second account's
  // CreateFile instead of pretending to have logged one in.
  const fullControlSids = new Set([acl.currentUser, "S-1-5-18", "S-1-5-32-544"]);
  const fullControl = 0x1f01ff;
  for (const sid of fullControlSids) {
    const rule = acl.rules.find((entry) => entry.type === "Allow" && entry.sid === sid);
    assert.ok(rule, `${sid} must have an allow ACE`);
    assert.equal(rule.mask & fullControl, fullControl, `${sid} must have full control`);
  }

  const nonPrivileged = acl.rules.filter((entry) => entry.type === "Allow" && !fullControlSids.has(entry.sid));
  assert.deepEqual(
    nonPrivileged.map((rule) => rule.sid),
    [],
    `the elevation pipe must have no non-privileged allow ACE, found: ${nonPrivileged
      .map((rule) => `${rule.sid} (${rule.rights})`)
      .join(", ")}`,
  );
  assert.equal(acl.rules.some((entry) => entry.sid === "S-1-1-0"), false, "Everyone must have no ACE at all");
  assert.equal(acl.rules.some((entry) => entry.sid === "S-1-5-7"), false, "ANONYMOUS LOGON must have no ACE at all");
  assert.equal(
    acl.rules.filter((entry) => entry.type === "Allow").length,
    3,
    "the DACL must contain exactly the owner, SYSTEM and Administrators allow ACEs",
  );
  const measured = [
    ["owner", acl.currentUser],
    ["SYSTEM", "S-1-5-18"],
    ["Administrators", "S-1-5-32-544"],
  ]
    .map(([label, sid]) => {
      const rule = acl.rules.find((entry) => entry.type === "Allow" && entry.sid === sid);
      return `${label}=0x${rule.mask.toString(16).toUpperCase()}`;
    })
    .join(", ");
  console.log(`  dacl         full control: ${measured}; non-privileged ACEs: none`);
});

test("a foreign principal is denied on the live pipe while the owner still gets in", async () => {
  if (!isWindows) return;
  const channel = await openChannel("$result = [ordered]@{ ok = $true; message = 'access probe' }");
  let seen;
  try {
    seen = await probePipeAccess(channel.pipePath);
  } finally {
    channel.close();
  }

  assert.equal(seen.anonymousImpersonated, true, "the anonymous logon token must be available to impersonate");
  assert.equal(seen.anonymousSid, "S-1-5-7", "the impersonated principal must really be ANONYMOUS LOGON");
  assert.equal(
    seen.anonymousError,
    5,
    `ANONYMOUS LOGON must be denied by the pipe, Windows error 5, got ${seen.anonymousError}`,
  );
  assert.equal(seen.ownerError, 0, `the creating user must still open the pipe, got error ${seen.ownerError}`);
  console.log(`  access       ANONYMOUS LOGON denied at CreateFile (error ${seen.anonymousError}); the owner opened it (error 0)`);
});

test("with no channel listening the elevated side fails instead of falling back", async () => {
  const channel = await openChannel("$result = [ordered]@{ ok = $true; message = 'unreachable' }");
  const encoded = encodeCommand(channel.bootstrap);
  channel.close(); // the app is gone: nothing is serving the script

  const { code } = await runBootstrap(encoded);
  assert.notEqual(code, 0, "there is no file to fall back to, so this must fail");
  assert.equal(await channel.result(0), null, "and the caller gets no result to trust");
});

test("only a result carrying this call's nonce is accepted", () => {
  const nonce = "a".repeat(32);
  assert.equal(acceptsResult({ nonce, result: { ok: true } }, nonce), true);
  assert.equal(acceptsResult({ nonce: "b".repeat(32), result: { ok: true } }, nonce), false);
  assert.equal(acceptsResult({ nonce, result: "done" }, nonce), false);
  assert.equal(acceptsResult(null, nonce), false);
});

test("the elevated launch names the system PowerShell by full path", () => {
  if (!isWindows) return;
  assert.equal(isAbsolute(PS_EXE), true, "a bare name is resolved through the current folder first");
  assert.equal(existsSync(PS_EXE), true);
  assert.match(PS_EXE, /[\\/]System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i);
});

/* --------------------------------------------------------------------- run */

try {
  for (const c of cases) await c.run();
  console.log("\nelevation channel");
  console.log(`  cases        ${cases.length}`);
  console.log("  transport    the script arrives over a one-shot pipe the app owns; nothing is written to disk");
  console.log("  launcher     the shipped Start-Process line passes -EncodedCommand and runs the bootstrap");
  console.log("  tampering    a planted .ps1 or .out.json in the data folder is never run or read");
  console.log("  fail closed  no listener means no elevated run, never a file fallback");
  console.log("  result       accepted only with this call's nonce; the elevated side is System32's powershell.exe");
  console.log(
    isWindows
      ? "  dacl         live pipe: the DACL contains only the owner, SYSTEM and Administrators"
      : "  dacl         not checked (Windows only)",
  );
  console.log(
    isWindows
      ? "  access       live pipe checked by Windows: ANONYMOUS LOGON denied, the owner allowed"
      : "  access       not checked (Windows only)",
  );
} finally {
  rmSync(dataDir, { recursive: true, force: true });
}
