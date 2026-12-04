# ------------------------------------------------- headless adapter self-test
# The shipped window built but not shown, driven against the real bridge and fake Windows by
# lib/gui-adapter.test.mjs. Every step goes through the control or handler a click would use,
# so the picker, the rows and the restore-point list are exercised, not a copy of their logic.
function Wait-Gui([scriptblock]$cond, [int]$timeoutMs = 30000) {
    $until = (Get-Date).AddMilliseconds($timeoutMs)
    while ($true) {
        Poll-Bridge
        [System.Windows.Forms.Application]::DoEvents()
        if (& $cond) { return $true }
        if ((Get-Date) -gt $until) { return $false }
        Start-Sleep -Milliseconds 40
    }
}

function Invoke-GuiAdapterSelfTest {
    $checks = [ordered]@{}
    function Note([string]$name, [bool]$ok, [string]$detail) {
        $checks[$name] = [pscustomobject]@{ ok = $ok; detail = $detail }
    }

    # The picker is filled synchronously by the state callback, so waiting for the items (not
    # only for the raw choice list) means the checks below read a finished picker. The detail
    # names what did arrive, which is what a CI failure needs to be diagnosable.
    if (-not (Wait-Gui { @($script:adapterItems).Count -gt 0 -and $null -ne $script:targetAlias })) {
        $first = @($script:adapterChoices) | Select-Object -First 1
        $sample = if ($null -ne $first) { $first | ConvertTo-Json -Compress -Depth 3 } else { 'none' }
        Note 'state' $false ("choices=$(@($script:adapterChoices).Count) items=$(@($script:adapterItems).Count) target=$($script:targetAlias) first=$sample")
        return $checks
    }

    $aliases = @($script:adapterItems | ForEach-Object { $_.alias })
    $virtual = @($script:adapterChoices | Where-Object { $_.virtual } | ForEach-Object { $_.alias })
    $note = [string]$lblAdapterNote.Text
    $shown = if ($cmbAdapter.SelectedIndex -ge 0) { $script:adapterItems[$cmbAdapter.SelectedIndex].alias } else { '' }
    Note 'preselected' (([string]$script:targetAlias -eq 'WLAN') -and ($shown -eq 'WLAN')) ("target=$($script:targetAlias) shown=$shown")
    Note 'physical-only' (($aliases -notcontains 'Tailscale') -and $virtual.Count -gt 0) ("shown=$($aliases -join ',') virtual=$($virtual -join ',')")
    Note 'vpn-note' (($note -match 'virtual adapter') -and ($note -match 'WLAN')) $note

    # Ticking the box reveals the VPN adapter without moving the target.
    $chkVirtual.Checked = $true
    $revealed = @($script:adapterItems | ForEach-Object { $_.alias })
    $still = if ($cmbAdapter.SelectedIndex -ge 0) { $script:adapterItems[$cmbAdapter.SelectedIndex].alias } else { '' }
    Note 'revealed' (($revealed -contains 'Tailscale') -and ($still -eq 'WLAN')) ("shown=$($revealed -join ',') shown-selected=$still")

    # Choosing from the picker goes through the same handler a click does.
    $index = -1
    for ($i = 0; $i -lt $script:adapterItems.Count; $i++) {
        if ($script:adapterItems[$i].alias -eq 'Ethernet 2') { $index = $i; break }
    }
    if ($index -lt 0) {
        Note 'switch' $false 'Ethernet 2 is not offered'
        return $checks
    }
    $cmbAdapter.SelectedIndex = $index
    $switched = Wait-Gui { ([string]$script:targetAlias -eq 'Ethernet 2') -and ($null -ne $script:lastTweak) -and ([string]$script:lastTweak.alias -eq 'Ethernet 2') }
    $saved = ''
    try { $saved = [string](Get-Content (Join-Path $script:dataDir 'config.json') -Raw | ConvertFrom-Json).adapter } catch { }
    Note 'switch-persisted' ($switched -and ($saved -eq 'Ethernet 2')) ("target=$($script:targetAlias) saved=$saved")

    # An apply names the chosen adapter, and the restore point it lands says so too. The power
    # plan is the row the fake Windows records a write for, so the read-back can agree.
    Send-Tweak 'plan-power-off'
    $landed = Wait-Gui { @($lvRestore.Items | Where-Object { $_.Text -like 'Wireless*' }).Count -gt 0 }
    $restoreRow = @($lvRestore.Items | Where-Object { $_.Text -like 'Wireless*' } | Select-Object -First 1)
    $restoreAlias = if ($restoreRow.Count -eq 1) { [string]$restoreRow[0].SubItems[1].Text } else { '' }
    $planOff = ($null -ne $script:lastTweak) -and ([string]$script:lastTweak.planPower -eq 'off')
    Note 'apply-chosen-adapter' ($landed -and ($restoreAlias -like 'Ethernet 2*') -and $planOff) ("restore=$restoreAlias plan=$($script:lastTweak.planPower) status=$($lblStatus.Text)")
    Note 'rows-named' ([string]$rowPlan.Hint.Text -match 'Ethernet 2') ([string]$rowPlan.Hint.Text)

    # A name the machine does not have is refused and changes nothing.
    $before = ''
    try { $before = [string](Get-Content (Join-Path $script:dataDir 'config.json') -Raw | ConvertFrom-Json).adapter } catch { }
    Set-TargetAdapter 'Nope 0'
    $refused = Wait-Gui { [string]$lblStatus.Text -like 'Adapter not changed:*' }
    $after = ''
    try { $after = [string](Get-Content (Join-Path $script:dataDir 'config.json') -Raw | ConvertFrom-Json).adapter } catch { }
    $backOnSaved = ($cmbAdapter.SelectedIndex -ge 0) -and ($script:adapterItems[$cmbAdapter.SelectedIndex].alias -eq 'Ethernet 2')
    Note 'refused' ($refused -and ($before -eq $after) -and ($after -eq 'Ethernet 2') -and $backOnSaved -and ([string]$script:targetAlias -eq 'Ethernet 2')) ("status=$($lblStatus.Text) saved=$after")

    return $checks
}

