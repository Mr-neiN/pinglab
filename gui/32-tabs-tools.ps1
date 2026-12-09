# -------------------------------------------------------------------- tab: wifi

$tabWifi = New-Tab 'Wi-Fi'
$tlpWifi = New-Object System.Windows.Forms.TableLayoutPanel
$tlpWifi.Dock = 'Fill'
$tlpWifi.ColumnCount = 1
$tlpWifi.RowCount = 3
[void]$tlpWifi.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 40)))
[void]$tlpWifi.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Percent, 48)))
[void]$tlpWifi.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Percent, 52)))

$panelWifiTop = New-Object System.Windows.Forms.Panel
$panelWifiTop.Dock = 'Fill'
$btnScan = New-Button 'Scan channels' 150
$btnScan.Location = New-Object System.Drawing.Point(0, 4)
$panelWifiTop.Controls.Add($btnScan)
$tlpWifi.Controls.Add($panelWifiTop, 0, 0)

$lvWifi = New-Grid @('Network', 'Band', 'Channel', 'Signal') @(340, 110, 90, 90)
$tlpWifi.Controls.Add($lvWifi, 0, 1)

$txtAdvice = New-Object System.Windows.Forms.RichTextBox
$txtAdvice.Dock = 'Fill'
$txtAdvice.ReadOnly = $true
$txtAdvice.BackColor = [System.Drawing.Color]::White
$txtAdvice.BorderStyle = 'FixedSingle'
$txtAdvice.Font = New-Object System.Drawing.Font('Segoe UI', 9)
$tlpWifi.Controls.Add($txtAdvice, 0, 2)
$tabWifi.Controls.Add($tlpWifi)
[void]$tabs.TabPages.Add($tabWifi)

# ----------------------------------------------------------------- tab: latency

$tabLatency = New-Tab 'Latency'
$tlpLatency = New-Object System.Windows.Forms.TableLayoutPanel
$tlpLatency.Dock = 'Fill'
$tlpLatency.ColumnCount = 1
$tlpLatency.RowCount = 5
[void]$tlpLatency.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 40)))
[void]$tlpLatency.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Percent, 100)))
[void]$tlpLatency.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 30)))
[void]$tlpLatency.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 58)))
[void]$tlpLatency.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 30)))

$panelLatencyTop = New-Object System.Windows.Forms.Panel
$panelLatencyTop.Dock = 'Fill'
$btnProbe = New-Button 'Run latency test' 160
$btnProbe.Location = New-Object System.Drawing.Point(0, 4)
$panelLatencyTop.Controls.Add($btnProbe)
$btnBloat = New-Button 'Run bufferbloat test' 180
$btnBloat.Location = New-Object System.Drawing.Point(170, 4)
$panelLatencyTop.Controls.Add($btnBloat)
# The same quick/full switch the page and the terminal's `u` key set: it only decides how many
# UDP probes the next latency test sends. Quick stays the default.
$chkFullUdp = New-Object System.Windows.Forms.CheckBox
$chkFullUdp.Text = 'Full UDP series (all 10 probes)'
$chkFullUdp.AutoSize = $true
$chkFullUdp.Checked = $false
$chkFullUdp.Location = New-Object System.Drawing.Point(362, 9)
$panelLatencyTop.Controls.Add($chkFullUdp)
$tlpLatency.Controls.Add($panelLatencyTop, 0, 0)

# The last column is the unconditional count: probes that completed out of those sent. It is
# what makes the quick/full series visible per endpoint, and it never hides the conditional
# loss figure next to it.
$lvProbe = New-Grid @('Endpoint', 'avg ms', 'p95 ms', 'jitter ms', 'loss % of replies', 'probes replied') @(280, 90, 90, 90, 120, 110)
$tlpLatency.Controls.Add($lvProbe, 0, 1)

$lblProbeSummary = New-Object System.Windows.Forms.Label
$lblProbeSummary.Dock = 'Fill'
$lblProbeSummary.TextAlign = 'MiddleLeft'
$lblProbeSummary.Text = ''
$tlpLatency.Controls.Add($lblProbeSummary, 0, 2)

