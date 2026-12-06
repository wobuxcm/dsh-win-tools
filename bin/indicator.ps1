# Codex-style steady AI activity HUD & glowing screen rim for dsh-win-tools (v0.3.2).
#
# Key UX upgrades:
#  - Zero-flicker 45s active session window:
#      0..4s  : warm amber dot -> "AI 正在控制电脑 · <动作>"
#      4..45s : steady cyan dot -> "AI 思考中 · 控制会话活跃" (never flashes on/off while LLM reasons!)
#      >45s   : auto-hides cleanly
#  - Subtle 4px hollow click-through glowing rim around the screen edges during
#    desktop Computer Use (disable with PC_INDICATOR_BORDER=0).
#  - Interactive non-activating buttons: "接管" (Pause/Resume), "完成" (Handoff Done), "×" (Dismiss).
#  - Set PC_INDICATOR_INTERACTIVE=0 for pure click-through pill; PC_INDICATOR=0 to disable.

param(
  [string]$DshHome = $(if ($env:DSH_HOME -and $env:DSH_HOME.Trim() -ne '') { $env:DSH_HOME } else { Join-Path $HOME '.dsh' }),
  [int]$ActiveSeconds = 45,
  [int]$BurstSeconds = 4,
  [int]$PollMs = 250,
  [int]$Width = 620,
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
$showBorder = ($env:PC_INDICATOR_BORDER -ne '0')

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

$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds

# --- Hollow click-through Codex-style glowing screen rim -------------------
$rimForm = $null
$script:rimColor = [System.Drawing.Color]::FromArgb(16, 212, 180)
if ($showBorder) {
  $rimForm = New-Object System.Windows.Forms.Form
  $rimForm.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
  $rimForm.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
  $rimForm.TopMost = $true
  $rimForm.ShowInTaskbar = $false
  $rimForm.Bounds = $bounds
  $rimForm.BackColor = [System.Drawing.Color]::Magenta
  $rimForm.TransparencyKey = [System.Drawing.Color]::Magenta
  $rimForm.Opacity = 0.82
  $rimForm.Add_Paint({
    param($s, $e)
    $pen = New-Object System.Drawing.Pen($script:rimColor, 6)
    $e.Graphics.DrawRectangle($pen, 2, 2, ($s.Width - 5), ($s.Height - 5))
    $pen.Dispose()
  })
  $rimForm.Add_Shown({
    $h = $rimForm.Handle
    $ex = [IndWin]::GetWindowLong($h, -20)
    # WS_EX_TRANSPARENT | WS_EX_LAYERED | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW
    [void][IndWin]::SetWindowLong($h, -20, ($ex -bor 0x20 -bor 0x80000 -bor 0x08000000 -bor 0x80))
  })
}

# --- Main top control pill -------------------------------------------------
$form = New-Object System.Windows.Forms.Form
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.TopMost = $true
$form.ShowInTaskbar = $false
$form.BackColor = [System.Drawing.Color]::FromArgb(18, 24, 36)
$form.Opacity = 0.95
$form.ClientSize = New-Object System.Drawing.Size($Width, $Height)

$dot = New-Object System.Windows.Forms.Label
$dot.AutoSize = $false
$dot.TextAlign = [System.Drawing.ContentAlignment]::MiddleLeft
$dot.SetBounds(14, 0, 22, $Height)
$dot.Text = [char]0x25CF
$dot.Font = New-Object System.Drawing.Font('Segoe UI', 11)
$dot.ForeColor = [System.Drawing.Color]::FromArgb(245, 158, 11)

$labelWidth = if ($interactive) { $Width - 226 } else { $Width - 54 }
$label = New-Object System.Windows.Forms.Label
$label.AutoSize = $false
$label.TextAlign = [System.Drawing.ContentAlignment]::MiddleLeft
$label.SetBounds(40, 0, $labelWidth, $Height)
$label.Text = 'AI 正在控制电脑'
$label.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 9.5)
$label.ForeColor = [System.Drawing.Color]::FromArgb(241, 245, 249)

$form.Controls.Add($dot)
$form.Controls.Add($label)

