# ------------------------------------------------------------------- handlers

$btnRefresh.Add_Click({ Refresh-State })

$cmbAdapter.Add_SelectedIndexChanged({
    if ($script:fillingAdapter) { return }
    $i = $cmbAdapter.SelectedIndex
    if ($i -lt 0 -or $i -ge $script:adapterItems.Count) { return }
    Set-TargetAdapter $script:adapterItems[$i].alias
})

# Revealing virtual adapters never changes the target: it only offers them.
$chkVirtual.Add_CheckedChanged({
    $script:showVirtual = [bool]$chkVirtual.Checked
    Set-AdapterPickerItems
})
$btnPlan = $rowPlan.Button
$btnNic = $rowNic.Button
$btnNagle = $rowNagle.Button
$btnWifi = $rowWifi.Button
$btnOrder = $rowOrder.Button

$btnPlan.Add_Click({
    $action = if ($null -ne $script:lastTweak -and $script:lastTweak.planPower -eq 'off') { 'plan-power-on' } else { 'plan-power-off' }
    Send-Tweak $action
})
$btnNic.Add_Click({
    $action = if ($null -ne $script:lastTweak -and $script:lastTweak.nicPower -eq 'off') { 'nic-power-on' } else { 'nic-power-off' }
    Send-Tweak $action
})
$btnNagle.Add_Click({
    $action = if ($null -ne $script:lastTweak -and $script:lastTweak.nagleDisabled) { 'nagle-on' } else { 'nagle-off' }
    Send-Tweak $action
})
$btnWifi.Add_Click({
    $needsFix = $null -ne $script:lastTweak -and $null -ne $script:lastTweak.adapterTuning -and $script:lastTweak.adapterTuning.needsFix
    $action = if ($needsFix) { 'adapter-tuning-off' } else { 'adapter-tuning-on' }
    Send-Tweak $action
})
$btnOrder.Add_Click({
    $wo = $null
    if ($null -ne $script:lastTweak) { $wo = $script:lastTweak.wifiOrder }
    $revert = $null -ne $wo -and $wo.isFirst -and $wo.appliedByUs
    Send-Tweak $(if ($revert) { 'wifi-order-restore' } else { 'wifi-order-first' })
})

$btnDnsBench = $rowDns.Button
$btnDnsAuto = $rowDns.Button2

$btnDnsBench.Add_Click({ Invoke-DnsBenchmark })
$btnDnsAuto.Add_Click({ Send-Tweak 'dns-reset' })
$btnDnsRun.Add_Click({ Invoke-DnsBenchmark })
$btnDnsUse.Add_Click({ Send-Tweak 'dns-best' })
$btnDnsAutomatic.Add_Click({ Send-Tweak 'dns-reset' })

$btnPresetSafe.Add_Click({ Send-Tweak '' 'safe' })
$btnPresetLatency.Add_Click({ Send-Tweak '' 'latency' })

$btnRestore.Add_Click({
    $answer = [System.Windows.Forms.MessageBox]::Show('Restore every setting PingLab changed back to how it was?', 'PingLab', 'YesNo', 'Question')
    if ($answer -eq 'Yes') { Send-Tweak 'restore-all' }
})

$btnScan.Add_Click({
    Set-Status 'Scanning Wi-Fi...' 'info'
    $btnScan.Enabled = $false
    Send-Cmd 'wifi' @{} {
        param($r)
        $btnScan.Enabled = $true
        if (-not $r.ok) { Set-Status ('Scan failed: ' + $r.error) 'bad'; return }
        Update-Wifi $r.data
        $n = if ($null -ne $r.data.scan -and $r.data.scan.ok) { $r.data.scan.networks.Count } else { 0 }
        Set-Status ("Scan done - $n networks visible.") 'good'
        Log ("wifi rendered: {0} networks, {1} advice lines" -f $n, $r.data.advice.Count)
    }
})