# The UDP sentence comes from the bridge, built once in lib/report.mjs: reply rate, conditional
# loss and unanswered probes read here exactly as they do on the page and in the terminal. A
# read-only box keeps the whole sentence selectable and scrollable instead of clipping it.
$txtProbeUdp = New-Object System.Windows.Forms.RichTextBox
$txtProbeUdp.Dock = 'Fill'
$txtProbeUdp.ReadOnly = $true
$txtProbeUdp.BorderStyle = 'None'
$txtProbeUdp.BackColor = [System.Drawing.Color]::FromArgb(250, 250, 250)
$txtProbeUdp.Font = New-Object System.Drawing.Font('Segoe UI', 9)
$txtProbeUdp.ScrollBars = 'Vertical'
$txtProbeUdp.Text = ''
$tlpLatency.Controls.Add($txtProbeUdp, 0, 3)

$lblBloat = New-Object System.Windows.Forms.Label
$lblBloat.Dock = 'Fill'
$lblBloat.TextAlign = 'MiddleLeft'
$lblBloat.Text = ''
$tlpLatency.Controls.Add($lblBloat, 0, 4)
$tabLatency.Controls.Add($tlpLatency)
[void]$tabs.TabPages.Add($tabLatency)

# --------------------------------------------------------------------- tab: dns
# The same benchmark the terminal and the page run: the button sends the bridge's `dns`
# command, and the table, verdict and winner come back from lib/dns.mjs and lib/report.mjs.
# This tab only draws them, so the three surfaces cannot disagree about what was measured.

$tabDns = New-Tab 'DNS'
$tlpDns = New-Object System.Windows.Forms.TableLayoutPanel
$tlpDns.Dock = 'Fill'
$tlpDns.ColumnCount = 1
$tlpDns.RowCount = 4
[void]$tlpDns.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 40)))
[void]$tlpDns.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Percent, 100)))
[void]$tlpDns.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 46)))
[void]$tlpDns.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 26)))

$panelDnsTop = New-Object System.Windows.Forms.Panel
$panelDnsTop.Dock = 'Fill'
$btnDnsRun = New-Button 'Benchmark resolvers' 180
$btnDnsRun.Location = New-Object System.Drawing.Point(0, 4)
$panelDnsTop.Controls.Add($btnDnsRun)
$btnDnsUse = New-Button 'Use winner' 130
$btnDnsUse.Location = New-Object System.Drawing.Point(190, 4)
$btnDnsUse.Enabled = $false
$panelDnsTop.Controls.Add($btnDnsUse)
$btnDnsAutomatic = New-Button 'Automatic (router)' 160
$btnDnsAutomatic.Location = New-Object System.Drawing.Point(330, 4)
$panelDnsTop.Controls.Add($btnDnsAutomatic)
$tlpDns.Controls.Add($panelDnsTop, 0, 0)

$lvDns = New-Grid @('Resolver', 'median ms', 'worst ms', 'answered', 'note') @(220, 100, 100, 100, 260)
$tlpDns.Controls.Add($lvDns, 0, 1)

$lblDnsVerdict = New-Object System.Windows.Forms.Label
$lblDnsVerdict.Dock = 'Fill'
$lblDnsVerdict.AutoSize = $false
$lblDnsVerdict.TextAlign = 'MiddleLeft'
$lblDnsVerdict.Text = 'Run the benchmark to compare the resolvers PingLab knows; it changes nothing on its own.'
$tlpDns.Controls.Add($lblDnsVerdict, 0, 2)

$lblDnsCurrent = New-Object System.Windows.Forms.Label
$lblDnsCurrent.Dock = 'Fill'
$lblDnsCurrent.TextAlign = 'MiddleLeft'
$lblDnsCurrent.ForeColor = [System.Drawing.Color]::FromArgb(120, 120, 120)
$lblDnsCurrent.Text = 'Current: automatic'
$tlpDns.Controls.Add($lblDnsCurrent, 0, 3)
$tabDns.Controls.Add($tlpDns)
[void]$tabs.TabPages.Add($tabDns)

