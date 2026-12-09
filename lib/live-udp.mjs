/**
 * The server of a UDP-only match, found by a short Windows kernel network capture.
 *
 * Windows exposes no remote peer for a UDP socket: `Get-NetUDPEndpoint` and `netstat` have no
 * remote column, and the 5-tuple lives only in the kernel's network events. That trace needs
 * administrator rights - measured on this machine: `logman create trace` for
 * `Microsoft-Windows-Kernel-Network` answers "Zugriff verweigert" without them - so this
 * module never runs on its own. It is asked for, the user approves a prompt, and the capture
 * lasts a few seconds.
 *
 * What it reads: event 42 (UdpIp datagram sent, IPv4) from `Microsoft-Windows-Kernel-Network`.
 * Each event carries PID, size, daddr, saddr, dport and sport. Two details cost a measurement
 * to find and are pinned here: the ports arrive byte-swapped (a datagram to port 53 showed
 * 13568, which is 0x3500), and the addresses are 4 bytes that `BitConverter` turns back into
 * the dotted form. A capture of a real `1.1.1.1:53` send on this machine read back as
 * `1.1.1.1:53` after both fixes, with the sending process named.
 *
 * What it will not do: guess. A datagram from a process that is not a known game is dropped
 * (a VPN daemon or a browser sends UDP too), and a peer that saw fewer than `MIN_DATAGRAMS`
 * sends is dropped as a lookup rather than a match. An empty capture says so instead of
 * naming whatever talked the most.
 */
import net from "node:net";

import { gameProcess } from "./live.mjs";
import { runElevated } from "./ps.mjs";

/** How long the capture listens; long enough for a match to send, short enough to sit through. */
export const UDP_CAPTURE_SECONDS = 10;

/** A peer that sent fewer than this is a lookup or a keepalive, not the match server. */
export const MIN_DATAGRAMS = 5;

/** Why a prompt appears at all; every surface prints this sentence before asking. */
export const UDP_CAPTURE_NEEDS_ADMIN =
  "Windows does not show the remote peer of a UDP socket, so finding a UDP-only match needs a 10-second kernel network capture, and that needs administrator rights. Approve the prompt: nothing is changed, and the trace is removed when it ends.";

/** The capture ran and saw no game traffic: usually means no match is running yet. */
export const UDP_CAPTURE_EMPTY =
  "The 10-second capture saw no datagram from a game process. Start the match, then find the server again; or enter the server as host:port.";

/** The prompt was closed, so nothing was captured. */
export const UDP_CAPTURE_CANCELLED =
  "The administrator prompt was closed, so Windows did not run the capture and nothing was measured. Press Find UDP server again and approve the prompt, or enter the server as host:port.";

/** Windows refused the rights the capture needs. */
export const UDP_CAPTURE_REFUSED =
  "Windows did not grant the administrator rights the capture needs, so no UDP peer could be read. Enter the server as host:port instead.";

/**
 * The script the elevated PowerShell runs. It starts the trace, waits, stops it, aggregates
 * the sent datagrams per remote endpoint, and assigns `$result`, which the channel returns.
 */
export function udpCaptureScript(seconds = UDP_CAPTURE_SECONDS) {
  const take = Math.max(3, Math.min(30, Math.round(Number(seconds) || UDP_CAPTURE_SECONDS)));
  return `
$file = Join-Path $env:TEMP ('pinglab-udp-' + [guid]::NewGuid().ToString('N') + '.etl')
$name = 'PingLabUdpWatch'
$result = [ordered]@{ ok = $false; message = 'the capture did not finish' }
$started = $false
try {
  & logman stop $name -ets 2>$null | Out-Null
  & logman create trace $name -p 'Microsoft-Windows-Kernel-Network' 0x10 5 -o $file -ets | Out-Null
  $code = $LASTEXITCODE
  # Without rights the trace never starts (measured: exit 5 and "Zugriff verweigert" on this
  # machine). Say so at once instead of waiting out a window that records nothing. A throw
  # would not do it: with a silencing preference PowerShell carries on after the try block,
  # which once reported an empty capture as a success.
  if ($code -ne 0) {
    $result = [ordered]@{ ok = $false; message = ('logman could not start the trace (exit ' + $code + ')') }
  } else {
    $started = $true
    Start-Sleep -Seconds ${take}
    if (-not (Test-Path $file)) { $result = [ordered]@{ ok = $false; message = 'the trace wrote no file' } }
  }
} finally {
  if ($started) { & logman stop $name -ets 2>$null | Out-Null }
}
if ($started -and (Test-Path $file)) {
  try {
  $names = @{}
  Get-Process | ForEach-Object { $names[[int]$_.Id] = $_.ProcessName }
  $seen = @{}
  foreach ($e in (Get-WinEvent -Path $file -Oldest -ErrorAction Stop)) {
    if ($e.Id -ne 42) { continue }
    $p = $e.Properties
    $who = [int]$p[0].Value
    if ($who -le 4) { continue }
    $dip = ([BitConverter]::GetBytes([uint32]$p[2].Value) -join '.')
    $raw = [int]$p[4].Value
    $port = (($raw -band 255) * 256) + (($raw -shr 8) -band 255)
    if (-not $dip -or $port -lt 1) { continue }
    $key = '{0}:{1}' -f $dip, $port
    $entry = $seen[$key]
    if (-not $entry) {
      $entry = [ordered]@{ host = $dip; port = $port; datagrams = 0; process = [string]$names[$who]; pids = @() }
      $seen[$key] = $entry
    }
    $entry.datagrams = [int]$entry.datagrams + 1
    if ($entry.pids -notcontains $who) { $entry.pids += $who }
  }
  $peers = @($seen.Values | Sort-Object -Property datagrams -Descending | Select-Object -First 40)
  $result = [ordered]@{ ok = $true; seconds = ${take}; peers = $peers }
  } catch {
    $result = [ordered]@{ ok = $false; message = $_.Exception.Message }
  }
}
Remove-Item $file -Force -ErrorAction SilentlyContinue
`;
}

