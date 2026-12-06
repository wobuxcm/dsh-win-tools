# Interactive AI activity & handoff micro-console for dsh-win-tools (v0.3.0).
#
# Always-on-top, non-activating pill (never steals keyboard focus) showing:
#   - AI Operating      (%DSH_HOME%\cua.active)
#   - Task Label        (%DSH_HOME%\cua.task)
#   - Handoff Needed    (%DSH_HOME%\cua.handoff)  -> clickable "Done / Resume"
#   - Paused            (%DSH_HOME%\cua.stop)     -> clickable "Resume"
#
# Set PC_INDICATOR_INTERACTIVE=0 to revert to pure click-through mode.

param(
  [string]$DshHome = $(if ($env:DSH_HOME -and $env:DSH_HOME.Trim() -ne '') { $env:DSH_HOME } else { Join-Path $HOME '.dsh' }),
  [int]$ActiveSeconds = 5,
  [int]$PollMs = 250,
  [int]$Width = 640,
  [int]$TaskTtlSeconds = 1800,
  [int]$Height = 44
)

$ErrorActionPreference = 'SilentlyContinue'
$stateFile = Join-Path $DshHome 'cua.active'
$taskFile = Join-Path $DshHome 'cua.task'
$pauseFile = Join-Path $DshHome 'cua.stop'
$handoffFile = Join-Path $DshHome 'cua.handoff'
$pidFile = Join-Path $DshHome 'indicator.pid'
$interactive = ($env:PC_INDICATOR_INTERACTIVE -ne '0')

# --- single instance -------------------------------------------------------
if (Test-Path $pidFile) {
  $old = 0
  [void][int]::TryParse((Get-Content $pidFile -Raw).Trim(), [ref]$old)
  if ($old -gt 0 -and (Get-Process -Id $old -ErrorAction SilentlyContinue)) { exit 0 }
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class IndWin {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
}
'@
[void][IndWin]::SetProcessDPIAware()

$form = New-Object System.Windows.Forms.Form
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.TopMost = $true
$form.ShowInTaskbar = $false
$form.BackColor = [System.Drawing.Color]::FromArgb(22, 27, 38)
$form.Opacity = 0.95
$form.ClientSize = New-Object System.Drawing.Size($Width, $Height)

$dot = New-Object System.Windows.Forms.Label
$dot.AutoSize = $false
$dot.TextAlign = [System.Drawing.ContentAlignment]::MiddleLeft
$dot.SetBounds(14, 0, 22, $Height)
$dot.Text = [char]0x25CF
$dot.Font = New-Object System.Drawing.Font('Segoe UI', 11)
$dot.ForeColor = [System.Drawing.Color]::FromArgb(255, 158, 11)

$labelWidth = if ($interactive) { $Width - 196 } else { $Width - 54 }
$label = New-Object System.Windows.Forms.Label
$label.AutoSize = $false
$label.TextAlign = [System.Drawing.ContentAlignment]::MiddleLeft
$label.SetBounds(40, 0, $labelWidth, $Height)
$label.Text = 'AI is operating this PC'
$label.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 9.5)
$label.ForeColor = [System.Drawing.Color]::Gainsboro

$form.Controls.Add($dot)
$form.Controls.Add($label)

$btnPause = $null
$btnDone = $null
if ($interactive) {
  $btnDone = New-Object System.Windows.Forms.Button
  $btnDone.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
  $btnDone.FlatAppearance.BorderSize = 0
  $btnDone.BackColor = [System.Drawing.Color]::FromArgb(22, 163, 74)
  $btnDone.ForeColor = [System.Drawing.Color]::White
  $btnDone.Font = New-Object System.Drawing.Font('Segoe UI', 8.5, [System.Drawing.FontStyle]::Bold)
  $btnDone.Text = 'Resume'
  $btnDone.SetBounds(($Width - 150), 8, 68, 28)
  $btnDone.Visible = $false
  $btnDone.Add_Click({
    Remove-Item $handoffFile -Force -ErrorAction SilentlyContinue
    Remove-Item $pauseFile -Force -ErrorAction SilentlyContinue
  })

  $btnPause = New-Object System.Windows.Forms.Button
  $btnPause.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
  $btnPause.FlatAppearance.BorderSize = 0
  $btnPause.BackColor = [System.Drawing.Color]::FromArgb(185, 28, 28)
  $btnPause.ForeColor = [System.Drawing.Color]::White
  $btnPause.Font = New-Object System.Drawing.Font('Segoe UI', 8.5, [System.Drawing.FontStyle]::Bold)
  $btnPause.Text = 'Pause'
  $btnPause.SetBounds(($Width - 76), 8, 66, 28)
  $btnPause.Add_Click({
    if (Test-Path $pauseFile) {
      Remove-Item $pauseFile -Force -ErrorAction SilentlyContinue
    } else {
      New-Item -ItemType Directory -Path $DshHome -Force | Out-Null
      Set-Content -Path $pauseFile -Value 'paused by operator pill' -Encoding utf8
    }
  })

  $form.Controls.Add($btnDone)
  $form.Controls.Add($btnPause)
}