# -------------------------------------------------------------------- tab: soak

$tabSoak = New-Tab 'Soak test'
$tlpSoak = New-Object System.Windows.Forms.TableLayoutPanel
$tlpSoak.Dock = 'Fill'
$tlpSoak.ColumnCount = 1
$tlpSoak.RowCount = 3
[void]$tlpSoak.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 72)))
[void]$tlpSoak.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Percent, 100)))
[void]$tlpSoak.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 30)))

$panelSoakTop = New-Object System.Windows.Forms.Panel
$panelSoakTop.Dock = 'Fill'

$lblMinutes = New-Object System.Windows.Forms.Label
$lblMinutes.Text = 'Minutes'
$lblMinutes.AutoSize = $true
$lblMinutes.Location = New-Object System.Drawing.Point(0, 10)
$panelSoakTop.Controls.Add($lblMinutes)

$numMinutes = New-Object System.Windows.Forms.NumericUpDown
$numMinutes.Minimum = 1
$numMinutes.Maximum = 60
$numMinutes.Value = 10
$numMinutes.Width = 60
$numMinutes.Location = New-Object System.Drawing.Point(58, 8)
$panelSoakTop.Controls.Add($numMinutes)

$btnSoakStart = New-Button 'Start soak' 110
$btnSoakStart.Location = New-Object System.Drawing.Point(132, 6)
$panelSoakTop.Controls.Add($btnSoakStart)

$btnSoakStop = New-Button 'Stop' 80
$btnSoakStop.Location = New-Object System.Drawing.Point(250, 6)
$btnSoakStop.Enabled = $false
$panelSoakTop.Controls.Add($btnSoakStop)

$progress = New-Object System.Windows.Forms.ProgressBar
$progress.Location = New-Object System.Drawing.Point(0, 42)
$progress.Width = 560
$progress.Height = 18
$progress.Anchor = 'Left,Top,Right'
$panelSoakTop.Controls.Add($progress)

$tlpSoak.Controls.Add($panelSoakTop, 0, 0)

$lvSoak = New-Grid @('Target', 'avg', 'p95', 'p99', 'jitter', 'loss %', 'spikes') @(280, 80, 80, 80, 80, 80, 80)
$tlpSoak.Controls.Add($lvSoak, 0, 1)

$lblSoakSummary = New-Object System.Windows.Forms.Label
$lblSoakSummary.Dock = 'Fill'
$lblSoakSummary.TextAlign = 'MiddleLeft'
$tlpSoak.Controls.Add($lblSoakSummary, 0, 2)
$tabSoak.Controls.Add($tlpSoak)
[void]$tabs.TabPages.Add($tabSoak)


# -------------------------------------------------------------------- tab: live
# The live watch the terminal's `l` view and the page's "Live match" card use. It draws the
# shared session from lib/live-session.mjs: the server being watched, one row per probe, the
# jitter/spike/loss summary, the region comparison and the route. Nothing is probed until the
# Start button is pressed, and Stop ends the watch with the samples so far still on screen.

$tabLive = New-Tab 'Live'
$tlpLive = New-Object System.Windows.Forms.TableLayoutPanel
$tlpLive.Dock = 'Fill'
$tlpLive.ColumnCount = 1
$tlpLive.RowCount = 4
# Two rows of controls: the watch controls on the first, the route and UDP finder on the
# second. One row put the last button at x=806, which the 820 px minimum window clipped; two
# rows keep every button inside the page at both the default and the minimum size.
[void]$tlpLive.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 80)))
[void]$tlpLive.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 54)))
[void]$tlpLive.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Percent, 55)))
[void]$tlpLive.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Percent, 45)))

$panelLiveTop = New-Object System.Windows.Forms.Panel
$panelLiveTop.Dock = 'Fill'

$btnLiveStart = New-Button 'Start monitoring' 140
$btnLiveStart.Location = New-Object System.Drawing.Point(0, 6)
$panelLiveTop.Controls.Add($btnLiveStart)