function Invoke-GuiDnsSelfTest {
    $checks = [ordered]@{}
    function Note([string]$name, [bool]$ok, [string]$detail) {
        $checks[$name] = [pscustomobject]@{ ok = $ok; detail = $detail }
    }

    if (-not (Wait-Gui { $null -ne $script:lastTweak })) {
        Note 'state' $false ("target=$($script:targetAlias) tweak=$($null -ne $script:lastTweak) status=$($lblStatus.Text)")
        return [ordered]@{ ok = $false; checks = $checks }
    }

    $script:dnsDone = $false
    $script:dnsWinner = $null
    # The function the DNS buttons' Click handlers call; a hidden WinForms button does not
    # raise Click (CanSelect is false before the form is shown), so the handler body is run
    # directly here. The test still reads the filled controls, not the answer object.
    Invoke-DnsBenchmark
    $finished = Wait-Gui { $script:dnsDone -eq $true } 60000
    $rows = @($lvDns.Items | ForEach-Object {
        [pscustomobject]@{
            label = [string]$_.Text
            median = [string]$_.SubItems[1].Text
            worst = [string]$_.SubItems[2].Text
            answered = [string]$_.SubItems[3].Text
            note = [string]$_.SubItems[4].Text
        }
    })
    Note 'benchmark' ($finished -and ($rows.Count -gt 0)) ("rows=$($rows.Count) status=$($lblStatus.Text)")
    return [ordered]@{
        ok = ($finished -and ($rows.Count -gt 0))
        rows = $rows
        verdict = [string]$lblDnsVerdict.Text
        current = [string]$lblDnsCurrent.Text
        winnerId = if ($null -ne $script:dnsWinner) { [string]$script:dnsWinner.id } else { $null }
        checks = $checks
    }
}