$script:dismissedMtime = [DateTime]::MinValue
$btnPause = $null
$btnDone = $null
$btnHide = $null
if ($interactive) {
  $btnDone = New-Object System.Windows.Forms.Button
  $btnDone.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
  $btnDone.FlatAppearance.BorderSize = 0
  $btnDone.BackColor = [System.Drawing.Color]::FromArgb(22, 163, 74)
  $btnDone.ForeColor = [System.Drawing.Color]::White
  $btnDone.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 8.5, [System.Drawing.FontStyle]::Bold)
  $btnDone.Text = '完成'
  $btnDone.SetBounds(($Width - 180), 8, 56, 28)
  $btnDone.Visible = $false
  $btnDone.Add_Click({
    Remove-Item $handoffFile -Force -ErrorAction SilentlyContinue
    Remove-Item $pauseFile -Force -ErrorAction SilentlyContinue
  })

  $btnPause = New-Object System.Windows.Forms.Button
  $btnPause.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
  $btnPause.FlatAppearance.BorderSize = 0
  $btnPause.BackColor = [System.Drawing.Color]::FromArgb(14, 165, 233)
  $btnPause.ForeColor = [System.Drawing.Color]::White
  $btnPause.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 8.5, [System.Drawing.FontStyle]::Bold)
  $btnPause.Text = '接管'
  $btnPause.SetBounds(($Width - 118), 8, 72, 28)
  $btnPause.Add_Click({
    if (Test-Path $pauseFile) {
      Remove-Item $pauseFile -Force -ErrorAction SilentlyContinue
    } else {
      New-Item -ItemType Directory -Path $DshHome -Force | Out-Null
      Set-Content -Path $pauseFile -Value 'paused by operator pill' -Encoding utf8
    }
  })

  $btnHide = New-Object System.Windows.Forms.Button
  $btnHide.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
  $btnHide.FlatAppearance.BorderSize = 0
  $btnHide.BackColor = [System.Drawing.Color]::FromArgb(39, 48, 66)
  $btnHide.ForeColor = [System.Drawing.Color]::FromArgb(203, 213, 225)
  $btnHide.Font = New-Object System.Drawing.Font('Segoe UI', 9, [System.Drawing.FontStyle]::Bold)
  $btnHide.Text = [char]0x00D7
  $btnHide.SetBounds(($Width - 40), 8, 30, 28)
  $btnHide.Add_Click({
    if (Test-Path $stateFile) {
      $script:dismissedMtime = (Get-Item $stateFile).LastWriteTime
    }
    if ($form.Visible) { $form.Hide() }
    if ($rimForm -and $rimForm.Visible) { $rimForm.Hide() }
  })

  $form.Controls.Add($btnDone)
  $form.Controls.Add($btnPause)
  $form.Controls.Add($btnHide)
}

$form.Left = [int](($bounds.Width - $Width) / 2)
$form.Top = 10

$form.Add_Shown({
  $h = $form.Handle
  $ex = [IndWin]::GetWindowLong($h, -20)
  $flags = ($ex -bor 0x80000 -bor 0x08000000 -bor 0x80)
  if (-not $interactive) { $flags = ($flags -bor 0x20) }
  [void][IndWin]::SetWindowLong($h, -20, $flags)
})

function Format-ActionTag([string]$raw) {
  if (-not $raw) { return '' }
  $parts = $raw.Trim() -split '\s+'
  $tag = if ($parts.Length -ge 2) { $parts[1] } else { '' }
  switch -Wildcard ($tag) {
    'computer:click*'       { return '点击界面' }
    'computer:double-click' { return '双击界面' }
    'computer:right-click'  { return '右键点击' }
    'computer:type'         { return '输入文本' }
    'computer:key*'         { return '按键操作' }
    'computer:scroll'       { return '滚动界面' }
    'computer:drag'         { return '拖拽操作' }
    'screen:*'              { return '截屏观察' }
    'act:ref'               { return '操控控件' }
    'act:point'             { return '点击坐标' }
    'key'                   { return '按键操作' }
    'window:*'              { return '切换窗口' }
    'app:*'                 { return '管理应用' }
    'browser:*'             { return '操作浏览器' }
    default                 { return $tag }
  }
}

function Set-Rim([bool]$visible, [System.Drawing.Color]$color) {
  if (-not $rimForm) { return }
  if ($visible) {
    $changed = ($script:rimColor.ToArgb() -ne $color.ToArgb())
    $script:rimColor = $color
    if (-not $rimForm.Visible) { $rimForm.Show() }
    if ($changed) { $rimForm.Invalidate() }
  } else {
    if ($rimForm.Visible) { $rimForm.Hide() }
  }
}

$form.Show()
Set-Content -Path $pidFile -Value $PID -Encoding ascii