$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$form.Left = [int](($bounds.Width - $Width) / 2)
$form.Top = 10

$form.Add_Shown({
  $h = $form.Handle
  $ex = [IndWin]::GetWindowLong($h, -20)
  # WS_EX_NOACTIVATE (0x08000000) | WS_EX_TOOLWINDOW (0x80) | WS_EX_LAYERED (0x80000)
  $flags = ($ex -bor 0x80000 -bor 0x08000000 -bor 0x80)
  if (-not $interactive) { $flags = ($flags -bor 0x20) } # WS_EX_TRANSPARENT only in pure click-through mode
  [void][IndWin]::SetWindowLong($h, -20, $flags)
})

$form.Show()
Set-Content -Path $pidFile -Value $PID -Encoding ascii

$tick = {
  $paused = Test-Path $pauseFile
  $handoff = Test-Path $handoffFile
  $active = $false
  if (Test-Path $stateFile) {
    $age = ((Get-Date) - (Get-Item $stateFile).LastWriteTime).TotalSeconds
    $active = $age -lt $ActiveSeconds
  }
  $task = ''
  if (Test-Path $taskFile) {
    $tAge = ((Get-Date) - (Get-Item $taskFile).LastWriteTime).TotalSeconds
    if ($tAge -lt $TaskTtlSeconds) { $task = (Get-Content $taskFile -Raw).Trim() }
  }

  if ($handoff) {
    $reason = 'Human action needed - click Resume when done'
    try {
      $obj = (Get-Content $handoffFile -Raw) | ConvertFrom-Json
      if ($obj.reason) { $reason = 'Your turn: ' + $obj.reason }
    } catch {}
    $dot.ForeColor = [System.Drawing.Color]::FromArgb(250, 204, 21)
    $label.Text = $reason
    $label.ForeColor = [System.Drawing.Color]::White
    if ($btnDone) { $btnDone.Visible = $true; $btnDone.Text = 'Done' }
    if ($btnPause) { $btnPause.Text = 'Pause'; $btnPause.BackColor = [System.Drawing.Color]::FromArgb(185, 28, 28) }
    if (-not $form.Visible) { $form.Show() }
  } elseif ($paused) {
    $dot.ForeColor = [System.Drawing.Color]::FromArgb(150, 150, 160)
    $label.Text = 'Paused - AI will not act (Ctrl+Alt+Shift+F12)'
    $label.ForeColor = [System.Drawing.Color]::FromArgb(200, 200, 205)
    if ($btnDone) { $btnDone.Visible = $false }
    if ($btnPause) { $btnPause.Text = 'Resume'; $btnPause.BackColor = [System.Drawing.Color]::FromArgb(22, 163, 74) }
    if (-not $form.Visible) { $form.Show() }
  } elseif ($task -ne '') {
    $dot.ForeColor = [System.Drawing.Color]::FromArgb(56, 189, 248)
    $label.Text = $task
    $label.ForeColor = [System.Drawing.Color]::Gainsboro
    if ($btnDone) { $btnDone.Visible = $false }
    if ($btnPause) { $btnPause.Text = 'Pause'; $btnPause.BackColor = [System.Drawing.Color]::FromArgb(185, 28, 28) }
    if (-not $form.Visible) { $form.Show() }
  } elseif ($active) {
    $dot.ForeColor = [System.Drawing.Color]::FromArgb(255, 158, 11)
    $label.Text = 'AI is operating this PC'
    $label.ForeColor = [System.Drawing.Color]::Gainsboro
    if ($btnDone) { $btnDone.Visible = $false }
    if ($btnPause) { $btnPause.Text = 'Pause'; $btnPause.BackColor = [System.Drawing.Color]::FromArgb(185, 28, 28) }
    if (-not $form.Visible) { $form.Show() }
  } else {
    if ($form.Visible) { $form.Hide() }
  }
}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = $PollMs
$timer.Add_Tick($tick)
$timer.Start()

$form.Add_FormClosed({ Remove-Item $pidFile -Force -ErrorAction SilentlyContinue; $timer.Stop() })
& $tick

[System.Windows.Forms.Application]::Run($form)