# ------------------------------------------------------------ headless probe labels
# One synthetic probe result through the shipped Update-Probe: the grid and the summary line
# are read back from the real controls, so the four UDP stages are checked as the window
# draws them, without needing a game server or a network.
function Invoke-GuiProbeSelfTest {
    $udp = @(
        [pscustomobject]@{ label = 'Complete'; state = 'answered'; avg = 40; p95 = 42; jitter = 1; loss = 0; challenged = $true; sent = 3; replies = 3 }
        [pscustomobject]@{ label = 'Partial'; state = 'challenge'; challengeAvgMs = 12.5; avg = $null; p95 = $null; jitter = $null; loss = $null; sent = 5; replies = 0 }
        [pscustomobject]@{ label = 'Closed'; state = 'closed'; pathMs = 25; avg = $null; p95 = $null; jitter = $null; loss = $null; sent = 2; replies = 0 }
        [pscustomobject]@{ label = 'Silent'; state = 'silent'; avg = $null; p95 = $null; jitter = $null; loss = $null; sent = 10; replies = 0 }
        [pscustomobject]@{ label = 'Mismatched'; state = 'mismatched'; avg = $null; p95 = $null; jitter = $null; loss = $null; sent = 4; replies = 0 }
        [pscustomobject]@{ label = 'Unexpected'; state = 'unexpected'; avg = $null; p95 = $null; jitter = $null; loss = $null; sent = 4; replies = 0 }
    )
    $summaryUdp = [pscustomobject]@{
        targets = 6; answered = 1; challenge = 1; closed = 1; silent = 1; mismatched = 1; unexpected = 1
        serviceMs = 40; challengeMs = 12.5; loss = 0; pathMs = 25
        probes = 20; replies = 10; replyRate = 50; unanswered = 10
    }
    $p = [pscustomobject]@{
        results = @([pscustomobject]@{ label = 'Game TCP'; avg = 30; p95 = 35; jitter = 2; loss = 0 })
        udp = $udp
        summary = [pscustomobject]@{
            gameAvgMs = 30; gameJitter = 2; gameLoss = 0; reachable = 1; endpoints = 1
            transport = $null; udp = $summaryUdp
        }
    }
    # The sentence the bridge hands the window (built in lib/report.mjs), with all three UDP
    # facts in it, so the self-test proves the window shows the reply rate and the unanswered
    # count, not only its own compact summary line.
    $sentence = 'UDP: 1 of 6 game endpoint(s) answered the probe - 50% of probes completed, 40 ms average, 0% of replies lost; 10 of 20 probes produced no completed reply.'
    Update-Probe $p $sentence
    $rows = @($lvProbe.Items | ForEach-Object {
        [pscustomobject]@{
            text = [string]$_.Text
            cells = @($_.SubItems | Select-Object -Skip 1 | ForEach-Object { [string]$_.Text })
        }
    })
    $synthSummary = [string]$lblProbeSummary.Text
    $synthSentence = [string]$txtProbeUdp.Text

    # Then the switch itself, as a user drives it: flip the real checkbox and run the button's
    # own handler. That measures the loopback endpoint the test wrote into config.json, so the
    # request, the answer and the controls are all the production path.
    $switch = Invoke-GuiProbeSwitchTest

    return [ordered]@{
        rows = $rows
        summary = $synthSummary
        udpSentence = $synthSentence
        switch = $switch
    }
}

# The udpMode of every latency answer the engine sent back, in arrival order.
function Get-BridgeProbeModes {
    for ($attempt = 0; $attempt -lt 20; $attempt++) {
        try {
            $text = [System.IO.File]::ReadAllText($script:outFile)
            $modes = @()
            foreach ($line in ($text -split "`n")) {
                if ([string]::IsNullOrWhiteSpace($line)) { continue }
                try { $obj = $line | ConvertFrom-Json } catch { continue }
                if ($null -eq $obj.data) { continue }
                if ($null -eq $obj.data.udpMode) { continue }
                if ($null -eq $obj.data.probe) { continue }
                $modes += [string]$obj.data.udpMode
            }
            return $modes
        } catch {
            Start-Sleep -Milliseconds 100
        }
    }
    return @()
}