$script:pulse = 0
$tick = {
  $script:pulse = ($script:pulse + 1) % 8
  $paused = Test-Path $pauseFile
  $handoff = Test-Path $handoffFile
  $active = $false
  $inBurst = $false
  $isBrowserOnly = $false
  $actionLabel = ''
  if (Test-Path $stateFile) {
    $item = Get-Item $stateFile
    if ($item.LastWriteTime -gt $script:dismissedMtime) {
      $age = ((Get-Date) - $item.LastWriteTime).TotalSeconds
      if ($age -lt $ActiveSeconds) {
        $active = $true
        $inBurst = $age -lt $BurstSeconds
        $raw = (Get-Content $stateFile -Raw)
        $isBrowserOnly = ($raw -match 'browser:')
        $actionLabel = Format-ActionTag $raw
      }
    }
  }
  $task = ''
  if (Test-Path $taskFile) {
    $tAge = ((Get-Date) - (Get-Item $taskFile).LastWriteTime).TotalSeconds
    if ($tAge -lt $TaskTtlSeconds) { $task = (Get-Content $taskFile -Raw).Trim() }
  }

  if ($handoff) {
    $reason = '需要你接管操作，完成后点「完成」继续'
    try {
      $obj = (Get-Content $handoffFile -Raw) | ConvertFrom-Json
      if ($obj.reason) { $reason = '请你接管：' + $obj.reason }
    } catch {}
    $dot.ForeColor = [System.Drawing.Color]::FromArgb(250, 204, 21)
    $label.Text = $reason
    $label.ForeColor = [System.Drawing.Color]::White
    if ($btnDone) { $btnDone.Visible = $true }
    if ($btnPause) { $btnPause.Text = '暂停'; $btnPause.BackColor = [System.Drawing.Color]::FromArgb(185, 28, 28) }
    if (-not $form.Visible) { $form.Show() }
    Set-Rim $true ([System.Drawing.Color]::FromArgb(250, 204, 21))
  } elseif ($paused) {
    $dot.ForeColor = [System.Drawing.Color]::FromArgb(148, 163, 184)
    $label.Text = '已由你接管 · AI 已暂停 (Ctrl+Alt+Shift+F12)'
    $label.ForeColor = [System.Drawing.Color]::FromArgb(203, 213, 225)
    if ($btnDone) { $btnDone.Visible = $false }
    if ($btnPause) { $btnPause.Text = '恢复 AI'; $btnPause.BackColor = [System.Drawing.Color]::FromArgb(22, 163, 74) }
    if (-not $form.Visible) { $form.Show() }
    Set-Rim $false ([System.Drawing.Color]::Transparent)
  } elseif ($task -ne '') {
    $dot.ForeColor = [System.Drawing.Color]::FromArgb(56, 189, 248)
    $label.Text = $task
    $label.ForeColor = [System.Drawing.Color]::FromArgb(241, 245, 249)
    if ($btnDone) { $btnDone.Visible = $false }
    if ($btnPause) { $btnPause.Text = '接管'; $btnPause.BackColor = [System.Drawing.Color]::FromArgb(14, 165, 233) }
    if (-not $form.Visible) { $form.Show() }
    Set-Rim $true ([System.Drawing.Color]::FromArgb(56, 189, 248))
  } elseif ($active) {
    if ($inBurst) {
      $dot.ForeColor = [System.Drawing.Color]::FromArgb(245, 158, 11)
      $prefix = if ($isBrowserOnly) { 'AI 正在控制浏览器' } else { 'AI 正在控制电脑' }
      $label.Text = if ($actionLabel -ne '') { "$prefix · $actionLabel" } else { $prefix }
      $rimCol = if ($isBrowserOnly) { [System.Drawing.Color]::FromArgb(16, 212, 180) } else { [System.Drawing.Color]::FromArgb(245, 158, 11) }
      Set-Rim (-not $isBrowserOnly) $rimCol
    } else {
      # Steady thinking state between LLM tool calls -> NEVER flickers off!
      $alpha = if ($script:pulse -lt 4) { 255 } else { 150 }
      $dot.ForeColor = [System.Drawing.Color]::FromArgb($alpha, 56, 189, 248)
      $label.Text = if ($isBrowserOnly) { 'AI 思考中 · 浏览器会话活跃' } else { 'AI 思考中 · 桌面控制会话活跃' }
      Set-Rim (-not $isBrowserOnly) ([System.Drawing.Color]::FromArgb(56, 189, 248))
    }
    $label.ForeColor = [System.Drawing.Color]::FromArgb(241, 245, 249)
    if ($btnDone) { $btnDone.Visible = $false }
    if ($btnPause) { $btnPause.Text = '接管'; $btnPause.BackColor = [System.Drawing.Color]::FromArgb(14, 165, 233) }
    if (-not $form.Visible) { $form.Show() }
  } else {
    if ($form.Visible) { $form.Hide() }
    Set-Rim $false ([System.Drawing.Color]::Transparent)
  }
}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = $PollMs
$timer.Add_Tick($tick)
$timer.Start()

$form.Add_FormClosed({
  Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
  $timer.Stop()
  if ($rimForm) { $rimForm.Close(); $rimForm.Dispose() }
})
& $tick

[System.Windows.Forms.Application]::Run($form)