$btnLiveStop = New-Button 'Stop' 70
$btnLiveStop.Location = New-Object System.Drawing.Point(148, 6)
$btnLiveStop.Enabled = $false
$panelLiveTop.Controls.Add($btnLiveStop)

$lblLiveMinutes = New-Object System.Windows.Forms.Label
$lblLiveMinutes.Text = 'minutes'
$lblLiveMinutes.AutoSize = $true
$lblLiveMinutes.Location = New-Object System.Drawing.Point(228, 11)
$panelLiveTop.Controls.Add($lblLiveMinutes)

$numLiveMinutes = New-Object System.Windows.Forms.NumericUpDown
$numLiveMinutes.Minimum = 1
$numLiveMinutes.Maximum = 60
$numLiveMinutes.Value = 5
$numLiveMinutes.Width = 56
$numLiveMinutes.Location = New-Object System.Drawing.Point(280, 9)
$panelLiveTop.Controls.Add($numLiveMinutes)

# Optional, and the only way to watch a UDP-only match: Windows shows no remote peer for a UDP
# socket, so the server has to be named. Empty means "use the detected match server".
$txtLiveHost = New-Object System.Windows.Forms.TextBox
$txtLiveHost.Location = New-Object System.Drawing.Point(352, 9)
$txtLiveHost.Width = 170
$txtLiveHost.Text = ''
$panelLiveTop.Controls.Add($txtLiveHost)

$lblLiveHostHint = New-Object System.Windows.Forms.Label
$lblLiveHostHint.Text = 'server host:port (optional)'
$lblLiveHostHint.AutoSize = $true
$lblLiveHostHint.ForeColor = [System.Drawing.Color]::FromArgb(120, 120, 120)
$lblLiveHostHint.Location = New-Object System.Drawing.Point(352, 30)
$panelLiveTop.Controls.Add($lblLiveHostHint)

$btnLiveRegions = New-Button 'Compare regions' 140
$btnLiveRegions.Location = New-Object System.Drawing.Point(138, 48)
$panelLiveTop.Controls.Add($btnLiveRegions)

$btnLiveTrace = New-Button 'Trace route' 110
$btnLiveTrace.Location = New-Object System.Drawing.Point(286, 48)
$panelLiveTop.Controls.Add($btnLiveTrace)

# A UDP-only match has no row in the TCP table. This asks the engine for the one 10 s capture
# that can name its peer; Windows answers with an administrator prompt, which is why it is a
# separate button and never part of Start.
$btnLiveFindUdp = New-Button 'Find UDP server' 130
$btnLiveFindUdp.Location = New-Object System.Drawing.Point(0, 48)
$panelLiveTop.Controls.Add($btnLiveFindUdp)

$tlpLive.Controls.Add($panelLiveTop, 0, 0)

$lblLiveSummary = New-Object System.Windows.Forms.Label
$lblLiveSummary.Dock = 'Fill'
$lblLiveSummary.AutoSize = $false
$lblLiveSummary.TextAlign = 'MiddleLeft'
$lblLiveSummary.Text = 'Not monitoring. Nothing is probed until you press Start.'
$tlpLive.Controls.Add($lblLiveSummary, 0, 1)

$lvLive = New-Grid @('Time', 'TCP ms', 'UDP ms', 'state') @(90, 90, 90, 300)
$tlpLive.Controls.Add($lvLive, 0, 2)

$txtLive = New-Object System.Windows.Forms.RichTextBox
$txtLive.Dock = 'Fill'
$txtLive.ReadOnly = $true
$txtLive.BorderStyle = 'None'
$txtLive.BackColor = [System.Drawing.Color]::FromArgb(250, 250, 250)
$txtLive.Font = New-Object System.Drawing.Font('Segoe UI', 9)
$txtLive.ScrollBars = 'Vertical'
$txtLive.Text = ''
$tlpLive.Controls.Add($txtLive, 0, 3)

$tabLive.Controls.Add($tlpLive)
[void]$tabs.TabPages.Add($tabLive)