function Invoke-GuiProbeSwitchTest {
    $result = [ordered]@{
        locked = $false
        completed = $false
        full = [ordered]@{ cell = ''; status = '' }
        quick = [ordered]@{ cell = ''; status = '' }
        requests = @()
    }
    # The reply column of the first UDP row: probes completed out of those sent.
    $repliedCell = {
        $row = @($lvProbe.Items | Where-Object { $_.Text -like 'UDP:*' } | Select-Object -First 1)
        if ($row.Count -eq 0) { return '' }
        return [string]$row[0].SubItems[5].Text
    }

    # A real state change on the real control, then the handler the button's Click runs.
    $chkFullUdp.Checked = $true
    Invoke-ProbeRun
    # Both controls must be locked while it runs - and a repeated invocation, which is what a
    # double click or a queued event does, must not start a second run.
    $result.locked = (-not $btnProbe.Enabled) -and (-not $chkFullUdp.Enabled)
    # Deliberately introduce the contradiction: flip the switch mid-run and invoke again.
    # A second run would change the series and overwrite the one already measuring.
    $chkFullUdp.Checked = $false
    Invoke-ProbeRun
    $fullDone = Wait-Gui { -not $script:probeRunning } 60000
    $result.full.cell = & $repliedCell
    $result.full.status = [string]$lblStatus.Text

    # Back to quick through the same checkbox and the same handler.
    $chkFullUdp.Checked = $false
    Invoke-ProbeRun
    $quickDone = Wait-Gui { -not $script:probeRunning } 30000
    $result.quick.cell = & $repliedCell
    $result.quick.status = [string]$lblStatus.Text
    $result.completed = $fullDone -and $quickDone
    $result.requests = @(Get-BridgeProbeModes)
    return $result
}