/** The rows of a capture answer, with anything that is not a public IPv4 peer dropped. */
export function parseUdpPeers(data) {
  const peers = Array.isArray(data?.peers) ? data.peers : [];
  return peers
    .map((peer) => ({
      host: String(peer?.host ?? "").trim(),
      port: Number(peer?.port),
      process: String(peer?.process ?? "").trim(),
      datagrams: Number(peer?.datagrams) || 0,
      pids: Array.isArray(peer?.pids) ? peer.pids.map(Number).filter(Number.isInteger) : [],
    }))
    .filter((peer) => net.isIP(peer.host) === 4)
    .filter((peer) => Number.isInteger(peer.port) && peer.port > 0 && peer.port < 65536)
    .filter((peer) => !/^(127\.|0\.0\.0\.0$|169\.254\.)/.test(peer.host));
}

/**
 * Only a game's stream is a match server: a known title's process, and enough datagrams that
 * a single lookup is not mistaken for the match. Most datagrams first, because a game sends
 * its state to one endpoint and a lookup once to another.
 */
export function rankUdpPeers(peers = []) {
  return peers
    .filter((peer) => peer.datagrams >= MIN_DATAGRAMS)
    .filter((peer) => gameProcess(peer.process))
    .sort((a, b) => b.datagrams - a.datagrams)
    .map((peer) => ({
      host: peer.host,
      port: peer.port,
      // The address the probes, the route lookup and the adapter counters use.
      ip: peer.host,
      process: peer.process,
      connections: peer.datagrams,
      datagrams: peer.datagrams,
      configured: false,
      label: null,
    }));
}

/**
 * Run the capture and return the ranked peers. `run` is injectable so the parse, the ranking
 * and the four answers can be checked without a prompt.
 */
export async function udpServers({ seconds = UDP_CAPTURE_SECONDS, run = runElevated } = {}) {
  const take = Math.max(3, Math.min(30, Math.round(Number(seconds) || UDP_CAPTURE_SECONDS)));
  let answer;
  try {
    answer = await run(udpCaptureScript(take), { timeout: (take + 150) * 1000 });
  } catch (error) {
    return {
      ok: false,
      reason: "failed",
      peers: [],
      message: `The capture did not run (${String(error?.message || error).trim()}). Enter the server as host:port instead.`,
    };
  }
  if (!answer?.ok) {
    const reason = answer?.cancelled ? "cancelled" : "refused";
    return {
      ok: false,
      reason,
      cancelled: Boolean(answer?.cancelled),
      peers: [],
      message:
        reason === "cancelled"
          ? UDP_CAPTURE_CANCELLED
          : answer?.data?.message
            ? `The capture failed inside Windows (${answer.data.message}). Enter the server as host:port instead.`
            : UDP_CAPTURE_REFUSED,
    };
  }
  if (answer.data?.ok === false) {
    const inside = String(answer.data.message || "no reason given").trim();
    // The script's own first failure is Windows refusing the trace: report that as a refusal,
    // with the sentence every surface already prints, instead of a raw HRESULT.
    if (/-2147024891|0x80070005|access is denied|Zugriff verweigert/i.test(inside)) {
      return { ok: false, reason: "refused", peers: [], message: UDP_CAPTURE_REFUSED };
    }
    return {
      ok: false,
      reason: "failed",
      peers: [],
      message: `The capture failed inside Windows (${inside}). Enter the server as host:port instead.`,
    };
  }
  const peers = rankUdpPeers(parseUdpPeers(answer.data));
  if (!peers.length) return { ok: false, reason: "no-udp", peers: [], seconds: take, message: UDP_CAPTURE_EMPTY };
  return { ok: true, seconds: take, peers };
}