# One latency test, with the UDP series the checkbox currently names. The button's Click calls
# exactly this function, and so does the headless self-test: a hidden WinForms button does not
# raise Click before the form is shown, so the handler body is what a click runs.
function Invoke-ProbeRun {
    # A second invocation while the first is in flight must not start another run with a
    # different series and overwrite the one already measuring.
    if ($script:probeRunning) {
        Log 'latency test ignored: one is already running'
        return
    }
    $script:probeRunning = $true
    $mode = if ($chkFullUdp.Checked) { 'full' } else { 'quick' }
    Set-Status ("Measuring latency ({0} UDP series) - this takes a few seconds..." -f $mode) 'info'
    $btnProbe.Enabled = $false
    $chkFullUdp.Enabled = $false
    Send-Cmd 'probe' @{ udpMode = $mode } {
        param($r)
        $script:probeRunning = $false
        $btnProbe.Enabled = $true
        $chkFullUdp.Enabled = $true
        if (-not $r.ok) { Set-Status ('Latency test failed: ' + $r.error) 'bad'; return }
        Update-Probe $r.data.probe $r.data.udpSentence
        Set-Status ("Latency test done - game avg {0} ms ({1} UDP series)." -f (N $r.data.probe.summary.gameAvgMs), $r.data.udpMode) 'good'
    }
}

$btnProbe.Add_Click({ Invoke-ProbeRun })

$btnBloat.Add_Click({
    Set-Status 'Loading the line with downloads, then uploads - about 15 seconds...' 'info'
    $btnBloat.Enabled = $false
    Send-Cmd 'bloat' @{ seconds = 6 } {
        param($r)
        $btnBloat.Enabled = $true
        if (-not $r.ok) { Set-Status ('Bufferbloat test failed: ' + $r.error) 'bad'; return }
        Update-Bloat $r.data.bloat
        if ($r.data.bloat.overallGrade -eq 'n/a') { Set-Status ('Bufferbloat not measurable: ' + $r.data.verdict) 'warn' }
        else { Set-Status ("Bufferbloat done - worst direction grade {0}." -f $r.data.bloat.overallGrade) 'good' }
        Refresh-State
    }
})

$btnSoakStart.Add_Click({
    $minutes = [int]$numMinutes.Value
    Set-Status "Starting a $minutes minute soak..." 'info'
    Send-Cmd 'soakStart' @{ minutes = $minutes } {
        param($r)
        if (-not $r.ok) { Set-Status ('Could not start the soak: ' + $r.error) 'bad'; return }
        Update-SoakProgress $r.data.soak
        Set-Status "Soak running - $minutes min. Samples are written to the database as they arrive." 'good'
    }
})

$btnSoakStop.Add_Click({
    Send-Cmd 'soakStop' @{} {
        param($r)
        if (-not $r.ok) { Set-Status ('Error: ' + $r.error) 'bad'; return }
        Set-Status 'Stopping the soak - the summary is being written.' 'warn'
    }
})


# ------------------------------------------------------------------ live tab
# The functions the Live tab's buttons call, so the headless self-test drives the same path a
# click does (a hidden WinForms button does not raise Click before the form is shown).
function Invoke-LiveStart {
    $hostText = $txtLiveHost.Text.Trim()
    $startArgs = @{ seconds = [int]$numLiveMinutes.Value * 60 }
    if ($hostText) {
        $m = [regex]::Match($hostText, '^(.+):(\d{1,5})$')
        if (-not $m.Success) {
            Set-Status 'Enter the server as host:port, for example 203.0.113.9:27015.' 'bad'
            return
        }
        $startArgs['host'] = $m.Groups[1].Value
        $startArgs['port'] = [int]$m.Groups[2].Value
    }
    if ($startArgs.ContainsKey('host')) { Set-Status "Starting the live watch on $hostText..." 'info' }
    else { Set-Status 'Finding the match server...' 'info' }
    $btnLiveStart.Enabled = $false
    Send-Cmd 'liveStart' $startArgs {
        param($r)
        if (-not $r.ok) {
            $btnLiveStart.Enabled = $true
            Set-Status ('Live watch failed: ' + $r.error) 'bad'
            return
        }
        Update-Live $r.data.live
        if (-not $r.data.started.ok) {
            # No game detected, a bad port or an unreadable table: the engine's sentence, shown.
            Set-Status ([string]$r.data.message) 'warn'
            Log ('live start refused: ' + [string]$r.data.started.reason)
            return
        }
        Set-Status ("Watching {0}:{1}. Stop ends it early; the samples stay on screen." -f $r.data.live.target.host, $r.data.live.target.port) 'good'
    }
}