# ---------------------------------------------------------------- headless live tab
# The Live tab built but not shown, driven against the real bridge and a loopback host the test
# process keeps answering on TCP and UDP. A hidden WinForms button does not raise Click, so the
# handler bodies are called directly; every value asserted is read back from the controls.
function Invoke-GuiLiveSelfTest {
    $checks = [ordered]@{}
    function Note([string]$name, [bool]$ok, [string]$detail) {
        $checks[$name] = [pscustomobject]@{ ok = $ok; detail = $detail }
    }

    $target = [string]$env:PINGLAB_LIVE_TEST_TARGET
    $m = [regex]::Match($target, '^(.+):(\d{1,5})$')
    if (-not $m.Success) {
        Note 'target' $false ("PINGLAB_LIVE_TEST_TARGET is '$target'")
        return $checks
    }

    # Two shapes of watch are asserted: figures when handshakes complete, the engine's sentence
    # when none does (a port with no listener). PINGLAB_LIVE_TEST_EXPECT names which.
    $expect = [string]$env:PINGLAB_LIVE_TEST_EXPECT

    $script:liveDone = $false
    $script:liveRegions = $null
    $script:liveTrace = $null
    # Five seconds is the session's minimum: long enough for several real samples, short enough
    # for a test, and it ends by itself so "finished" is exercised rather than only "stopped".
    $startArgs = @{ host = $m.Groups[1].Value; port = [int]$m.Groups[2].Value; seconds = 5 }
    Send-Cmd 'liveStart' $startArgs {
        param($r)
        $script:liveDone = $true
        if (-not $r.ok) { Log ('liveStart failed: ' + $r.error); return }
        Update-Live $r.data.live
        Log ("live start: started={0} running={1} ticks={2}" -f $r.data.started.ok, $r.data.live.running, $r.data.live.ticks)
    }
    $started = Wait-Gui { $script:liveDone } 20000
    $startText = [string]$lblLiveSummary.Text

    # Poll the way the timer does until the short watch ends.
    $script:liveDone = $false
    $until = (Get-Date).AddSeconds(30)
    while (-not $script:liveDone -and (Get-Date) -lt $until) {
        Send-Cmd 'liveStatus' @{} {
            param($r)
            if (-not $r.ok) { return }
            Update-Live $r.data.live
            if (-not $r.data.live.running) { $script:liveDone = $true }
        }
        $inner = (Get-Date).AddSeconds(3)
        while ($script:inflight -gt 0 -and (Get-Date) -lt $inner) {
            Poll-Bridge
            [System.Windows.Forms.Application]::DoEvents()
            Start-Sleep -Milliseconds 40
        }
        Start-Sleep -Milliseconds 200
    }

    $rows = @($lvLive.Items | ForEach-Object {
        [pscustomobject]@{
            time = [string]$_.Text
            tcp = [string]$_.SubItems[1].Text
            udp = [string]$_.SubItems[2].Text
            state = [string]$_.SubItems[3].Text
        }
    })
    Note 'watch' ($started -and $script:liveDone -and $rows.Count -ge 2) ("started=$started finished=$($script:liveDone) rows=$($rows.Count) start=$startText")
    if ($expect -eq 'no-handshake') {
        # No handshake completed: the panel must carry the engine's sentence, and the TCP line
        # must offer no figure at all (a dash beside "ms" is the defect this mode guards).
        $panel = [string]$txtLive.Text
        Note 'no-handshake' ($panel -match 'TCP path: no handshake completed, \d+ refused') $panel
        Note 'no-figures' ($panel -notmatch 'TCP path: avg') 'the TCP line carries no figure'
        Note 'states' (@($rows | Where-Object { $_.tcp -match '^[a-z]+$' }).Count -eq $rows.Count) ("tcp cells: " + (($rows | Select-Object -First 4 | ForEach-Object { $_.tcp }) -join ','))
    } else {
        Note 'numbers' (@($rows | Where-Object { $_.tcp -match '^\d+\.\d$' }).Count -ge 2) ("tcp cells: " + (($rows | Select-Object -First 4 | ForEach-Object { $_.tcp }) -join ','))
    }
    Note 'summary' ([string]$lblLiveSummary.Text -match 'finished after \d+ samples') ([string]$lblLiveSummary.Text)
    Note 'caveat' ([string]$txtLive.Text -match 'unanswered, not as packet loss') 'the loss caveat is shown'
    Note 'buttons' ((-not $btnLiveStop.Enabled) -and $btnLiveStart.Enabled) ("start=$($btnLiveStart.Enabled) stop=$($btnLiveStop.Enabled)")

    # A real tracert run to loopback: the route table and the jump sentence, no internet needed.
    $script:liveTraceDone = $false
    Send-Cmd 'liveTrace' @{ host = '127.0.0.1' } {
        param($r)
        $script:liveTraceDone = $true
        if (-not $r.ok) { Log ('liveTrace failed: ' + $r.error); return }
        if ($null -ne $r.data.live) { Update-Live $r.data.live }
        if ($r.data.ok) {
            $script:liveTrace = $r.data.trace
            Set-LiveText $r.data.live
        }
    }
    $traced = Wait-Gui { $script:liveTraceDone } 90000
    $hops = if ($null -ne $script:liveTrace) { @($script:liveTrace.hops) } else { @() }
    Note 'trace' ($traced -and $null -ne $script:liveTrace -and ([string]$txtLive.Text -match 'Route to 127\.0\.0\.1')) ("traced=$traced hops=$($hops.Count) sentence=$($script:liveTrace.sentence)")

    return [ordered]@{
        rows = $rows
        summary = [string]$lblLiveSummary.Text
        text = [string]$txtLive.Text
        started = $started
        trace = $script:liveTrace
        checks = $checks
    }
}