function Invoke-LiveFindUdp {
    Set-Status 'Finding a UDP-only match server - a 10 s capture needs the administrator prompt...' 'info'
    $btnLiveFindUdp.Enabled = $false
    Send-Cmd 'liveStart' @{ findUdp = $true; seconds = [int]$numLiveMinutes.Value * 60 } {
        param($r)
        $btnLiveFindUdp.Enabled = $true
        if (-not $r.ok) {
            Set-Status ('Live watch failed: ' + $r.error) 'bad'
            return
        }
        Update-Live $r.data.live
        if (-not $r.data.started.ok) {
            # A closed prompt, a refusal or an empty capture: the engine's own sentence, shown.
            Set-Status ([string]$r.data.message) 'warn'
            Log ('live udp refused: ' + [string]$r.data.started.reason)
            return
        }
        Set-Status ("Watching {0}:{1}. Stop ends it early; the samples stay on screen." -f $r.data.live.target.host, $r.data.live.target.port) 'good'
    }
}

function Invoke-LiveStop {
    Send-Cmd 'liveStop' @{} {
        param($r)
        if (-not $r.ok) { Set-Status ('Error: ' + $r.error) 'bad'; return }
        Update-Live $r.data.live
        Set-Status ([string]$r.data.message) 'warn'
    }
}

function Invoke-LiveRegions {
    Set-Status 'Comparing the route to each game region...' 'info'
    $btnLiveRegions.Enabled = $false
    Send-Cmd 'liveRegions' @{} {
        param($r)
        $btnLiveRegions.Enabled = $true
        if (-not $r.ok) { Set-Status ('Region comparison failed: ' + $r.error) 'bad'; return }
        if ($null -ne $r.data.live) { Update-Live $r.data.live }
        if (-not $r.data.ok) { Set-Status ([string]$r.data.message) 'bad'; return }
        $script:liveRegions = $r.data.regions
        if ($null -ne $r.data.live) { Set-LiveText $r.data.live }
        Set-Status ([string]$r.data.regions.verdict) 'good'
    }
}

function Invoke-LiveTrace {
    Set-Status 'Tracing the route...' 'info'
    $btnLiveTrace.Enabled = $false
    Send-Cmd 'liveTrace' @{} {
        param($r)
        $btnLiveTrace.Enabled = $true
        if (-not $r.ok) { Set-Status ('Route trace failed: ' + $r.error) 'bad'; return }
        if ($null -ne $r.data.live) { Update-Live $r.data.live }
        if (-not $r.data.ok) { Set-Status ([string]$r.data.message) 'bad'; return }
        $script:liveTrace = $r.data.trace
        if ($null -ne $r.data.live) { Set-LiveText $r.data.live }
        Set-Status ([string]$r.data.trace.sentence) 'good'
    }
}

$btnLiveStart.Add_Click({ Invoke-LiveStart })
$btnLiveFindUdp.Add_Click({ Invoke-LiveFindUdp })
$btnLiveStop.Add_Click({ Invoke-LiveStop })
$btnLiveRegions.Add_Click({ Invoke-LiveRegions })
$btnLiveTrace.Add_Click({ Invoke-LiveTrace })
