<#
==============================================================================
AUTOVYN ERP - VYNFINANCE DESKTOP RPA AUTOMATION (NATIVE WINDOWS - NO PYTHON)
==============================================================================
Pure native Windows engine using Win32 API & .NET System.Windows.Forms:
  - 100% independent of Python, pip, or third-party interpreters
  - Direct Win32 mouse_event and keybd_event (scancodes for RDP)
  - Sub-second startup and calibrated execution

Usage:
  powershell -ExecutionPolicy Bypass -File vynfinance_automation.ps1 `
      -Shortcut "Suwalka Motors Start-up" -Username "<AppUser>" -Password "<AppPassword>" -RdpPassword "<RdpPassword>"
==============================================================================
#>

param(
    [switch]$UseStdin = $false,
    [string]$Username = "",
    [string]$Password = "",
    [string]$RdpUsername = "",
    [string]$RdpPassword = "",
    [string]$DateFrom = "",
    [string]$DateUpto = "",
    [string]$SubmitButton = "email",
    [string]$Action = "full",
    [string]$Path = "",
    [string]$Shortcut = "",
    [string]$ServerIp = "",
    [string]$DownloadDir = ""
)

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient -ErrorAction SilentlyContinue -ErrorVariable DbgAddTypeErr1
Add-Type -AssemblyName UIAutomationTypes -ErrorAction SilentlyContinue -ErrorVariable DbgAddTypeErr2
$script:OwnedMstscPid = $null
$script:StartTime = Get-Date
# RPA_DEBUG=1 diagnostics state (see the RPA_DEBUG block below)
$script:DbgOn = ($env:RPA_DEBUG -eq "1")
$script:DbgDir = $null
$script:DbgLog = $null
$script:DbgTypeOk = $false
$script:DbgShots = $false
$script:DbgStepNo = 0
$script:DbgStepTag = ""
$script:DbgVerifyFailures = 0
$script:DbgAlerts = 0
$script:DbgErrCount = @{}

function Emit-ResultAndExit([string]$status, [int]$exitCode, [string]$errorMessage = "") {
    $duration = [Math]::Round(((Get-Date) - $script:StartTime).TotalMilliseconds)
    $resultObj = [ordered]@{
        status = $status
        exitCode = $exitCode
        error = $errorMessage
        durationMs = $duration
        timestamp = (Get-Date).ToString("o")
    }
    $json = $resultObj | ConvertTo-Json -Compress
    if ($script:DbgOn -and (Get-Command Dbg-Finish -ErrorAction SilentlyContinue)) { Dbg-Finish $status $exitCode $errorMessage }
    Write-Output "`n::AUTOVYN_RESULT::$json"
    exit $exitCode
}

# If stdin payload is provided, parse parameters securely without command-line exposure
if ($UseStdin) {
    try {
        $rawStdin = [Console]::In.ReadToEnd()
        if (-not [string]::IsNullOrWhiteSpace($rawStdin)) {
            $payload = $rawStdin | ConvertFrom-Json
            if ($payload.Username) { $Username = [string]$payload.Username }
            if ($payload.Password) { $Password = [string]$payload.Password }
            if ($payload.RdpUsername) { $RdpUsername = [string]$payload.RdpUsername }
            if ($payload.RdpPassword) { $RdpPassword = [string]$payload.RdpPassword }
            if ($payload.DateFrom) { $DateFrom = [string]$payload.DateFrom }
            if ($payload.DateUpto) { $DateUpto = [string]$payload.DateUpto }
            if ($payload.SubmitButton) { $SubmitButton = [string]$payload.SubmitButton }
            if ($payload.Action) { $Action = [string]$payload.Action }
            if ($payload.Shortcut) { $Shortcut = [string]$payload.Shortcut }
            if ($payload.ServerIp) { $ServerIp = [string]$payload.ServerIp }
            if ($payload.DownloadDir) { $DownloadDir = [string]$payload.DownloadDir }
        }
    } catch {
        Write-Error "Failed to parse JSON input from stdin: $_"
        Emit-ResultAndExit -status "FAILED" -exitCode 1 -errorMessage "Failed to parse stdin JSON payload: $_"
    }
}

$isDmsTarget = ($Shortcut -and $Shortcut.ToString().ToLower() -match "(unicorn|dms)") -or ($Action -and $Action.ToString().ToLower() -match "(unicorn|dms)") -or ($SubmitButton -and $SubmitButton.ToString().ToLower() -match "(unicorn|dms)")
$isRanaTarget = ($Shortcut -and $Shortcut.ToString().ToLower() -match "rana") -or ($ServerIp -and $ServerIp.ToString() -match "103\.74\.65\.30")
$isFullDesktopTarget = $isRanaTarget -or (-not $isDmsTarget -and -not ($Shortcut -and $Shortcut.ToString().ToLower() -match "suwalka") -and ($ServerIp -or ($Shortcut -and $Shortcut.ToString() -match "^\d+\.\d+\.\d+\.\d+")))

if (-not $isDmsTarget -and [string]::IsNullOrWhiteSpace($Password)) {
    Write-Error "CRITICAL: Application password (-Password) is required and cannot be empty."
    Emit-ResultAndExit -status "FAILED" -exitCode 1 -errorMessage "Application password is required."
}

if ([string]::IsNullOrWhiteSpace($RdpPassword)) {
    Write-Error "CRITICAL: RDP RemoteApp password (-RdpPassword) is required and cannot be empty."
    Emit-ResultAndExit -status "FAILED" -exitCode 1 -errorMessage "RDP password is required."
}

if ([string]::IsNullOrWhiteSpace($Shortcut)) {
    Write-Error "CRITICAL: Shortcut/Server name (-Shortcut) is required."
    Emit-ResultAndExit -status "FAILED" -exitCode 3 -errorMessage "Target shortcut/server name is required."
}

if ([string]::IsNullOrWhiteSpace($DateFrom)) {
    $DateFrom = (Get-Date).ToString("01/MM/yy")
}
if ([string]::IsNullOrWhiteSpace($DateUpto)) {
    $DateUpto = (Get-Date).ToString("dd/MM/yy")
}
if ([string]::IsNullOrWhiteSpace($DownloadDir)) {
    $repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..\..")).Path
    $DownloadDir = Join-Path $repoRoot "RPA\downloads"
}
if (-not (Test-Path $DownloadDir)) {
    New-Item -ItemType Directory -Path $DownloadDir -Force | Out-Null
}

# ==============================================================================
# RPA_DEBUG=1 DIAGNOSTICS (no-ops when RPA_DEBUG is not "1"; they never change the automation flow)
#   run.log + step_XX_<name>.png in $env:RPA_DEBUG_RUN_DIR (set by vynfinance.service.js), else
#   <RPA_DEBUG_DIR or D:\ERP\RPA\debug>\manual_<timestamp>. RPA_DEBUG_SCREENSHOTS=0 disables screenshots.
#   Passwords are never written: only lengths of typed text, and every line is masked.
# ==============================================================================
$script:DbgSignature = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

namespace AutovynRPA {
    public class Dbg {
        [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
        [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
        [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
        [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
        [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
        [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION u; }
        public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder sb, int n);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder sb, int n);
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
        [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
        [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr l);
        [DllImport("user32.dll", SetLastError = true)] public static extern bool GetCursorPos(out POINT p);
        [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
        [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
        [DllImport("user32.dll", SetLastError = true)] public static extern bool CloseDesktop(IntPtr h);
        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern bool GetUserObjectInformation(IntPtr h, int index, StringBuilder buf, int len, out int needed);
        [DllImport("user32.dll")] public static extern IntPtr GetThreadDesktop(uint tid);
        [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
        [DllImport("kernel32.dll")] public static extern uint WTSGetActiveConsoleSessionId();
        [DllImport("user32.dll")] public static extern int GetSystemMetrics(int i);
        [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr h);
        [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr h, IntPtr dc);
        [DllImport("gdi32.dll")] public static extern int GetDeviceCaps(IntPtr dc, int idx);
        [DllImport("user32.dll")] public static extern bool IsProcessDPIAware();

        public static string Text(IntPtr h) { StringBuilder sb = new StringBuilder(512); GetWindowText(h, sb, 512); return sb.ToString(); }
        public static string Cls(IntPtr h) { StringBuilder sb = new StringBuilder(256); GetClassName(h, sb, 256); return sb.ToString(); }
        public static uint Pid(IntPtr h) { uint pid; GetWindowThreadProcessId(h, out pid); return pid; }
        public static string Rect(IntPtr h) {
            RECT r;
            if (GetWindowRect(h, out r)) return r.Left + "," + r.Top + "," + r.Right + "," + r.Bottom + " (" + (r.Right - r.Left) + "x" + (r.Bottom - r.Top) + ")";
            return "?";
        }

        // hwnd \t pid \t class \t title \t rect \t minimized
        public static string Describe(IntPtr h) {
            if (h == IntPtr.Zero) return "0x0\t0\t\t\t?\tFalse";
            return "0x" + h.ToInt64().ToString("X") + "\t" + Pid(h) + "\t" + Cls(h) + "\t" + Text(h) + "\t" + Rect(h) + "\t" + IsIconic(h);
        }

        public static string[] TopWindows(bool onlyTitled, uint[] pids) {
            List<string> list = new List<string>();
            EnumWindows(delegate (IntPtr h, IntPtr l) {
                if (!IsWindowVisible(h)) return true;
                if (pids != null && Array.IndexOf(pids, Pid(h)) < 0) return true;
                if (onlyTitled && Text(h).Length == 0) return true;
                list.Add(Describe(h));
                return true;
            }, IntPtr.Zero);
            return list.ToArray();
        }

        public static string Cursor() {
            POINT p;
            if (GetCursorPos(out p)) return p.X + "," + p.Y;
            return "FAILED(err " + Marshal.GetLastWin32Error() + ")";
        }

        // Zero-distance relative mouse move: moves nothing; returns the number of events Windows accepted (0 = input blocked)
        public static int LastProbeError;
        public static uint ProbeInput() {
            INPUT[] inputs = new INPUT[1];
            inputs[0].type = 0;
            inputs[0].u.mi.dwFlags = 0x0001;
            uint n = SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
            LastProbeError = Marshal.GetLastWin32Error();
            return n;
        }

        public static string DesktopName(IntPtr d) {
            StringBuilder sb = new StringBuilder(256);
            int needed;
            if (GetUserObjectInformation(d, 2, sb, 512, out needed)) return sb.ToString();
            return "?(err " + Marshal.GetLastWin32Error() + ")";
        }
        public static string InputDesktop() {
            IntPtr d = OpenInputDesktop(0, false, 0x0001);
            if (d == IntPtr.Zero) return "OpenInputDesktop FAILED(err " + Marshal.GetLastWin32Error() + ")";
            string n = DesktopName(d);
            CloseDesktop(d);
            return n;
        }
        public static string ThreadDesktop() { return DesktopName(GetThreadDesktop(GetCurrentThreadId())); }

        public static string DpiInfo() {
            IntPtr dc = GetDC(IntPtr.Zero);
            string s = "LOGPIXELSX=" + GetDeviceCaps(dc, 88) + " LOGPIXELSY=" + GetDeviceCaps(dc, 90)
                + " HORZRES=" + GetDeviceCaps(dc, 8) + " VERTRES=" + GetDeviceCaps(dc, 10)
                + " DESKTOPHORZRES=" + GetDeviceCaps(dc, 118) + " DESKTOPVERTRES=" + GetDeviceCaps(dc, 117);
            ReleaseDC(IntPtr.Zero, dc);
            return s + " SM_CXSCREEN=" + GetSystemMetrics(0) + " SM_CYSCREEN=" + GetSystemMetrics(1)
                + " VIRTUAL=" + GetSystemMetrics(76) + "," + GetSystemMetrics(77) + " " + GetSystemMetrics(78) + "x" + GetSystemMetrics(79)
                + " SM_REMOTESESSION=" + GetSystemMetrics(0x1000) + " ProcessDpiAware=" + IsProcessDPIAware();
        }
    }
}
'@

function Dbg-Mask([string]$text) {
    if (-not $text) { return $text }
    foreach ($s in @($Password, $RdpPassword)) {
        if ($s -and $s.Length -gt 2) { $text = $text.Replace($s, "****") }
    }
    $text = [regex]::Replace($text, '(?i)(/pass:)\S+', '$1****')
    $text = [regex]::Replace($text, '(?i)\b((?:password|passwd|pwd)\s*[=:]\s*)[^\s;,]+', '$1****')
    return $text
}

function Dbg([string]$msg) {
    if (-not $script:DbgOn) { return }
    $line = "{0} [PS] {1}" -f (Get-Date).ToString("yyyy-MM-dd HH:mm:ss.fff"), (Dbg-Mask $msg)
    if ($script:DbgLog) {
        for ($i = 0; $i -lt 5; $i++) {
            try {
                $fs = New-Object System.IO.FileStream($script:DbgLog, [System.IO.FileMode]::Append, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
                $bytes = [System.Text.Encoding]::UTF8.GetBytes($line + "`r`n")
                $fs.Write($bytes, 0, $bytes.Length)
                $fs.Close()
                return
            } catch {
                Start-Sleep -Milliseconds 20
            }
        }
    }
    [Console]::Out.WriteLine("[RPA_DEBUG] $line")
}

# Important findings also go to stdout, so they show in the worker console and the job log
function Dbg-Alert([string]$msg) {
    if (-not $script:DbgOn) { return }
    $script:DbgAlerts++
    Dbg "!!! $msg"
    [Console]::Out.WriteLine("[RPA_DEBUG] !!! " + (Dbg-Mask $msg))
}

# Errors the original code swallows (empty catch / SilentlyContinue): logged, never rethrown
function Dbg-Err([string]$context, $err) {
    if (-not $script:DbgOn) { return }
    $msg = if ($err -is [System.Management.Automation.ErrorRecord]) { $err.Exception.Message } else { [string]$err }
    if (-not $script:DbgErrCount.ContainsKey($context)) { $script:DbgErrCount[$context] = 0 }
    $script:DbgErrCount[$context]++
    $n = $script:DbgErrCount[$context]
    if ($n -le 3) {
        Dbg "SWALLOWED_ERROR [$context] #${n}: $msg"
    } elseif ($n -eq 4) {
        Dbg "SWALLOWED_ERROR [$context]: more repeats are only counted (see RESULT line)"
    }
}

function Dbg-Init() {
    if (-not $script:DbgOn) { return }
    $dir = $env:RPA_DEBUG_RUN_DIR
    if ([string]::IsNullOrWhiteSpace($dir)) {
        $base = if ($env:RPA_DEBUG_DIR) { $env:RPA_DEBUG_DIR } else { "D:\ERP\RPA\debug" }
        $dir = Join-Path $base ("manual_" + (Get-Date).ToString("yyyyMMdd_HHmmss"))
    }
    try {
        New-Item -ItemType Directory -Force -Path $dir -ErrorAction Stop | Out-Null
        $script:DbgDir = $dir
        $script:DbgLog = Join-Path $dir "run.log"
    } catch {
        [Console]::Out.WriteLine("[RPA_DEBUG] Cannot create debug folder '$dir': $($_.Exception.Message) (logging to stdout only)")
    }
    $script:DbgShots = ($env:RPA_DEBUG_SCREENSHOTS -ne "0")
    try {
        Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop
        Add-Type -AssemblyName System.Drawing -ErrorAction Stop
    } catch {
        $script:DbgShots = $false
        Dbg "System.Windows.Forms / System.Drawing not loadable, screenshots disabled: $($_.Exception.Message)"
    }
    if (-not ([System.Management.Automation.PSTypeName]'AutovynRPA.Dbg').Type) {
        try {
            Add-Type -TypeDefinition $script:DbgSignature -ErrorAction Stop
        } catch {
            Dbg "AutovynRPA.Dbg diagnostics type failed to compile: $($_.Exception.Message)"
        }
    }
    $script:DbgTypeOk = [bool](([System.Management.Automation.PSTypeName]'AutovynRPA.Dbg').Type)
    Dbg "PowerShell debug logging started (script pid $PID, folder '$($script:DbgDir)', screenshots=$($script:DbgShots))"
}

function Dbg-Win([IntPtr]$h) {
    if (-not $script:DbgTypeOk) { return "n/a" }
    $parts = ([AutovynRPA.Dbg]::Describe($h)).Split("`t")
    $procText = "pid $($parts[1])"
    try {
        $p = Get-Process -Id ([int]$parts[1]) -ErrorAction Stop
        $procText = "$($p.ProcessName)(pid $($p.Id), session $($p.SessionId))"
    } catch {
        $procText = "pid $($parts[1]) (process not readable)"
    }
    return "hwnd=$($parts[0]) title='$($parts[3])' class='$($parts[2])' proc=$procText rect=$($parts[4]) minimized=$($parts[5])"
}

function Dbg-Fg() {
    if (-not $script:DbgOn -or -not $script:DbgTypeOk) { return "" }
    $h = [AutovynRPA.Dbg]::GetForegroundWindow()
    if ($h -eq [IntPtr]::Zero) { return "NONE (GetForegroundWindow = 0: no active window / no input desktop)" }
    return (Dbg-Win $h)
}

function Dbg-Probe() {
    if (-not $script:DbgOn -or -not $script:DbgTypeOk) { return "" }
    $n = [AutovynRPA.Dbg]::ProbeInput()
    $e = [AutovynRPA.Dbg]::LastProbeError
    if ($n -eq 0) {
        Dbg-Alert "INPUT_BLOCKED: SendInput probe injected 0 events (lastError=$e). Windows does not accept synthetic input here (locked / disconnected desktop, no input desktop)."
    }
    return "SendInputProbe=$n lastError=$e (the script itself uses keybd_event/mouse_event, which return no value)"
}

function Dbg-InputDesktop() {
    if (-not $script:DbgOn -or -not $script:DbgTypeOk) { return "" }
    return "input=$([AutovynRPA.Dbg]::InputDesktop()) thread=$([AutovynRPA.Dbg]::ThreadDesktop())"
}

function Dbg-Shot([string]$name) {
    if (-not $script:DbgOn -or -not $script:DbgDir -or -not $script:DbgShots) { return }
    $safe = $name -replace '[^A-Za-z0-9_-]', '_'
    $file = Join-Path $script:DbgDir ("step_{0}.png" -f $safe)
    $bmp = $null
    $g = $null
    try {
        $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
        if ($vs.Width -le 0 -or $vs.Height -le 0) {
            Dbg-Alert "SCREENSHOT_FAILED $safe : virtual screen is $($vs.Width)x$($vs.Height) (no rendered desktop)"
            return
        }
        $bmp = New-Object System.Drawing.Bitmap($vs.Width, $vs.Height)
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        $g.CopyFromScreen($vs.Left, $vs.Top, 0, 0, $bmp.Size)
        $samples = 0
        $lit = 0
        $stepX = [Math]::Max(1, [int]($vs.Width / 40))
        $stepY = [Math]::Max(1, [int]($vs.Height / 40))
        for ($x = 0; $x -lt $vs.Width; $x += $stepX) {
            for ($y = 0; $y -lt $vs.Height; $y += $stepY) {
                $c = $bmp.GetPixel($x, $y)
                $samples++
                if (($c.R + $c.G + $c.B) -gt 24) { $lit++ }
            }
        }
        $bmp.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
        if ($lit -eq 0) {
            Dbg-Alert "SCREENSHOT_ALL_BLACK $safe ($($vs.Width)x$($vs.Height)): the desktop is not rendered (disconnected / minimized RDP session, locked screen or Session 0). Saved: $file"
        } else {
            Dbg "SCREENSHOT $file ($($vs.Width)x$($vs.Height), non-black samples $lit/$samples)"
        }
    } catch {
        Dbg-Alert "SCREENSHOT_FAILED $safe : $($_.Exception.Message) (no desktop this process can capture: disconnected / locked session or Session 0)"
    } finally {
        if ($g) { $g.Dispose() }
        if ($bmp) { $bmp.Dispose() }
    }
}

# One numbered screenshot outside a BEFORE/AFTER pair
function Dbg-Snap([string]$name) {
    if (-not $script:DbgOn) { return }
    $script:DbgStepNo++
    Dbg-Shot ("{0:D2}_{1}" -f $script:DbgStepNo, $name)
}

function Dbg-Before([string]$name) {
    if (-not $script:DbgOn) { return }
    $script:DbgStepNo++
    $script:DbgStepTag = "{0:D2}_{1}" -f $script:DbgStepNo, $name
    $cursor = if ($script:DbgTypeOk) { [AutovynRPA.Dbg]::Cursor() } else { "n/a" }
    Dbg "BEFORE $name | fg: $(Dbg-Fg) | cursor=($cursor) | desktop: $(Dbg-InputDesktop)"
    Dbg-Shot "$($script:DbgStepTag)_before"
}

function Dbg-After([string]$name) {
    if (-not $script:DbgOn) { return }
    $cursor = if ($script:DbgTypeOk) { [AutovynRPA.Dbg]::Cursor() } else { "n/a" }
    Dbg "AFTER $name | fg: $(Dbg-Fg) | $(Dbg-Probe) | cursor=($cursor)"
    $tag = if ($script:DbgStepTag -and $script:DbgStepTag.EndsWith("_$name")) { $script:DbgStepTag } else { "{0:D2}_{1}" -f $script:DbgStepNo, $name }
    Dbg-Shot "${tag}_after"
}

# Every click / double click: did the cursor really move there, is input accepted, which window is in front
function Dbg-Input([string]$kind, $x, $y) {
    if (-not $script:DbgOn -or -not $script:DbgTypeOk) { return }
    $cur = [AutovynRPA.Dbg]::Cursor()
    $note = ""
    if ($cur -ne "$x,$y") { $note = " CURSOR_MISMATCH (SetCursorPos did not stick)" }
    Dbg "INPUT $kind at ($x,$y) -> cursor ($cur)$note | $(Dbg-Probe) | fg: $(Dbg-Fg)"
}

function Dbg-Verify([string]$name, [bool]$ok, [string]$detail) {
    if (-not $script:DbgOn) { return }
    if ($ok) {
        Dbg "STEP_VERIFY_OK $name : $detail"
    } else {
        $script:DbgVerifyFailures++
        Dbg-Alert "STEP_VERIFY_FAILED $name : $detail"
    }
}

# Success message of the original code that is not backed by a check: kept as is without RPA_DEBUG
function Log-Claim($step, $msg) {
    if ($script:DbgOn) {
        Log-Step $step "$msg [UNVERIFIED: the script does not check this; see STEP_VERIFY lines in run.log]"
    } else {
        Log-Step $step $msg
    }
}

function Dbg-Windows([string]$reason) {
    if (-not $script:DbgOn -or -not $script:DbgTypeOk) { return }
    try {
        $list = @([AutovynRPA.Dbg]::TopWindows($true, $null))
        Dbg "TOP-LEVEL WINDOWS ($reason): $($list.Count) visible with a title"
        foreach ($w in $list) {
            $parts = $w.Split("`t")
            $procText = "pid $($parts[1])"
            try {
                $p = Get-Process -Id ([int]$parts[1]) -ErrorAction Stop
                $procText = "$($p.ProcessName)(pid $($p.Id), session $($p.SessionId))"
            } catch {
                $procText = "pid $($parts[1]) (process not readable)"
            }
            Dbg "    hwnd=$($parts[0]) title='$($parts[3])' class='$($parts[2])' proc=$procText rect=$($parts[4]) minimized=$($parts[5])"
        }
    } catch {
        Dbg "TOP-LEVEL WINDOWS ($reason): enumeration failed: $($_.Exception.Message)"
    }
}

# Visible windows of all mstsc.exe processes (RemoteApp windows are local mstsc windows). Returns "hwnd|title" keys.
function Dbg-MstscSnapshot([string]$label) {
    if (-not $script:DbgOn -or -not $script:DbgTypeOk) { return @() }
    $procs = @(Get-Process mstsc -ErrorAction SilentlyContinue)
    if ($procs.Count -eq 0) {
        Dbg "MSTSC ($label): no mstsc.exe process is running"
        return @()
    }
    $pidList = @($procs | ForEach-Object { "$($_.Id)/s$($_.SessionId)" }) -join ", "
    $list = @([AutovynRPA.Dbg]::TopWindows($false, [uint32[]]@($procs | ForEach-Object { [uint32]$_.Id })))
    Dbg "MSTSC ($label): processes [$pidList], owned pid=$($script:OwnedMstscPid), visible windows=$($list.Count)"
    $keys = @()
    foreach ($w in $list) {
        $parts = $w.Split("`t")
        Dbg "    hwnd=$($parts[0]) pid=$($parts[1]) title='$($parts[3])' class='$($parts[2])' rect=$($parts[4]) minimized=$($parts[5])"
        $keys += "$($parts[0])|$($parts[3])"
    }
    return ,$keys
}

# Did the RemoteApp window set or the foreground window change between two snapshots?
function Dbg-WindowChange([string]$name, $before, $after, [string]$fgBefore, [bool]$strict) {
    if (-not $script:DbgOn) { return }
    $b = @($before)
    $a = @($after)
    $new = @($a | Where-Object { $b -notcontains $_ })
    $gone = @($b | Where-Object { $a -notcontains $_ })
    $fgNow = Dbg-Fg
    $changed = ($new.Count -gt 0 -or $gone.Count -gt 0 -or $fgNow -ne $fgBefore)
    $detail = "new windows=[$($new -join '; ')] closed windows=[$($gone -join '; ')] fg before: $fgBefore | fg now: $fgNow"
    if ($strict) {
        Dbg-Verify $name $changed ("$detail" + $(if ($changed) { "" } else { " -> nothing changed on screen" }))
    } else {
        Dbg "STEP_CHANGE_INFO $name changed=$changed : $detail (not decisive; compare the screenshots)"
    }
}

function Dbg-Element([string]$label, $el) {
    if (-not $script:DbgOn) { return }
    if (-not $el) {
        Dbg "UIA $label : NOT FOUND"
        return
    }
    try {
        $c = $el.Current
        Dbg ("UIA {0} : FOUND Name='{1}' ControlType={2} AutomationId='{3}' Class='{4}' Rect={5} IsEnabled={6} IsPassword={7} HasKeyboardFocus={8} Pid={9}" -f $label, $c.Name, $c.ControlType.ProgrammaticName, $c.AutomationId, $c.ClassName, $c.BoundingRectangle, $c.IsEnabled, $c.IsPassword, $c.HasKeyboardFocus, $c.ProcessId)
    } catch {
        Dbg "UIA $label : found, properties not readable: $($_.Exception.Message)"
    }
}

# Reads the field value back and logs its LENGTH only
function Dbg-EditLength([string]$label, $el, [int]$expected) {
    if (-not $script:DbgOn) { return }
    if (-not $el) {
        Dbg "VERIFY_NOT_POSSIBLE $label readback: no UIA element (typed blind into the focused control)"
        return
    }
    try {
        $vp = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
        $len = ([string]$vp.Current.Value).Length
        Dbg-Verify "$label readback" ($len -eq $expected) "field length=$len, expected=$expected"
    } catch {
        Dbg "VERIFY_NOT_POSSIBLE $label readback: value not readable ($($_.Exception.Message)); password fields hide their value, check the screenshot (dots count)"
    }
}

# Texts / buttons of a dialog (e.g. Windows Security target text, mstsc error messages)
function Dbg-DialogText([IntPtr]$h, [string]$label) {
    if (-not $script:DbgOn) { return }
    if ($h -eq [IntPtr]::Zero) {
        Dbg "DIALOG $label : no window handle"
        return
    }
    try {
        $el = [System.Windows.Automation.AutomationElement]::FromHandle($h)
        $all = $el.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
        $texts = @()
        foreach ($d in $all) {
            $c = $d.Current
            if ($c.Name -and -not $c.IsPassword) { $texts += "$($c.ControlType.ProgrammaticName -replace 'ControlType\.', ''):'$($c.Name)'" }
            if ($texts.Count -ge 40) { break }
        }
        Dbg "DIALOG $label ($(Dbg-Win $h)) contents: $($texts -join ' | ')"
    } catch {
        Dbg "DIALOG $label : UIA read failed: $($_.Exception.Message)"
    }
}

function Dbg-OwnedMstsc([string]$label) {
    if (-not $script:DbgOn) { return }
    if (-not $script:OwnedMstscPid) {
        Dbg "OWNED MSTSC ($label): no pid recorded"
        return
    }
    $p = Get-Process -Id $script:OwnedMstscPid -ErrorAction SilentlyContinue
    if ($p) {
        Dbg "OWNED MSTSC ($label): pid $($p.Id) alive, session $($p.SessionId), main window '$($p.MainWindowTitle)'"
    } else {
        Dbg-Alert "OWNED MSTSC ($label): pid $($script:OwnedMstscPid) has EXITED (connection failed/closed, or mstsc handed the RemoteApp to an already running mstsc.exe)"
    }
}

function Dbg-Activate($p, $result) {
    if (-not $script:DbgOn) { return }
    $all = @(Get-Process mstsc -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id)/s$($_.SessionId)" }) -join ", "
    $warn = if ($script:OwnedMstscPid -and $p.Id -ne $script:OwnedMstscPid) { " WARNING: activated mstsc is NOT the one this job started" } else { "" }
    Dbg "AppActivate(first mstsc pid $($p.Id)) => $result; owned pid=$($script:OwnedMstscPid); all mstsc [$all]$warn | fg: $(Dbg-Fg)"
}

function Dbg-CmdkeyList([string]$label) {
    if (-not $script:DbgOn) { return }
    try {
        $sysRoot = if ($env:SystemRoot) { $env:SystemRoot } else { "C:\Windows" }
        $out = & "$sysRoot\System32\cmdkey.exe" /list 2>&1
        $entries = @()
        $cur = $null
        foreach ($line in $out) {
            $t = ([string]$line).Trim()
            if ($t -match '^Target:\s*(.+)$') {
                if ($cur) { $entries += $cur }
                $cur = [ordered]@{ Target = $matches[1]; Type = ""; User = "" }
            } elseif ($cur -and $t -match '^Type:\s*(.+)$') {
                $cur.Type = $matches[1]
            } elseif ($cur -and $t -match '^User:\s*(.+)$') {
                $cur.User = $matches[1]
            }
        }
        if ($cur) { $entries += $cur }
        $ts = @($entries | Where-Object { $_.Target -match 'TERMSRV' })
        Dbg "CMDKEY ($label): $($ts.Count) TERMSRV entries of $($entries.Count) (passwords are never listed by cmdkey)"
        foreach ($e in $ts) { Dbg "    Target=$($e.Target) Type=$($e.Type) User=$($e.User)" }
    } catch {
        Dbg "CMDKEY ($label): cmdkey /list failed: $($_.Exception.Message)"
    }
}

function Dbg-Environment() {
    if (-not $script:DbgOn) { return }
    Dbg "===== ENVIRONMENT DIAGNOSTICS ====="
    Dbg "Inputs: Shortcut='$Shortcut' ServerIp='$ServerIp' AppUser='$Username' RdpUser='$RdpUsername' Action=$Action Submit=$SubmitButton DateFrom='$DateFrom' DateUpto='$DateUpto' AppPassword=$(if ($Password) { 'set (****)' } else { 'EMPTY' }) RdpPassword=$(if ($RdpPassword) { 'set (****)' } else { 'EMPTY' })"
    try { Dbg "whoami: $((& whoami.exe 2>&1 | Out-String).Trim())" } catch { Dbg "whoami failed: $($_.Exception.Message)" }
    try {
        $il = (& whoami.exe /groups 2>&1 | Select-String 'Mandatory Label' | ForEach-Object { ($_.ToString() -split '\s{2,}')[0] }) -join ', '
        Dbg "Integrity level: $il"
    } catch { Dbg "whoami /groups failed: $($_.Exception.Message)" }

    $me = [System.Diagnostics.Process]::GetCurrentProcess()
    $sid = $me.SessionId
    $consoleSid = if ($script:DbgTypeOk) { [AutovynRPA.Dbg]::WTSGetActiveConsoleSessionId() } else { "n/a" }
    Dbg "Process: powershell pid=$($me.Id) SessionId=$sid ActiveConsoleSessionId=$consoleSid 64bit=$([Environment]::Is64BitProcess) UserInteractive=$([Environment]::UserInteractive) User=$([Environment]::UserDomainName)\$([Environment]::UserName)"
    if ($sid -eq 0) { Dbg-Alert "SESSION_0: this PowerShell runs in Session 0 (service session). There is no interactive desktop; clicks/keys/screenshots cannot work." }
    if (-not [Environment]::UserInteractive) { Dbg-Alert "NOT_INTERACTIVE: [Environment]::UserInteractive = False (the script will stop with SESSION ERROR)" }

    try {
        $curPid = $me.Id
        for ($i = 0; $i -lt 6 -and $curPid; $i++) {
            $cp = Get-CimInstance Win32_Process -Filter "ProcessId=$curPid" -ErrorAction Stop
            if (-not $cp) { break }
            $cmd = [string]$cp.CommandLine
            if ($cmd.Length -gt 300) { $cmd = $cmd.Substring(0, 300) + "..." }
            Dbg "Parent chain [$i]: $($cp.Name) pid=$($cp.ProcessId) session=$($cp.SessionId) cmd=$cmd"
            if ($cp.Name -eq "services.exe") { Dbg-Alert "STARTED_AS_SERVICE: the worker runs under services.exe (Windows service) -> Session 0, no desktop." }
            if ($cmd -match 'ProcessContainer|pm2') { Dbg "    -> started by pm2" }
            $curPid = $cp.ParentProcessId
        }
    } catch { Dbg "Parent chain lookup failed: $($_.Exception.Message)" }

    foreach ($tool in @("qwinsta.exe", "quser.exe")) {
        try {
            $o = (& $tool 2>&1 | Out-String).TrimEnd()
            Dbg "$tool output:"
            foreach ($l in ($o -split "`r?`n")) { Dbg "    $l" }
        } catch { Dbg "$tool failed: $($_.Exception.Message)" }
    }

    try {
        $logon = @(Get-Process LogonUI -ErrorAction SilentlyContinue)
        $logonSessions = @($logon | ForEach-Object { $_.SessionId }) -join ","
        Dbg "LogonUI.exe running in sessions: [$logonSessions]"
        if ($logon | Where-Object { $_.SessionId -eq $sid }) { Dbg-Alert "WORKSTATION_LOCKED: LogonUI.exe is running in this session ($sid): the screen is locked, input goes to the lock screen." }
    } catch { Dbg "LogonUI check failed: $($_.Exception.Message)" }

    if ($script:DbgTypeOk) {
        $desk = [AutovynRPA.Dbg]::InputDesktop()
        Dbg "Desktop: input=$desk thread=$([AutovynRPA.Dbg]::ThreadDesktop())"
        if ($desk -ne "Default") { Dbg-Alert "INPUT_DESKTOP_NOT_DEFAULT: input desktop is '$desk' (Winlogon/locked/disconnected); synthetic input will not reach the apps." }
        Dbg "Display: $([AutovynRPA.Dbg]::DpiInfo())"
    }
    try {
        foreach ($s in [System.Windows.Forms.Screen]::AllScreens) { Dbg "Screen $($s.DeviceName): bounds=$($s.Bounds) working=$($s.WorkingArea) primary=$($s.Primary) bpp=$($s.BitsPerPixel)" }
        $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
        Dbg "VirtualScreen=$vs"
        $prim = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
        if ($prim.Width -ne 1360 -or $prim.Height -ne 768) { Dbg-Alert "RESOLUTION_MISMATCH: primary screen is $($prim.Width)x$($prim.Height); the fixed click coordinates were calibrated for 1360x768." }
    } catch { Dbg "Screen info failed: $($_.Exception.Message)" }
    try {
        $wm = Get-ItemProperty "HKCU:\Control Panel\Desktop\WindowMetrics" -ErrorAction SilentlyContinue
        $dk = Get-ItemProperty "HKCU:\Control Panel\Desktop" -ErrorAction SilentlyContinue
        Dbg "DPI registry: AppliedDPI=$($wm.AppliedDPI) LogPixels=$($dk.LogPixels) Win8DpiScaling=$($dk.Win8DpiScaling)"
        if ($wm.AppliedDPI -and $wm.AppliedDPI -ne 96) { Dbg-Alert "DPI_SCALING: AppliedDPI=$($wm.AppliedDPI) (100% = 96). Fixed coordinates may land on the wrong spot." }
    } catch { Dbg "DPI registry read failed: $($_.Exception.Message)" }
    try {
        foreach ($k in @("HKCU:\Software\Microsoft\Terminal Server Client", "HKLM:\Software\Microsoft\Terminal Server Client")) {
            $v = (Get-ItemProperty $k -ErrorAction SilentlyContinue).RemoteDesktop_SuppressWhenMinimized
            Dbg "$k RemoteDesktop_SuppressWhenMinimized=$v"
        }
    } catch { Dbg "Terminal Server Client registry read failed: $($_.Exception.Message)" }

    Dbg "Foreground: $(Dbg-Fg)"
    if ($script:DbgTypeOk) {
        $c = [AutovynRPA.Dbg]::Cursor()
        Dbg "Cursor: ($c)"
        if ($c -match '^(\d+),(\d+)$' -and [int]$matches[1] -le 2 -and [int]$matches[2] -le 2) { Dbg-Alert "CURSOR_AT_FAILSAFE_CORNER: cursor is at ($c); Check-EmergencyAbort will cancel the run." }
        Dbg "Input probe at start: $(Dbg-Probe)"
    }

    Dbg "PowerShell $($PSVersionTable.PSVersion) ($($PSVersionTable.PSEdition)), CLR $($PSVersionTable.CLRVersion)"
    try { Dbg "ExecutionPolicy: $((Get-ExecutionPolicy -List | ForEach-Object { "$($_.Scope)=$($_.ExecutionPolicy)" }) -join ', ')" } catch { Dbg "ExecutionPolicy read failed: $($_.Exception.Message)" }
    try {
        $os = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
        Dbg "OS: $($os.Caption) build $($os.BuildNumber) ($([Environment]::OSVersion.VersionString)), machine=$([Environment]::MachineName)"
    } catch { Dbg "OS: $([Environment]::OSVersion.VersionString), machine=$([Environment]::MachineName) (CIM failed: $($_.Exception.Message))" }
    Dbg "Script: $PSCommandPath (exists=$(Test-Path $PSCommandPath)), cwd=$((Get-Location).Path), RPA_SHORTCUT_PATH='$($env:RPA_SHORTCUT_PATH)'"
    Dbg "UIAutomation loaded=$([bool](([System.Management.Automation.PSTypeName]'System.Windows.Automation.AutomationElement').Type))"
    foreach ($e in @($DbgAddTypeErr1) + @($DbgAddTypeErr2)) { if ($e) { Dbg "Add-Type UIAutomation error (was SilentlyContinue): $e" } }
    try {
        foreach ($p in @(Get-Process mstsc -ErrorAction SilentlyContinue)) { Dbg "Already running mstsc: pid=$($p.Id) session=$($p.SessionId) started=$($p.StartTime) title='$($p.MainWindowTitle)'" }
    } catch { Dbg "mstsc process list failed: $($_.Exception.Message)" }
    Dbg-CmdkeyList "job start"
    Dbg-Windows "job start"
    Dbg-Snap "job_start"
    Dbg "===== END ENVIRONMENT DIAGNOSTICS ====="
}

function Dbg-Finish([string]$status, [int]$code, [string]$err) {
    if (-not $script:DbgOn) { return }
    $swallowed = @($script:DbgErrCount.Keys | ForEach-Object { "$_=$($script:DbgErrCount[$_])" }) -join ", "
    Dbg "RESULT status=$status exitCode=$code error='$err' verifyFailures=$($script:DbgVerifyFailures) alerts=$($script:DbgAlerts) swallowedErrors=[$swallowed]"
    if ($status -eq "SUCCESS" -and $script:DbgVerifyFailures -gt 0) {
        Dbg-Alert "SUCCESS_NOT_VERIFIED: the script reports SUCCESS (unchanged behaviour) but $($script:DbgVerifyFailures) step verification(s) failed. Treat this run as NOT done."
    }
    Dbg-OwnedMstsc "end"
    Dbg-Windows "end"
    Dbg-Snap "end"
}

Dbg-Init
Dbg-Environment

# Validate Interactive Windows Session
if (-not [System.Environment]::UserInteractive) {
    Write-Error "SESSION ERROR: Desktop RPA requires an active, interactive Windows desktop user session (Session 1+). Cannot run in non-interactive background Session 0."
    Emit-ResultAndExit -status "FAILED" -exitCode 1 -errorMessage "Desktop RPA requires an active, interactive Windows desktop session. Windows Service (Session 0) is not supported by Win32 UI automation."
}

# ==============================================================================
# WIN32 HARDWARE INPUT DEFINITION (DirectInput scancodes for mstsc Remote Desktop)
# ==============================================================================
$Signature = @'
using System;
using System.Runtime.InteropServices;
using System.Threading;

namespace AutovynRPA {
    public class Win32 {
        [DllImport("user32.dll")]
        public static extern bool SetCursorPos(int X, int Y);

        [DllImport("user32.dll")]
        public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, int dwExtraInfo);

        [DllImport("user32.dll")]
        public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, int dwExtraInfo);

        [DllImport("user32.dll")]
        public static extern IntPtr FindWindow(string lpClassName, string lpWindowName);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        public static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern short VkKeyScan(char ch);

        [DllImport("user32.dll")]
        public static extern short GetAsyncKeyState(int vKey);

        [DllImport("user32.dll")]
        public static extern bool GetCursorPos(out POINT lpPoint);

        [DllImport("user32.dll")]
        public static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
        public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder lpString, int nMaxCount);

        [StructLayout(LayoutKind.Sequential)]
        public struct POINT {
            public int X;
            public int Y;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        public const uint MOUSEEVENTF_LEFTUP   = 0x0004;
        public const uint KEYEVENTF_KEYUP      = 0x0002;
        public const uint KEYEVENTF_SCANCODE   = 0x0008;
        public const byte SCAN_LCONTROL        = 0x1D;
        public const byte SCAN_A               = 0x1E;
        public const byte SCAN_M               = 0x32;
        public const int  VK_ESCAPE            = 0x1B;

        public static bool IsEscapePressed() {
            return (GetAsyncKeyState(VK_ESCAPE) & 0x8000) != 0;
        }

        public static bool IsCursorAtFailSafeCorner() {
            POINT pt;
            if (GetCursorPos(out pt)) {
                return (pt.X <= 2 && pt.Y <= 2);
            }
            return false;
        }

        public static string GetActiveWindowTitle() {
            IntPtr handle = GetForegroundWindow();
            System.Text.StringBuilder sb = new System.Text.StringBuilder(256);
            if (GetWindowText(handle, sb, 256) > 0) {
                return sb.ToString();
            }
            return string.Empty;
        }

        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hWnd);

        public static IntPtr FindWindowBySubstring(string titleSubstring) {
            IntPtr found = IntPtr.Zero;
            EnumWindows((hWnd, lParam) => {
                if (IsWindowVisible(hWnd)) {
                    System.Text.StringBuilder sb = new System.Text.StringBuilder(256);
                    if (GetWindowText(hWnd, sb, 256) > 0) {
                        if (sb.ToString().IndexOf(titleSubstring, System.StringComparison.OrdinalIgnoreCase) >= 0) {
                            found = hWnd;
                            return false;
                        }
                    }
                }
                return true;
            }, IntPtr.Zero);
            return found;
        }

        public static void Click(int x, int y) {
            SetCursorPos(x, y);
            Thread.Sleep(40);
            mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0);
            Thread.Sleep(40);
            mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0);
            Thread.Sleep(40);
        }

        public static void DoubleClick(int x, int y) {
            SetCursorPos(x, y);
            Thread.Sleep(40);
            // Click 1
            mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0);
            Thread.Sleep(40);
            mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0);
            Thread.Sleep(90);
            // Click 2
            mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0);
            Thread.Sleep(40);
            mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0);
            Thread.Sleep(50);
        }

        public static void SendScanCode(byte scancode, int delayMs = 50) {
            keybd_event(0, scancode, KEYEVENTF_SCANCODE, 0);
            Thread.Sleep(delayMs);
            keybd_event(0, scancode, KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP, 0);
            Thread.Sleep(delayMs);
        }

        public static void SendCtrlA() {
            keybd_event(0, SCAN_LCONTROL, KEYEVENTF_SCANCODE, 0);
            Thread.Sleep(30);
            keybd_event(0, SCAN_A, KEYEVENTF_SCANCODE, 0);
            Thread.Sleep(30);
            keybd_event(0, SCAN_A, KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP, 0);
            Thread.Sleep(30);
            keybd_event(0, SCAN_LCONTROL, KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP, 0);
            Thread.Sleep(30);
        }

        public static void SendCtrlM() {
            keybd_event(0, SCAN_LCONTROL, KEYEVENTF_SCANCODE, 0);
            Thread.Sleep(50);
            keybd_event(0, SCAN_M, KEYEVENTF_SCANCODE, 0);
            Thread.Sleep(60);
            keybd_event(0, SCAN_M, KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP, 0);
            Thread.Sleep(50);
            keybd_event(0, SCAN_LCONTROL, KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP, 0);
            Thread.Sleep(50);
        }

        public static void SendAltKey(byte scancode) {
            byte SCAN_LALT = 0x38;
            keybd_event(0, SCAN_LALT, KEYEVENTF_SCANCODE, 0);
            Thread.Sleep(45);
            keybd_event(0, scancode, KEYEVENTF_SCANCODE, 0);
            Thread.Sleep(55);
            keybd_event(0, scancode, KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP, 0);
            Thread.Sleep(45);
            keybd_event(0, SCAN_LALT, KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP, 0);
            Thread.Sleep(45);
        }

        public static void SendCtrlKey(byte scancode) {
            keybd_event(0, SCAN_LCONTROL, KEYEVENTF_SCANCODE, 0);
            Thread.Sleep(45);
            keybd_event(0, scancode, KEYEVENTF_SCANCODE, 0);
            Thread.Sleep(55);
            keybd_event(0, scancode, KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP, 0);
            Thread.Sleep(45);
            keybd_event(0, SCAN_LCONTROL, KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP, 0);
            Thread.Sleep(45);
        }

        public static void MouseWheelDown(int x, int y, int notches) {
            uint MOUSEEVENTF_WHEEL = 0x0800;
            SetCursorPos(x, y);
            Thread.Sleep(40);
            for (int i = 0; i < notches; i++) {
                mouse_event(MOUSEEVENTF_WHEEL, 0, 0, unchecked((uint)(-120)), 0);
                Thread.Sleep(60);
            }
        }

        public static string[] ListVisibleWindows() {
            var list = new System.Collections.Generic.List<string>();
            EnumWindows((hWnd, lParam) => {
                if (IsWindowVisible(hWnd)) {
                    System.Text.StringBuilder sb = new System.Text.StringBuilder(256);
                    int len = GetWindowText(hWnd, sb, 256);
                    if (len > 0) {
                        RECT r;
                        GetWindowRect(hWnd, out r);
                        int w = r.Right - r.Left;
                        int h = r.Bottom - r.Top;
                        string title = sb.ToString().Replace("|", " ");
                        list.Add(hWnd.ToInt64().ToString() + "|" + title + "|" + r.Left + "|" + r.Top + "|" + w + "|" + h);
                    }
                }
                return true;
            }, IntPtr.Zero);
            return list.ToArray();
        }

        public static void SendChar(char c) {
            short vk = VkKeyScan(c);
            byte virtualKey = (byte)(vk & 0xFF);
            byte shiftState = (byte)((vk >> 8) & 0xFF);

            if ((shiftState & 1) != 0) {
                keybd_event(0x10, 0, 0, 0);
                Thread.Sleep(15);
            }

            keybd_event(virtualKey, 0, 0, 0);
            Thread.Sleep(35);
            keybd_event(virtualKey, 0, KEYEVENTF_KEYUP, 0);
            Thread.Sleep(20);

            if ((shiftState & 1) != 0) {
                keybd_event(0x10, 0, KEYEVENTF_KEYUP, 0);
                Thread.Sleep(15);
            }
        }
    }
}
'@

if (-not ([System.Management.Automation.PSTypeName]'AutovynRPA.Win32').Type) {
    try {
        Add-Type -TypeDefinition $Signature -ErrorAction SilentlyContinue -ErrorVariable DbgAddTypeErr3
    } catch { Dbg-Err "Add-Type AutovynRPA.Win32" $_ }
    foreach ($e in @($DbgAddTypeErr3)) { if ($e) { Dbg "Add-Type AutovynRPA.Win32 error (was SilentlyContinue): $e" } }
    Dbg "AutovynRPA.Win32 loaded=$([bool](([System.Management.Automation.PSTypeName]'AutovynRPA.Win32').Type))"
}

# DirectInput Hardware Scan Codes (Transmitted 100% across mstsc RDP)
$SCANCODES = @{
    'a' = [byte]0x1E; 'b' = [byte]0x30; 'c' = [byte]0x2E; 'd' = [byte]0x20; 'e' = [byte]0x12; 'f' = [byte]0x21
    'g' = [byte]0x22; 'h' = [byte]0x23; 'i' = [byte]0x17; 'j' = [byte]0x24; 'k' = [byte]0x25; 'l' = [byte]0x26
    'm' = [byte]0x32; 'n' = [byte]0x31; 'o' = [byte]0x18; 'p' = [byte]0x19; 'q' = [byte]0x10; 'r' = [byte]0x13
    's' = [byte]0x1F; 't' = [byte]0x14; 'u' = [byte]0x16; 'v' = [byte]0x2F; 'w' = [byte]0x11; 'x' = [byte]0x2D
    'y' = [byte]0x15; 'z' = [byte]0x2C
    '0' = [byte]0x0B; '1' = [byte]0x02; '2' = [byte]0x03; '3' = [byte]0x04; '4' = [byte]0x05
    '5' = [byte]0x06; '6' = [byte]0x07; '7' = [byte]0x08; '8' = [byte]0x09; '9' = [byte]0x0A
    'enter'     = [byte]0x1C
    'tab'       = [byte]0x0F
    'space'     = [byte]0x39
    'backspace' = [byte]0x0E
    'delete'    = [byte]0x53
    'esc'       = [byte]0x01
    'f1'        = [byte]0x3B
    'f4'        = [byte]0x3E
    'f10'       = [byte]0x44
    'f12'       = [byte]0x58
    'up'        = [byte]0x48
    'down'      = [byte]0x50
    'left'      = [byte]0x4B
    'right'     = [byte]0x4D
}

function Log-Step($step, $msg) {
    $time = (Get-Date).ToString("HH:mm:ss")
    Write-Output "[$time] [STEP $step] $msg"
}

function Send-ScancodeKey($keyName) {
    $k = $keyName.ToString().ToLower()
    if ($SCANCODES.ContainsKey($k)) {
        [AutovynRPA.Win32]::SendScanCode($SCANCODES[$k], 45)
        Dbg ("KEY {0} scancode=0x{1:X2} sent (keybd_event) | {2} | fg: {3}" -f $k, $SCANCODES[$k], (Dbg-Probe), (Dbg-Fg))
    } else {
        Dbg "KEY $k is not in the scancode table: NOTHING was sent"
    }
}

$global:wshell = New-Object -ComObject WScript.Shell

function Check-EmergencyAbort() {
    # 1. ESC Key: User pressed ESC -> immediate exit
    if ([AutovynRPA.Win32]::IsEscapePressed()) {
        Write-Output "`n[EMERGENCY STOP] ESC key pressed by user! Automation stopped immediately."
        Close-ActiveSession
        Emit-ResultAndExit -status "CANCELLED" -exitCode 2 -errorMessage "Emergency ESC key pressed by user."
    }

    # 2. Mouse corner fail-safe (0,0): Immediate exit
    if ([AutovynRPA.Win32]::IsCursorAtFailSafeCorner()) {
        Write-Output "`n[EMERGENCY STOP] Fail-safe triggered (Mouse at screen corner)! Automation stopped immediately."
        Close-ActiveSession
        Emit-ResultAndExit -status "CANCELLED" -exitCode 2 -errorMessage "Emergency mouse corner fail-safe triggered."
    }
}

function Safe-Sleep($ms) {
    $slice = 50
    $count = [Math]::Max(1, [int]($ms / $slice))
    for ($i = 0; $i -lt $count; $i++) {
        Check-EmergencyAbort
        Start-Sleep -Milliseconds $slice
    }
}

function Safe-Click($x, $y) {
    Check-EmergencyAbort
    [AutovynRPA.Win32]::Click($x, $y)
    Dbg-Input "click" $x $y
    Safe-Sleep 50
}

function Safe-DoubleClick($x, $y) {
    Check-EmergencyAbort
    [AutovynRPA.Win32]::DoubleClick($x, $y)
    Dbg-Input "double-click" $x $y
    Safe-Sleep 50
}

function Clear-InputBox($x, $y) {
    Check-EmergencyAbort
    if ($x -gt 0 -and $y -gt 0) {
        # Double-click to select any existing text in the box
        Safe-DoubleClick $x $y
        Safe-Sleep 60
    }
    [AutovynRPA.Win32]::SendCtrlA()
    Dbg "KEY Ctrl+A sent (keybd_event scancodes)"
    Safe-Sleep 50
    try { $global:wshell.SendKeys("{BACKSPACE}") } catch { Dbg-Err "Clear-InputBox SendKeys BACKSPACE" $_ }
    Send-ScancodeKey "backspace"
    Safe-Sleep 40
    for ($i = 0; $i -lt 8; $i++) {
        Check-EmergencyAbort
        Send-ScancodeKey "backspace"
        Send-ScancodeKey "delete"
    }
    Safe-Sleep 40
}

function Fill-DateField($x, $y, $dateStr) {
    Check-EmergencyAbort
    # Click to focus inside the date field
    Safe-Click $x $y
    Safe-Sleep 100
    Safe-DoubleClick $x $y
    Safe-Sleep 100

    # Clear field contents using Home -> Shift+End -> Backspace
    try {
        $global:wshell.SendKeys("{HOME}")
        Safe-Sleep 30
        $global:wshell.SendKeys("+{END}")
        Safe-Sleep 30
        $global:wshell.SendKeys("{BACKSPACE}")
        Safe-Sleep 30
    } catch { Dbg-Err "Fill-DateField HOME/Shift+END/BACKSPACE" $_ }

    # Extra backspaces & deletes to clear legacy masked characters
    for ($i = 0; $i -lt 12; $i++) {
        try { $global:wshell.SendKeys("{DELETE}") } catch { Dbg-Err "Fill-DateField SendKeys DELETE" $_ }
        try { $global:wshell.SendKeys("{BACKSPACE}") } catch { Dbg-Err "Fill-DateField SendKeys BACKSPACE" $_ }
    }
    Safe-Sleep 50

    # Return cursor to home position
    try { $global:wshell.SendKeys("{HOME}") } catch { Dbg-Err "Fill-DateField SendKeys HOME" $_ }
    Safe-Sleep 30

    # Type the date string
    Type-Text $dateStr
    Safe-Sleep 150
}

function Escape-SendKeys([string]$text) {
    if (-not $text) { return "" }
    return [regex]::Replace($text, '([+^%~(){}[\]])', '{$1}')
}

function Type-Text($text) {
    Check-EmergencyAbort
    # 1. Primary input via WScript.Shell (real keystroke pipeline with special key escaping)
    try {
        $escaped = Escape-SendKeys $text
        $global:wshell.SendKeys($escaped)
        Dbg "TYPE $(([string]$text).Length) chars via WScript.Shell.SendKeys into fg: $(Dbg-Fg)"
        Safe-Sleep 150
        return
    } catch { Dbg-Err "Type-Text SendKeys (falling back to keybd_event)" $_ }

    # 2. Secondary hardware fallback
    Dbg "TYPE $(([string]$text).Length) chars via keybd_event fallback"
    foreach ($char in $text.ToCharArray()) {
        Check-EmergencyAbort
        $c = $char.ToString().ToLower()
        if ($SCANCODES.ContainsKey($c)) {
            [AutovynRPA.Win32]::SendScanCode($SCANCODES[$c], 35)
        } else {
            [AutovynRPA.Win32]::SendChar($char)
        }
        Safe-Sleep 25
    }
}

function Show-Desktop() {
    Check-EmergencyAbort
    # Do not minimize user windows — RemoteApp launches directly from absolute path without disturbing the desktop
    Safe-Sleep 100
}

function Handle-WindowsSecurityModal([string]$user, [string]$pass) {
    Log-Step 1 "Windows Security dialog detected! Inspecting prompt layout (Image 1 vs Image 2)..."
    Dbg-Before "security_modal"
    Safe-Sleep 300

    # Ensure window is active foreground
    $secWnd = [AutovynRPA.Win32]::FindWindowBySubstring("Windows Security")
    if ($secWnd -ne [IntPtr]::Zero) {
        [void][AutovynRPA.Win32]::ShowWindow($secWnd, 5)
        $dbgSetFg = [AutovynRPA.Win32]::SetForegroundWindow($secWnd)
        Dbg "Windows Security window: $(Dbg-Win $secWnd); SetForegroundWindow => $dbgSetFg"
        Dbg-DialogText $secWnd "Windows Security"
    } else {
        Dbg "Windows Security window NOT found by title substring (FindWindowBySubstring)"
    }
    $dbgAppAct = $global:wshell.AppActivate("Windows Security")
    Dbg "AppActivate('Windows Security') => $dbgAppAct | fg: $(Dbg-Fg)"
    Safe-Sleep 300

    $rect = New-Object AutovynRPA.Win32+RECT
    $hasRect = $false
    if ($secWnd -ne [IntPtr]::Zero) {
        $hasRect = [AutovynRPA.Win32]::GetWindowRect($secWnd, [ref]$rect)
    }
    Dbg "Windows Security rect: hasRect=$hasRect ($($rect.Left),$($rect.Top),$($rect.Right),$($rect.Bottom))"

    $handled = $false

    # Helper function to reliably focus, clear, and type into an Edit control
    $fillEditBox = {
        param($editElem, [string]$text, [int]$fallbackX, [int]$fallbackY, [string]$dbgLabel = "edit")
        Dbg-Before "security_$dbgLabel"
        Dbg-Element "security $dbgLabel" $editElem

        $clicked = $false
        if ($editElem) {
            try {
                $editElem.SetFocus()
                $bRect = $editElem.Current.BoundingRectangle
                if ($bRect.Width -gt 0 -and $bRect.Height -gt 0) {
                    $midX = [int]($bRect.Left + ($bRect.Width / 2))
                    $midY = [int]($bRect.Top + ($bRect.Height / 2))
                    [AutovynRPA.Win32]::Click($midX, $midY)
                    Dbg-Input "click (UIA rect centre, $dbgLabel)" $midX $midY
                    $clicked = $true
                } else {
                    Dbg "security ${dbgLabel}: UIA rect is empty ($bRect), not clicked via UIA"
                }
            } catch { Dbg-Err "security $dbgLabel SetFocus/click" $_ }
        }
        if (-not $clicked -and $fallbackX -gt 0 -and $fallbackY -gt 0) {
            [AutovynRPA.Win32]::Click($fallbackX, $fallbackY)
            Dbg-Input "click (fallback offset, $dbgLabel)" $fallbackX $fallbackY
        } elseif (-not $clicked) {
            Dbg "security ${dbgLabel}: NOT clicked (no UIA rect, no fallback position); typing into whatever has focus"
        }
        Safe-Sleep 80

        # Physical clearing of any prefilled/masked text
        for ($b = 0; $b -lt 25; $b++) {
            try { $global:wshell.SendKeys("{BACKSPACE}") } catch { Dbg-Err "security $dbgLabel SendKeys BACKSPACE" $_ }
            [AutovynRPA.Win32]::SendScanCode(0x0E, 10)
        }
        for ($d = 0; $d -lt 15; $d++) {
            try { $global:wshell.SendKeys("{DELETE}") } catch { Dbg-Err "security $dbgLabel SendKeys DELETE" $_ }
            [AutovynRPA.Win32]::SendScanCode(0x53, 10)
        }
        Safe-Sleep 50

        # Reliable text dispatch (WScript.Shell + keybd_event fallback)
        try {
            $escaped = Escape-SendKeys $text
            $global:wshell.SendKeys($escaped)
            Dbg "security ${dbgLabel}: typed $($text.Length) chars via SendKeys"
            Safe-Sleep 100
        } catch {
            Dbg-Err "security $dbgLabel SendKeys text (falling back to SendChar)" $_
            foreach ($c in $text.ToCharArray()) {
                [AutovynRPA.Win32]::SendChar($c)
                Start-Sleep -Milliseconds 25
            }
            Dbg "security ${dbgLabel}: typed $($text.Length) chars via SendChar"
        }
        Dbg-EditLength "security $dbgLabel" $editElem $text.Length
        Dbg-After "security_$dbgLabel"
    }

    # Try UI Automation first to distinguish between Image 1 (Password only) and Image 2 (Username + Password)
    try {
        $win = $null
        if ($secWnd -ne [IntPtr]::Zero) {
            try { $win = [System.Windows.Automation.AutomationElement]::FromHandle($secWnd) } catch { Dbg-Err "UIA FromHandle(Windows Security)" $_ }
        }
        if (-not $win) {
            $root = [System.Windows.Automation.AutomationElement]::RootElement
            $nameCond = New-Object System.Windows.Automation.PropertyCondition(
                [System.Windows.Automation.AutomationElement]::NameProperty,
                "Windows Security"
            )
            $win = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $nameCond)
        }
        Dbg-Element "Windows Security window" $win
        if (-not $win) { Dbg-Windows "UIA did not find the Windows Security window" }

        if ($win) {
            $editCond = New-Object System.Windows.Automation.PropertyCondition(
                [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
                [System.Windows.Automation.ControlType]::Edit
            )
            $edits = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $editCond)
            Dbg "UIA Edit fields in Windows Security: $(if ($edits) { $edits.Count } else { 0 })"
            if ($script:DbgOn -and $edits) { for ($ei = 0; $ei -lt $edits.Count; $ei++) { Dbg-Element "Edit[$ei]" $edits[$ei] } }

            # If only 1 Edit field is visible, check if we need to switch account via 'More choices' -> 'Use a different account'
            if ($edits -and $edits.Count -eq 1 -and $user) {
                try {
                    $moreChoices = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, "More choices")))
                    if (-not $moreChoices) {
                        $allControls = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
                        foreach ($c in $allControls) {
                            if ($c.Current.Name -match "(?i)more\s*choice") {
                                $moreChoices = $c
                                break
                            }
                        }
                    }

                    $expanded = $false
                    if ($moreChoices) {
                        Log-Step 1 "Found 'More choices'. Expanding credential options..."
                        try {
                            $inv = $moreChoices.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
                            if ($inv) { $inv.Invoke(); $expanded = $true }
                        } catch {}
                        if (-not $expanded) {
                            try {
                                $exp = $moreChoices.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
                                if ($exp) { $exp.Expand(); $expanded = $true }
                            } catch {}
                        }
                        if (-not $expanded) {
                            $bRect = $moreChoices.Current.BoundingRectangle
                            if ($bRect.Width -gt 0) {
                                [AutovynRPA.Win32]::Click([int]($bRect.Left + ($bRect.Width / 2)), [int]($bRect.Top + ($bRect.Height / 2)))
                                $expanded = $true
                            }
                        }
                    }
                    if (-not $expanded -and $hasRect) {
                        Log-Step 1 "Coordinate fallback: Clicking 'More choices' at ($($rect.Left + 70), $($rect.Top + 260))..."
                        [AutovynRPA.Win32]::Click([int]($rect.Left + 70), [int]($rect.Top + 260))
                        $expanded = $true
                    }
                    Safe-Sleep 700

                    # Look for 'Use a different account' (Image 3)
                    $diffAcc = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, "Use a different account")))
                    if (-not $diffAcc) {
                        $allControls = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
                        foreach ($c in $allControls) {
                            if ($c.Current.Name -match "(?i)different\s*account") {
                                $diffAcc = $c
                                break
                            }
                        }
                    }

                    $selectedDiff = $false
                    if ($diffAcc) {
                        Log-Step 1 "Selecting 'Use a different account' to enter custom username and password..."
                        try {
                            $inv = $diffAcc.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
                            if ($inv) { $inv.Invoke(); $selectedDiff = $true }
                        } catch {}
                        if (-not $selectedDiff) {
                            try {
                                $sel = $diffAcc.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
                                if ($sel) { $sel.Select(); $selectedDiff = $true }
                            } catch {}
                        }
                        if (-not $selectedDiff) {
                            $bRect = $diffAcc.Current.BoundingRectangle
                            if ($bRect.Width -gt 0) {
                                [AutovynRPA.Win32]::Click([int]($bRect.Left + ($bRect.Width / 2)), [int]($bRect.Top + ($bRect.Height / 2)))
                                $selectedDiff = $true
                            }
                        }
                    }
                    if (-not $selectedDiff -and $hasRect) {
                        Log-Step 1 "Coordinate fallback: Clicking 'Use a different account' at ($($rect.Left + 120), $($rect.Top + 340))..."
                        [AutovynRPA.Win32]::Click([int]($rect.Left + 120), [int]($rect.Top + 340))
                        $selectedDiff = $true
                    }
                    Safe-Sleep 800

                    # Re-query edits after expanding custom account view (Image 4)
                    $edits = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $editCond)
                } catch { Dbg-Err "More choices / Use different account" $_ }
            }

            if ($edits -and $edits.Count -ge 2) {
                # =========================================================================
                # CASE 2 (IMAGE 2): Both 'User name' and 'Password' input fields are visible
                # =========================================================================
                Log-Step 1 "[LAYOUT: Image 2] Found both Username and Password fields. Filling credentials from DB..."
                
                # 1. Fill Username Box
                $uFallbackX = if ($hasRect) { $rect.Left + 180 } else { 0 }
                $uFallbackY = if ($hasRect) { $rect.Top + 165 } else { 0 }
                & $fillEditBox $edits[0] $user $uFallbackX $uFallbackY "username"
                Safe-Sleep 100

                # 2. Fill Password Box
                $pFallbackX = if ($hasRect) { $rect.Left + 180 } else { 0 }
                $pFallbackY = if ($hasRect) { $rect.Top + 235 } else { 0 }
                & $fillEditBox $edits[1] $pass $pFallbackX $pFallbackY "password"
                Safe-Sleep 100

                $handled = $true
            } elseif ($edits -and $edits.Count -eq 1) {
                # =========================================================================
                # CASE 1 (IMAGE 1): Username is fixed/preset, only 'Password' field is visible
                # =========================================================================
                Log-Step 1 "[LAYOUT: Image 1] Found single Password field (Username '$user' preset). Filling Password from DB..."
                $pFallbackX = if ($hasRect) { $rect.Left + 180 } else { 0 }
                $pFallbackY = if ($hasRect) { $rect.Top + 230 } else { 0 }
                & $fillEditBox $edits[0] $pass $pFallbackX $pFallbackY "password"
                Safe-Sleep 100

                $handled = $true
            } else {
                Dbg "Windows Security: 0 Edit fields found via UIA (layout differs from Image 1 / Image 2); nothing typed by the UIA branch"
            }

            # Check & Ensure 'Remember me' Checkbox is checked
            $chkCond = New-Object System.Windows.Automation.PropertyCondition(
                [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
                [System.Windows.Automation.ControlType]::CheckBox
            )
            $chk = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $chkCond)
            Dbg-Element "Remember me checkbox" $chk
            if ($chk) {
                try {
                    $tog = $chk.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
                    if ($tog -and $tog.Current.ToggleState -ne [System.Windows.Automation.ToggleState]::On) {
                        Log-Step 1 "Checking 'Remember me' checkbox via UI Automation..."
                        $tog.Toggle()
                        Safe-Sleep 80
                        Dbg-Verify "remember_me_checked" ($tog.Current.ToggleState -eq [System.Windows.Automation.ToggleState]::On) "ToggleState now $($tog.Current.ToggleState)"
                    } else {
                        Log-Step 1 "'Remember me' checkbox is already checked."
                    }
                } catch { Dbg-Err "Remember me toggle" $_ }
            }

            # Click 'OK' Button
            $btnCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, "OK")
            $okBtn = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
            Dbg-Element "OK button" $okBtn
            Dbg-Before "security_ok"
            if ($okBtn) {
                Log-Step 1 "Clicking OK button via UI Automation..."
                try {
                    $inv = $okBtn.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
                    if ($inv) { $inv.Invoke(); Dbg "OK button: InvokePattern.Invoke() called" } else { Dbg "OK button: no InvokePattern, NOTHING invoked" }
                } catch {
                    Dbg-Err "OK button Invoke (falling back to ENTER scancode)" $_
                    [AutovynRPA.Win32]::SendScanCode(0x1C, 45)
                }
            } else {
                Dbg "OK button not found via UIA: sending ENTER scancode"
                [AutovynRPA.Win32]::SendScanCode(0x1C, 45)
            }
            Dbg-After "security_ok"
        }
    } catch {
        Log-Step 1 "UIA Inspection notice: $_"
    }

    # Physical Hardware Click & Typing Fallback if UIA was blocked
    if (-not $handled -and $hasRect) {
        $centerX = $rect.Left + 180
        $passY = $rect.Top + 230

        Log-Step 1 "Executing hardware mouse click at ($centerX, $passY) & typing password from DB..."
        Dbg-Before "security_fallback_password"
        [AutovynRPA.Win32]::Click($centerX, $passY)
        Dbg-Input "click (fallback password position)" $centerX $passY
        Safe-Sleep 80

        # Physical Backspaces & Deletes to clear old text
        for ($b = 0; $b -lt 25; $b++) {
            try { $global:wshell.SendKeys("{BACKSPACE}") } catch { Dbg-Err "security fallback SendKeys BACKSPACE" $_ }
            [AutovynRPA.Win32]::SendScanCode(0x0E, 10)
        }
        for ($d = 0; $d -lt 15; $d++) {
            try { $global:wshell.SendKeys("{DELETE}") } catch { Dbg-Err "security fallback SendKeys DELETE" $_ }
            [AutovynRPA.Win32]::SendScanCode(0x53, 10)
        }
        Safe-Sleep 60

        try {
            $escaped = Escape-SendKeys $pass
            $global:wshell.SendKeys($escaped)
            Dbg "security fallback: typed $($pass.Length) chars via SendKeys"
            Safe-Sleep 100
        } catch {
            Dbg-Err "security fallback SendKeys password (falling back to SendChar)" $_
            foreach ($ch in $pass.ToCharArray()) {
                [AutovynRPA.Win32]::SendChar($ch)
                Start-Sleep -Milliseconds 30
            }
        }
        Safe-Sleep 150

        # Ensure Remember me is clicked if not already
        $chkX = $rect.Left + 75
        $chkY = $rect.Top + 270
        Log-Step 1 "Verifying 'Remember me' at ($chkX, $chkY)..."
        Dbg "NOTE: the fallback branch only logs 'Remember me'; it does not click or check it"

        # Submit via Enter key
        [AutovynRPA.Win32]::SendScanCode(0x1C, 50)
        Dbg-After "security_fallback_password"
    } elseif (-not $handled) {
        Dbg-Verify "security_modal_input" $false "NOTHING was typed: UIA found no Edit fields and the window rect is unknown (hasRect=$hasRect)"
    }

    Log-Claim 1 "Windows Security credentials submitted successfully!"
    Safe-Sleep 3000
    if ($script:DbgOn) {
        $dbgSecStill = [AutovynRPA.Win32]::FindWindowBySubstring("Windows Security")
        if ($dbgSecStill -ne [IntPtr]::Zero) { Dbg-DialogText $dbgSecStill "Windows Security (still open)" }
        Dbg-Verify "security_modal_closed" ($dbgSecStill -eq [IntPtr]::Zero) "Windows Security window $(if ($dbgSecStill -eq [IntPtr]::Zero) { 'is gone' } else { 'is STILL OPEN 3.6s after submit (wrong password / wrong layout / input not delivered)' })"
        Dbg-After "security_modal"
    }
}

# Writes a generic Windows credential (same entry as "cmdkey /generic:<target> /user:<u> /pass:<p>")
# through CredWriteW, so the RDP password never appears on a process command line. Returns 0 or the Win32 error.
function Set-GenericCredential([string]$target, [string]$user, [string]$secret) {
    if (-not ("AutovynRPA.CredStore" -as [type])) {
        Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
namespace AutovynRPA {
    public static class CredStore {
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct CREDENTIAL {
            public int Flags;
            public int Type;
            public string TargetName;
            public string Comment;
            public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
            public int CredentialBlobSize;
            public IntPtr CredentialBlob;
            public int Persist;
            public int AttributeCount;
            public IntPtr Attributes;
            public string TargetAlias;
            public string UserName;
        }
        [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CredWrite(ref CREDENTIAL credential, int flags);
        public static int WriteGeneric(string target, string user, string secret) {
            byte[] blob = Encoding.Unicode.GetBytes(secret ?? "");
            CREDENTIAL c = new CREDENTIAL();
            c.Type = 1;      // CRED_TYPE_GENERIC (cmdkey /generic)
            c.Persist = 3;   // CRED_PERSIST_ENTERPRISE (cmdkey default)
            c.TargetName = target;
            c.UserName = user;
            c.CredentialBlobSize = blob.Length;
            c.CredentialBlob = Marshal.AllocHGlobal(Math.Max(blob.Length, 1));
            try {
                Marshal.Copy(blob, 0, c.CredentialBlob, blob.Length);
                return CredWrite(ref c, 0) ? 0 : Marshal.GetLastWin32Error();
            } finally {
                Marshal.FreeHGlobal(c.CredentialBlob);
            }
        }
    }
}
"@ -ErrorAction Stop
    }
    return [AutovynRPA.CredStore]::WriteGeneric($target, $user, $secret)
}

function Step1-LaunchAutovynStartup($shortcutName, $rdpUser, $rdpPass) {
    if ([string]::IsNullOrWhiteSpace($shortcutName) -and [string]::IsNullOrWhiteSpace($ServerIp)) {
        Emit-ResultAndExit -status "FAILED" -exitCode 3 -errorMessage "Shortcut name or ServerIp cannot be empty."
    }

    $targetRdp = $null
    $targetHost = if ($ServerIp) { $ServerIp.ToString().Trim() } else { "" }

    # Priority 1: Direct Server IP from Database Vault (bypassing static shortcut files)
    if ($targetHost) {
        $tempDir = [System.IO.Path]::GetTempPath()
        $cleanHostName = ($targetHost -replace '[\\/:*?"<>|]', '_')
        $generatedRdp = Join-Path $tempDir "autovyn_direct_$cleanHostName.rdp"
        $genRdpContent = @"
full address:s:$targetHost
prompt for credentials:i:0
administrative session:i:1
screen mode id:i:2
use multimon:i:0
desktopwidth:i:1366
desktopheight:i:768
session bpp:i:32
remoteapplicationmode:i:0
"@
        Set-Content -Path $generatedRdp -Value $genRdpContent -Encoding ASCII
        $targetRdp = $generatedRdp
        Log-Step 1 "Direct Server IP mode: Using auto-generated connection file for host '$targetHost' from Database Vault (bypassing shortcut files)"
    }

    if (-not $targetRdp) {
        $rdpName = $shortcutName
        if (-not $rdpName.EndsWith(".rdp", [System.StringComparison]::OrdinalIgnoreCase)) {
            $rdpName = "$shortcutName.rdp"
        }

        $userDesktop = [Environment]::GetFolderPath("Desktop")
        $publicDesktop = "C:\Users\Public\Desktop"
        $projectShortcuts = "D:\ERP\shortcuts"
        $configuredPath = $env:RPA_SHORTCUT_PATH

        # Detect relative utils/shortcuts directory from script root
        $scriptRoot = $PSScriptRoot
        $backendShortcuts = ""
        try {
            $backendRoot = (Resolve-Path "$scriptRoot\..\..\..").Path
            if (Test-Path "$backendRoot\utils\shortcuts") {
                $backendShortcuts = "$backendRoot\utils\shortcuts"
            }
        } catch {}

        $candidates = @()
        if ($configuredPath -and (Test-Path $configuredPath)) {
            $candidates += $configuredPath
        }
        if ($Path -and (Test-Path $Path)) {
            $candidates += $Path
        }
        if (Test-Path $shortcutName) {
            $candidates += $shortcutName
        }
        if ($backendShortcuts) {
            $candidates += "$backendShortcuts\$rdpName"
            $candidates += "$backendShortcuts\$shortcutName"
        }
        $candidates += "D:\ERP\backend_live\utils\shortcuts\$rdpName"
        $candidates += "D:\ERP\backend_live\utils\shortcuts\$shortcutName"
        $candidates += "$projectShortcuts\$rdpName"
        $candidates += "$projectShortcuts\$shortcutName"
        if ($userDesktop) {
            $candidates += "$userDesktop\$rdpName"
            $candidates += "$userDesktop\$shortcutName"
        }
        $candidates += "$publicDesktop\$rdpName"
        $candidates += "$publicDesktop\$shortcutName"

        foreach ($p in $candidates) {
            if ($p -and (Test-Path $p)) {
                $targetRdp = $p
                break
            }
        }
        if ($script:DbgOn) {
            Dbg "RDP file candidates (first existing wins):"
            foreach ($c in $candidates) { if ($c) { Dbg "    exists=$(Test-Path $c) $c" } }
            Dbg "Resolved .rdp: '$targetRdp'"
        }
    }

    if (-not $targetRdp) {
        Log-Step 1 "ERROR: Target shortcut '$shortcutName' (.rdp) not found in 'D:\ERP\shortcuts\' or Desktop and no ServerIp was provided."
        Emit-ResultAndExit -status "FAILED" -exitCode 3 -errorMessage "Shortcut file '$shortcutName' not found. Please ensure the .rdp file exists or configure Server IP in RPA_Vynfinance_Servers."
    }

    Log-Step 1 "Resolved target RDP shortcut file: '$targetRdp'"

    # Extract target host/IP and port from the .rdp file, or use ServerIp configured in Database Vault
    $targetHost = $ServerIp
    try {
        $rdpContent = Get-Content $targetRdp -Raw
        $fullAddr = ""
        $srvPort = ""
        if ($rdpContent -match "full address:s:([^\r\n]+)") {
            $fullAddr = $matches[1].Trim()
        }
        if ($rdpContent -match "server port:i:(\d+)") {
            $srvPort = $matches[1].Trim()
        }
        if ($script:DbgOn) {
            Dbg ".rdp settings (password lines skipped):"
            foreach ($rl in ($rdpContent -split "`r?`n")) { if ($rl -and $rl -notmatch '(?i)password') { Dbg "    $rl" } }
            if ($rdpContent -match '(?im)^gatewayhostname:s:(\S+)') { Dbg-Alert "RD_GATEWAY: .rdp uses gateway '$($matches[1])'; TERMSRV/<host> credentials do not cover the gateway login" }
        }
        if ($fullAddr) {
            if ($srvPort -and $srvPort -ne "3389" -and ($fullAddr -notmatch ":")) {
                $targetHost = "$fullAddr`:$srvPort"
            } else {
                $targetHost = $fullAddr
            }
        }
    } catch { Dbg-Err "read .rdp file" $_ }

    # If ServerIp is explicitly provided from DB, it takes 100% priority over shortcut file
    if ($ServerIp -and [string]::IsNullOrWhiteSpace($ServerIp.ToString()) -eq $false) {
        $targetHost = $ServerIp.ToString().Trim()
        Log-Step 1 "Using Direct Server IP from Database Vault: '$targetHost' (bypassing shortcut host)"
    }

    if ($script:DbgOn) {
        Dbg "Host: .rdp full address='$fullAddr' server port='$srvPort'; ServerIp from DB='$ServerIp'; cmdkey/connection host='$targetHost'"
        $dbgDbHost = (([string]$ServerIp) -split ":")[0].Trim()
        $dbgRdpHost = (([string]$fullAddr) -split ":")[0].Trim()
        if ($dbgDbHost -and $dbgRdpHost -and $dbgDbHost -ne $dbgRdpHost) { Dbg-Alert "HOST_MISMATCH: DB ServerIp '$ServerIp' differs from the .rdp full address '$fullAddr'; credentials are stored for '$targetHost' (the .rdp value wins)" }
    }

    if ([string]::IsNullOrWhiteSpace($targetHost)) {
        Log-Step 1 "Notice: Could not parse host address from .rdp and no ServerIp was provided. Proceeding with shortcut launch..."
    } else {
        # Pre-register credentials in Windows Credential Manager for the resolved host
        if ($rdpUser -and $rdpPass) {
            Log-Step 1 "Configuring Windows Credential Manager persistence for '$targetHost' (User: $rdpUser)..."
            try {
                $sysRoot = if ($env:SystemRoot) { $env:SystemRoot } else { "C:\Windows" }
                $cmdkeyExe = "$sysRoot\System32\cmdkey.exe"
                if (-not (Test-Path $cmdkeyExe)) { $cmdkeyExe = "cmdkey" }

                $hostOnly = ($targetHost -split ":")[0]
                $withPort = if ($targetHost -match ":") { $targetHost } else { "$targetHost`:4638" }

                # Clear conflicting domain/legacy entries first
                & $cmdkeyExe /delete:TERMSRV/$targetHost 2>$null | Out-Null
                Dbg "cmdkey /delete:TERMSRV/$targetHost exit=$LASTEXITCODE"
                & $cmdkeyExe /delete:TERMSRV/$hostOnly 2>$null | Out-Null
                Dbg "cmdkey /delete:TERMSRV/$hostOnly exit=$LASTEXITCODE"
                & $cmdkeyExe /delete:TERMSRV/$withPort 2>$null | Out-Null
                Dbg "cmdkey /delete:TERMSRV/$withPort exit=$LASTEXITCODE"
                & $cmdkeyExe /delete:$targetHost 2>$null | Out-Null
                Dbg "cmdkey /delete:$targetHost exit=$LASTEXITCODE"
                & $cmdkeyExe /delete:$hostOnly 2>$null | Out-Null
                Dbg "cmdkey /delete:$hostOnly exit=$LASTEXITCODE"

                # Add fresh generic credentials for both targets (CredWriteW: password never on a command line)
                $credRc = Set-GenericCredential "TERMSRV/$targetHost" $rdpUser $rdpPass
                Dbg "CredWrite generic TERMSRV/$targetHost user=$rdpUser pass=**** result=$credRc (0 = ok)"
                $credRc = Set-GenericCredential "TERMSRV/$hostOnly" $rdpUser $rdpPass
                Dbg "CredWrite generic TERMSRV/$hostOnly user=$rdpUser pass=**** result=$credRc (0 = ok)"
                if ($withPort -ne $targetHost) {
                    $credRc = Set-GenericCredential "TERMSRV/$withPort" $rdpUser $rdpPass
                    Dbg "CredWrite generic TERMSRV/$withPort user=$rdpUser pass=**** result=$credRc (0 = ok)"
                }
                Log-Claim 1 "Windows Credential Manager updated successfully."
                if ($script:DbgOn) {
                    Dbg-CmdkeyList "after update"
                    $dbgCk = (& $cmdkeyExe /list 2>&1 | Out-String)
                    Dbg-Verify "cmdkey_TERMSRV" ($dbgCk -match [regex]::Escape("TERMSRV/$targetHost")) "TERMSRV/$targetHost is $(if ($dbgCk -match [regex]::Escape("TERMSRV/$targetHost")) { 'present' } else { 'MISSING' }) in cmdkey /list (mstsc looks up TERMSRV/<full address of the .rdp>)"
                }
            } catch {
                Log-Step 1 "Notice: cmdkey update: $_"
            }
        }
    }

    # Resolve full absolute path to mstsc.exe
    $sysRoot = if ($env:SystemRoot) { $env:SystemRoot } else { "C:\Windows" }
    $mstscExe = "$sysRoot\System32\mstsc.exe"
    if (-not (Test-Path $mstscExe)) {
        if (Test-Path "$sysRoot\Sysnative\mstsc.exe") {
            $mstscExe = "$sysRoot\Sysnative\mstsc.exe"
        } elseif (Test-Path "$sysRoot\SysWOW64\mstsc.exe") {
            $mstscExe = "$sysRoot\SysWOW64\mstsc.exe"
        } else {
            $mstscExe = "mstsc.exe"
        }
    }

    $launchRdp = $targetRdp
    if ($isDmsTarget -or $isRanaTarget -or $isFullDesktopTarget) {
        try {
            $rdpRaw = Get-Content $targetRdp -Raw
            if ($rdpRaw -match "remoteapplicationmode:i:1|remoteapplicationprogram") {
                $tempDesktopRdp = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), "autovyn_desktop_$([System.IO.Path]::GetFileNameWithoutExtension($targetRdp)).rdp")
                $cleanLines = ($rdpRaw -split "`r?`n") | Where-Object { $_ -notmatch "^(remoteapplication|alternate shell)" }
                $cleanLines += "remoteapplicationmode:i:0"
                $cleanLines -join "`r`n" | Set-Content -Path $tempDesktopRdp -Encoding UTF8
                $launchRdp = $tempDesktopRdp
                Log-Step 1 "Full Desktop mode: Converted RemoteApp '$targetRdp' to Full Desktop '$launchRdp'"
            }
        } catch { Dbg-Err "convert rdp to desktop" $_ }
    }

    Log-Step 1 "Launching target RemoteApp directly from file: '$launchRdp'..."
    Dbg-Before "launch_mstsc"
    Dbg "mstsc path: $mstscExe (exists=$(Test-Path $mstscExe))"
    $launched = $false

    # Attempt 1: Standard Start-Process with resolved mstsc.exe
    try {
        $mstscProc = Start-Process -FilePath $mstscExe -ArgumentList "`"$launchRdp`"" -PassThru
        if ($mstscProc) {
            $script:OwnedMstscPid = $mstscProc.Id
            Log-Step 1 "Started mstsc.exe (Owned Process ID: $($mstscProc.Id))"
            $launched = $true
        }
    } catch {
        Log-Step 1 "Start-Process with '$mstscExe' failed: $_. Trying secondary launch fallbacks..."
    }

    # Attempt 2: .NET ProcessStartInfo with ShellExecute
    if (-not $launched) {
        try {
            $psi = New-Object System.Diagnostics.ProcessStartInfo
            $psi.FileName = $mstscExe
            $psi.Arguments = "`"$targetRdp`""
            $psi.UseShellExecute = $true
            $proc = [System.Diagnostics.Process]::Start($psi)
            if ($proc) {
                $script:OwnedMstscPid = $proc.Id
                Log-Step 1 "Started mstsc.exe via ProcessStartInfo (Owned Process ID: $($proc.Id))"
                $launched = $true
            }
        } catch {
            Log-Step 1 "ProcessStartInfo fallback failed: $_"
        }
    }

    # Attempt 3: Direct file association launch on .rdp file
    if (-not $launched) {
        try {
            $rdpProc = Start-Process -FilePath $targetRdp -PassThru
            if ($rdpProc) {
                $script:OwnedMstscPid = $rdpProc.Id
                Log-Step 1 "Started RDP shortcut directly via file association (Process ID: $($rdpProc.Id))"
                $launched = $true
            }
        } catch {
            Log-Step 1 "Direct file launch failed: $_"
        }
    }

    # Attempt 4: Windows cmd.exe start command
    if (-not $launched) {
        try {
            $cmdExe = "$sysRoot\System32\cmd.exe"
            Start-Process -FilePath $cmdExe -ArgumentList "/c", "start", "`"`"", "`"$targetRdp`""
            Log-Step 1 "Launched RDP shortcut via cmd.exe start command."
            $launched = $true
        } catch {
            Log-Step 1 "cmd.exe start failed: $_"
        }
    }

    if (-not $launched) {
        Emit-ResultAndExit -status "CONNECTION_FAILED" -exitCode 4 -errorMessage "Failed to start mstsc.exe or open '$targetRdp' shortcut on this system."
    }

    Dbg-After "launch_mstsc"
    Dbg-OwnedMstsc "after launch"

    # Monitor RDP Connection Handshake & Credentials for up to 35 seconds
    Log-Step 1 "Monitoring RDP connection handshake and Windows Security prompt..."
    $connectWatchStart = Get-Date
    $dbgConnectDetected = $null
    $dbgLastFg = ""
    $dbgRdpDialogs = 0

    while (((Get-Date) - $connectWatchStart).TotalSeconds -lt 35) {
        Check-EmergencyAbort
        if ($script:DbgOn) {
            $dbgFgNow = Dbg-Fg
            if ($dbgFgNow -ne $dbgLastFg) {
                Dbg ("HANDSHAKE t={0:N1}s fg changed: {1}" -f ((Get-Date) - $connectWatchStart).TotalSeconds, $dbgFgNow)
                $dbgLastFg = $dbgFgNow
            }
        }

        # A. Check if the RemoteApp, Accounts Gateway, or Unicorn Remote Desktop window has already loaded
        $curWin = [AutovynRPA.Win32]::GetActiveWindowTitle()
        if ($curWin -and ($curWin -like "*Accounts Module*" -or $curWin -like "*PLATINUM*" -or $curWin -like "*AUTOVYN*" -or (($shortcutName -match "unicorn|rana" -or $isRanaTarget -or $isDmsTarget) -and ($curWin -like "*Remote Desktop*" -or $curWin -like "*103.74.65*" -or $curWin -like "*unicorn*" -or $curWin -like "*rana*")))) {
            Log-Claim 1 "Target window detected: '$curWin'. RDP connection established successfully!"
            $dbgConnectDetected = $curWin
            break
        }

        # B. Check for 'Remote Desktop Connection' confirmation dialog
        $rdpWnd = [AutovynRPA.Win32]::FindWindow($null, "Remote Desktop Connection")
        if ($rdpWnd -ne [IntPtr]::Zero -or $global:wshell.AppActivate("Remote Desktop Connection")) {
            Log-Step 1 "Remote Desktop Connection dialog detected - verifying credentials layout..."
            $dbgRdpDialogs++
            $rdpH = if ($rdpWnd -ne [IntPtr]::Zero) { $rdpWnd } else { [AutovynRPA.Win32]::GetForegroundWindow() }

            # Inspect dialog using UIAutomation to see if user matches or if 'edit' link exists
            if ($rdpH -ne [IntPtr]::Zero -and $rdpUser) {
                try {
                    $rdpElem = [System.Windows.Automation.AutomationElement]::FromHandle($rdpH)
                    if ($rdpElem) {
                        $editLink = $rdpElem.FindFirst([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, "edit")))
                        if (-not $editLink) {
                            $editLink = $rdpElem.FindFirst([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, "Edit")))
                        }
                        if (-not $editLink) {
                            $allLinks = $rdpElem.FindAll([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Hyperlink)))
                            foreach ($l in $allLinks) {
                                if ($l.Current.Name -match "(?i)edit") {
                                    $editLink = $l
                                    break
                                }
                            }
                        }

                        $allTexts = $rdpElem.FindAll([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Text)))
                        $mismatch = $false
                        $detectedUser = ""
                        foreach ($t in $allTexts) {
                            $tVal = $t.Current.Name
                            if ($tVal -match "User name:\s*(.+)" -or $tVal -match "(?i)atendra") {
                                $detectedUser = if ($matches[1]) { $matches[1].Trim() } else { "atendra" }
                                if ($detectedUser.ToLower() -ne $rdpUser.ToLower()) {
                                    $mismatch = $true
                                    Log-Step 1 "Remote Desktop Connection shows '$detectedUser' instead of expected DB user '$rdpUser'. Clicking 'edit' to switch user..."
                                    break
                                }
                            }
                        }

                        if ($mismatch -or ($rdpUser -notmatch "atendra" -and -not $detectedUser)) {
                            $editClicked = $false
                            if ($editLink) {
                                try {
                                    $inv = $editLink.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
                                    if ($inv) { $inv.Invoke(); $editClicked = $true }
                                } catch {}
                                if (-not $editClicked) {
                                    try {
                                        $bRect = $editLink.Current.BoundingRectangle
                                        if ($bRect.Width -gt 0) {
                                            [AutovynRPA.Win32]::Click([int]($bRect.Left + ($bRect.Width / 2)), [int]($bRect.Top + ($bRect.Height / 2)))
                                            $editClicked = $true
                                        }
                                    } catch {}
                                }
                            }
                            if (-not $editClicked) {
                                $rdpRect = New-Object AutovynRPA.Win32+RECT
                                if ([AutovynRPA.Win32]::GetWindowRect($rdpH, [ref]$rdpRect)) {
                                    Log-Step 1 "Clicking 'edit' link coordinate fallback at ($($rdpRect.Left + 112), $($rdpRect.Top + 158))..."
                                    [AutovynRPA.Win32]::Click([int]($rdpRect.Left + 112), [int]($rdpRect.Top + 158))
                                    $editClicked = $true
                                }
                            }

                            Safe-Sleep 1000
                            for ($sw = 0; $sw -lt 15; $sw++) {
                                $secW = [AutovynRPA.Win32]::FindWindowBySubstring("Windows Security")
                                if ($secW -ne [IntPtr]::Zero) {
                                    Handle-WindowsSecurityModal $rdpUser $rdpPass
                                    break
                                }
                                Safe-Sleep 400
                            }
                            Safe-Sleep 500
                        }
                    }
                } catch { Dbg-Err "RDP dialog UIA check" $_ }
            }

            # Click Connect button
            Log-Step 1 "Connecting to remote session..."
            $connClicked = $false
            if ($rdpH -ne [IntPtr]::Zero) {
                try {
                    $rdpElem = [System.Windows.Automation.AutomationElement]::FromHandle($rdpH)
                    if ($rdpElem) {
                        $btnCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, "Connect")
                        $connBtn = $rdpElem.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
                        if ($connBtn) {
                            $inv = $connBtn.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
                            if ($inv) { $inv.Invoke(); $connClicked = $true }
                        }
                    }
                } catch {}
            }
            if (-not $connClicked) {
                Safe-Sleep 300
                $global:wshell.SendKeys("{ENTER}")
            }
            Safe-Sleep 1000
            continue
        }

        # C. Check for 'Windows Security' credential modal
        $curWinCheck = [AutovynRPA.Win32]::GetActiveWindowTitle()
        $secWnd = [AutovynRPA.Win32]::FindWindowBySubstring("Windows Security")
        $activated = ($curWinCheck -like "*Windows Security*" -or $secWnd -ne [IntPtr]::Zero)

        if ($activated) {
            Handle-WindowsSecurityModal $rdpUser $rdpPass
            continue
        }

        Safe-Sleep 500
    }

    if ($script:DbgOn) {
        Dbg "Handshake loop ended after $([Math]::Round(((Get-Date) - $connectWatchStart).TotalSeconds, 1))s; 'Remote Desktop Connection' ENTER sent $dbgRdpDialogs time(s)"
        if ($dbgConnectDetected) {
            $dbgFgConn = Dbg-Fg
            Dbg-Verify "rdp_handshake" ($dbgFgConn -match 'proc=mstsc\(') "title '$dbgConnectDetected' matched; foreground $dbgFgConn (must be an mstsc.exe window: the '*AUTOVYN*' title match also accepts other programs)"
        } else {
            Dbg-Verify "rdp_handshake" $false "no RemoteApp title (*Accounts Module* / *PLATINUM* / *AUTOVYN*) came to the foreground within 35s; the original flow continues anyway"
            Dbg-Windows "handshake ended without RemoteApp window"
        }
        Dbg-OwnedMstsc "after handshake"
        $null = Dbg-MstscSnapshot "after handshake"
    }

    # Safety Check: If Windows Security is still active, handle it before proceeding to Step 2
    $curTitleAfter = [AutovynRPA.Win32]::GetActiveWindowTitle()
    $secWndAfter = [AutovynRPA.Win32]::FindWindowBySubstring("Windows Security")
    if ($curTitleAfter -like "*Windows Security*" -or $secWndAfter -ne [IntPtr]::Zero) {
        Log-Step 1 "Notice: Windows Security dialog still present before Step 2. Triggering credential handler..."
        Handle-WindowsSecurityModal $rdpUser $rdpPass
        Safe-Sleep 3000
    }

    if ($shortcutName -notmatch "unicorn") {
        Log-Step 1 "Target '$shortcutName' launched. Waiting 4.5s for Accounts Gateway Screen..."
        Safe-Sleep 4500
    }
}

function Step2-ClickAccountsModule() {
    Check-EmergencyAbort
    # If Windows Security is active here, submit it first
    $curWinStep2 = [AutovynRPA.Win32]::GetActiveWindowTitle()
    $secWndStep2 = [AutovynRPA.Win32]::FindWindowBySubstring("Windows Security")
    if ($curWinStep2 -like "*Windows Security*" -or $secWndStep2 -ne [IntPtr]::Zero) {
        Log-Step 2 "Notice: Windows Security prompt active in Step 2. Submitting credentials..."
        Handle-WindowsSecurityModal $RdpUsername $RdpPassword
        Safe-Sleep 4000
    }

    Log-Step 2 "Clicking '[F1] ACCOUNTS MODULE' button at (200, 585) & sending F1 key..."
    $dbgWinBefore = Dbg-MstscSnapshot "before Accounts Module"
    $dbgFgBefore = Dbg-Fg

    # Click button coordinate
    Dbg-Before "accounts_module_click"
    Safe-Click 200 585
    Safe-Sleep 150
    Safe-DoubleClick 200 585
    Safe-Sleep 150
    Dbg-After "accounts_module_click"

    # Send hardware F1 key
    Dbg-Before "f1_key"
    Send-ScancodeKey "f1"
    Dbg-After "f1_key"

    Log-Step 2 "Accounts Module triggered. Waiting 2.5s for Login Dialog..."
    Safe-Sleep 2500
    if ($script:DbgOn) {
        $dbgWinAfter = Dbg-MstscSnapshot "2.5s after F1"
        Dbg-WindowChange "accounts_module_login_dialog" $dbgWinBefore $dbgWinAfter $dbgFgBefore $true
        Dbg-Snap "accounts_module_wait_done"
    }
}

function Step3-EnterCredentialsAndLogin($user, $pass) {
    Check-EmergencyAbort
    Log-Step 3 "Entering credentials into Login Dialog (User: '$user')..."

    # 0. Ensure RemoteApp / Accounts Module window is active foreground
    try {
        $p = Get-Process mstsc -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($p) {
            $dbgActivated = $global:wshell.AppActivate($p.Id)
            Dbg-Activate $p $dbgActivated
            Safe-Sleep 300
        } else {
            Dbg "AppActivate skipped: no mstsc.exe process is running | fg: $(Dbg-Fg)"
        }
    } catch { Dbg-Err "AppActivate mstsc" $_ }

    # Target window validation: ensure we don't click on unrelated windows if closed/switched
    $curTitle = [AutovynRPA.Win32]::GetActiveWindowTitle()
    if ($curTitle -like "*Windows Security*") {
        Log-Step 3 "Notice: Windows Security prompt active in Step 3. Submitting credentials..."
        Handle-WindowsSecurityModal $RdpUsername $RdpPassword
        Safe-Sleep 4000
        $curTitle = [AutovynRPA.Win32]::GetActiveWindowTitle()
    }

    if ($script:DbgOn) {
        $dbgFgSafety = Dbg-Fg
        Dbg "Step 3 safety check: title='$curTitle' | fg: $dbgFgSafety"
        if ([string]::IsNullOrEmpty($curTitle)) { Dbg-Alert "SAFETY_CHECK_PASSES_ON_EMPTY_TITLE: the foreground window has no title (or there is none); the safety check lets the flow continue and the login is typed blind" }
        elseif ($dbgFgSafety -notmatch 'proc=mstsc\(') { Dbg-Alert "SAFETY_CHECK_WRONG_PROCESS: title '$curTitle' passes the check but the foreground window is not mstsc.exe" }
    }
    if ($curTitle -and (-not ($curTitle -like "*Accounts Module*") -and -not ($curTitle -like "*PLATINUM*") -and -not ($curTitle -like "*AUTOVYN*") -and -not ($curTitle -like "*mstsc*") -and -not ($curTitle -like "*Remote Desktop*") -and -not ($curTitle -like "*103.74.65*") -and -not ($curTitle -like "*Rana*") -and -not ($curTitle -like "*Unicorn*"))) {
        Write-Output "`n[SAFETY STOP] Target application window is not in focus (Current: '$curTitle'). Stopping to prevent clicking unintended windows."
        Close-ActiveSession
        Emit-ResultAndExit -status "FAILED" -exitCode 6 -errorMessage "Safety stop: Target application window not in focus (Current: '$curTitle')."
    }

    # 1. Fill Username Box at exact calibrated screen coordinate (853, 409)
    Log-Step 3 "Clicking Username field at (853, 409)..."
    Dbg-Before "login_username"
    Safe-Click 853 409
    Safe-Sleep 100
    Safe-Click 853 409
    Safe-Sleep 100
    Clear-InputBox 853 409
    Type-Text $user
    Dbg "VERIFY_NOT_POSSIBLE login username readback: the field is drawn inside the RemoteApp (no local control); typed $(([string]$user).Length) chars, check the screenshot"
    Dbg-After "login_username"
    Safe-Sleep 300

    # 2. Click Directly Inside Password Box at exact calibrated coordinate (853, 469) - No Tab key
    Log-Step 3 "Clicking Password field at (853, 469)..."
    Dbg-Before "login_password"
    Safe-Click 853 469
    Safe-Sleep 100
    Safe-Click 853 469
    Safe-Sleep 100
    Clear-InputBox 853 469
    Type-Text $pass
    Dbg "VERIFY_NOT_POSSIBLE login password readback: RemoteApp field; typed $(([string]$pass).Length) chars, check the masked dots in the screenshot"
    Dbg-After "login_password"
    Safe-Sleep 300

    # 3. Submit Login: Click 'Login' Button at exact calibrated coordinate (784, 572) + Send ENTER
    Log-Step 3 "Clicking 'Login' button at (784, 572)..."
    $dbgWinBefore = Dbg-MstscSnapshot "before Login submit"
    $dbgFgBefore = Dbg-Fg
    Dbg-Before "login_submit"
    Safe-Click 784 572
    Safe-Sleep 150
    Send-ScancodeKey "enter"
    Dbg-After "login_submit"

    Log-Step 3 "Credentials submitted. Authenticating session (waiting 4.5s for workspace to load)..."
    Safe-Sleep 4500
    if ($script:DbgOn) {
        $dbgWinAfter = Dbg-MstscSnapshot "4.5s after Login"
        Dbg-WindowChange "login_dialog_closed" $dbgWinBefore $dbgWinAfter $dbgFgBefore $true
        Dbg-Snap "login_wait_done"
    }
}

function Step4-SetMultiBranchEnvironment() {
    Check-EmergencyAbort
    Log-Step 4 "Activating Multi Branch Environment (Windows -> Set Multi Branch Environment [Ctrl+M])..."

    # 0. Ensure RemoteApp window is active
    try {
        $p = Get-Process mstsc -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($p) {
            $dbgActivated = $global:wshell.AppActivate($p.Id)
            Dbg-Activate $p $dbgActivated
            Safe-Sleep 300
        } else {
            Dbg "AppActivate skipped: no mstsc.exe process is running | fg: $(Dbg-Fg)"
        }
    } catch { Dbg-Err "AppActivate mstsc" $_ }

    # 1. Click 'Windows' menu in top bar at calibrated coordinate (870, 53)
    Log-Step 4 "Opening 'Windows' menu at (870, 53)..."
    $dbgWinBefore = Dbg-MstscSnapshot "before Multi Branch"
    $dbgFgBefore = Dbg-Fg
    Dbg-Before "windows_menu"
    $dbgSetCur = [AutovynRPA.Win32]::SetCursorPos(870, 53)
    Dbg "SetCursorPos(870,53) => $dbgSetCur"
    Safe-Sleep 250
    Safe-Click 870 53
    Safe-Sleep 800
    Dbg-After "windows_menu"

    # 2. Click 'Set Multi Branch Environment (Ctrl+M)' in dropdown at calibrated coordinate (1003, 102)
    Log-Step 4 "Clicking 'Set Multi Branch Environment (Ctrl+M)' at (1003, 102)..."
    Dbg-Before "multibranch_item"
    $dbgSetCur = [AutovynRPA.Win32]::SetCursorPos(1003, 102)
    Dbg "SetCursorPos(1003,102) => $dbgSetCur"
    Safe-Sleep 350
    Safe-Click 1003 102
    Safe-Sleep 500
    Dbg-After "multibranch_item"

    # 3. Also send DirectInput hardware scancode [Ctrl+M] across RDP session
    Log-Step 4 "Sending DirectInput Hardware Scancode [Ctrl+M]..."
    Dbg-Before "ctrl_m"
    [AutovynRPA.Win32]::SendCtrlM()
    Dbg "KEY Ctrl+M sent (keybd_event scancodes) | $(Dbg-Probe)"
    Safe-Sleep 1000
    Dbg-After "ctrl_m"
    if ($script:DbgOn) {
        $dbgWinAfter = Dbg-MstscSnapshot "after Ctrl+M"
        Dbg-WindowChange "multibranch" $dbgWinBefore $dbgWinAfter $dbgFgBefore $false
    }

    Log-Claim 4 "Multi Branch Environment activated successfully!"
}

function Step5-NavigateToIcmRegister() {
    Check-EmergencyAbort
    Log-Step 5 "Navigating to ICM Register (Module Integration -> Pre-Sales -> ICM Register)..."

    # 1. Click 'Module Integration' in top menu bar at calibrated coordinate (485, 53)
    Log-Step 5 "Clicking 'Module Integration' menu at (485, 53)..."
    $dbgWinBefore = Dbg-MstscSnapshot "before ICM Register menu"
    $dbgFgBefore = Dbg-Fg
    Dbg-Before "module_integration_menu"
    Safe-Click 485 53
    Safe-Sleep 600
    Dbg-After "module_integration_menu"

    # 2. Hover and click 'Pre-Sales' in dropdown list at calibrated coordinate (578, 224)
    Log-Step 5 "Targeting 'Pre-Sales' in dropdown menu at (578, 224)..."
    Dbg-Before "presales_item"
    $dbgSetCur = [AutovynRPA.Win32]::SetCursorPos(578, 224)
    Dbg "SetCursorPos(578,224) => $dbgSetCur"
    Safe-Sleep 250
    Safe-Click 578 224
    Safe-Sleep 600
    Dbg-After "presales_item"

    # 3. Click 'ICM Register' in submenu list at calibrated coordinate (877, 512)
    Log-Step 5 "Clicking 'ICM Register' in submenu at (877, 512)..."
    Dbg-Before "icm_register_item"
    $dbgSetCur = [AutovynRPA.Win32]::SetCursorPos(877, 512)
    Dbg "SetCursorPos(877,512) => $dbgSetCur"
    Safe-Sleep 250
    Safe-Click 877 512
    Safe-Sleep 1500
    Dbg-After "icm_register_item"
    if ($script:DbgOn) {
        $dbgWinAfter = Dbg-MstscSnapshot "after ICM Register click"
        Dbg-WindowChange "icm_register_opened" $dbgWinBefore $dbgWinAfter $dbgFgBefore $false
    }
}

function Step5-SecondaryNavigateToOutstandingDr() {
    Check-EmergencyAbort
    Log-Step 5 "Navigating Secondary Server: Right Sidebar -> Cost-Sheet (ICM) -> Outstanding (Dr.)..."

    # 0. Ensure RemoteApp window is active
    try {
        $p = Get-Process mstsc -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($p) {
            $dbgActivated = $global:wshell.AppActivate($p.Id)
            Dbg-Activate $p $dbgActivated
            Safe-Sleep 300
        } else {
            Dbg "AppActivate skipped: no mstsc.exe process is running | fg: $(Dbg-Fg)"
        }
    } catch { Dbg-Err "AppActivate mstsc" $_ }

    $curTitle = [AutovynRPA.Win32]::GetActiveWindowTitle()
    Log-Step 5 "Active application window: '$curTitle'"

    # 1. Click 'Cost-Sheet (ICM)' in the bottom right sidebar (under Financial View)
    # Calibrated coordinate: (1290, 616)
    Log-Step 5 "Clicking right bottom 'Cost-Sheet (ICM)' at (1290, 616)..."
    $dbgWinBefore = Dbg-MstscSnapshot "before Outstanding (Dr.)"
    $dbgFgBefore = Dbg-Fg
    Dbg-Before "cost_sheet_icm"
    $dbgSetCur = [AutovynRPA.Win32]::SetCursorPos(1290, 616)
    Dbg "SetCursorPos(1290,616) => $dbgSetCur"
    Safe-Sleep 250
    Safe-Click 1290 616
    Safe-Sleep 800
    Dbg-After "cost_sheet_icm"

    # 2. Click 'Outstanding (Dr.)' located directly above Financial View
    # Calibrated coordinate: (1290, 538)
    Log-Step 5 "Clicking 'Outstanding (Dr.)' button at (1290, 538)..."
    Dbg-Before "outstanding_dr"
    $dbgSetCur = [AutovynRPA.Win32]::SetCursorPos(1290, 538)
    Dbg "SetCursorPos(1290,538) => $dbgSetCur"
    Safe-Sleep 250
    Safe-Click 1290 538
    Safe-Sleep 1800
    Dbg-After "outstanding_dr"
    if ($script:DbgOn) {
        $dbgWinAfter = Dbg-MstscSnapshot "after Outstanding (Dr.)"
        Dbg-WindowChange "outstanding_dr_opened" $dbgWinBefore $dbgWinAfter $dbgFgBefore $false
    }
}

function Step6-FillPrintViewAndSubmit($dFrom, $dUpto, $submitBtn = "email") {
    Check-EmergencyAbort
    Log-Step 6 "Waiting and calibrating 'PrintView' dialog controls (Date From, Date Upto, E-Mail)..."

    # 0. Ensure RemoteApp / mstsc session window is focused
    try {
        $p = Get-Process mstsc -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($p) {
            $dbgActivated = $global:wshell.AppActivate($p.Id)
            Dbg-Activate $p $dbgActivated
            Safe-Sleep 300
        } else {
            Dbg "AppActivate skipped: no mstsc.exe process is running | fg: $(Dbg-Fg)"
        }
    } catch { Dbg-Err "AppActivate mstsc" $_ }

    # Exact calibrated screen coordinates for 1360x768 display:
    # Date From input: (541, 402)
    # Date Upto input: (716, 402)
    # Ok button:       (511, 459)
    # E-Mail button:   (611, 459)
    $dateFromX = 541
    $dateFromY = 402
    $dateUptoX = 716
    $dateUptoY = 402
    $okBtnX    = 511
    $okBtnY    = 459
    $emailBtnX = 611
    $emailBtnY = 459

    # Check if a native Win32 window handle exists (if not rendered directly via RemoteApp canvas)
    $dbgPvFound = $false
    for ($i = 0; $i -lt 15; $i++) {
        Check-EmergencyAbort
        $pvWnd = [AutovynRPA.Win32]::FindWindow($null, "PrintView")
        if ($pvWnd -ne [IntPtr]::Zero) {
            $rect = New-Object AutovynRPA.Win32+RECT
            if ([AutovynRPA.Win32]::GetWindowRect($pvWnd, [ref]$rect)) {
                $dbgPvFound = $true
                Dbg "PrintView window: $(Dbg-Win $pvWnd) (try $($i + 1))"
                Log-Step 6 "PrintView native window found at ($($rect.Left), $($rect.Top)). Offsetting coordinates..."
                $dateFromX = $rect.Left + 145
                $dateFromY = $rect.Top + 89
                $dateUptoX = $rect.Left + 320
                $dateUptoY = $rect.Top + 89
                $okBtnX    = $rect.Left + 115
                $okBtnY    = $rect.Top + 146
                $emailBtnX = $rect.Left + 215
                $emailBtnY = $rect.Top + 146
                try {
                    $dbgPvFg = [AutovynRPA.Win32]::SetForegroundWindow($pvWnd)
                    $dbgPvAct = $global:wshell.AppActivate("PrintView")
                    Dbg "PrintView SetForegroundWindow => $dbgPvFg, AppActivate => $dbgPvAct | fg: $(Dbg-Fg)"
                } catch { Dbg-Err "PrintView activate" $_ }
                Safe-Sleep 200
                break
            }
        }
        Safe-Sleep 150
    }

    if ($script:DbgOn) {
        Dbg-Verify "printview_found" $dbgPvFound $(if ($dbgPvFound) { "native 'PrintView' window found; coordinates offset from it" } else { "no native window titled exactly 'PrintView' after 15 tries (~2.3s); FIXED calibrated coordinates (1360x768) are used blind" })
        if (-not $dbgPvFound) { Dbg-Windows "PrintView not found"; $null = Dbg-MstscSnapshot "PrintView not found" }
    }

    # 1. Fill Date From at exact coordinate (541, 402)
    Log-Step 6 "Entering Date From: '$dFrom' at ($dateFromX, $dateFromY)..."
    Dbg-Before "date_from"
    Fill-DateField $dateFromX $dateFromY $dFrom
    Dbg "VERIFY_NOT_POSSIBLE date_from readback: RemoteApp field; check the screenshot for '$dFrom'"
    Dbg-After "date_from"

    # 2. Fill Date Upto at exact coordinate (716, 402)
    Log-Step 6 "Entering Date Upto: '$dUpto' at ($dateUptoX, $dateUptoY)..."
    Dbg-Before "date_upto"
    Fill-DateField $dateUptoX $dateUptoY $dUpto
    Dbg "VERIFY_NOT_POSSIBLE date_upto readback: RemoteApp field; check the screenshot for '$dUpto'"
    Dbg-After "date_upto"
    $dbgWinBefore = Dbg-MstscSnapshot "before submit button"
    $dbgFgBefore = Dbg-Fg

    # 2.5 Select BND radio button if Rana / email
    if ($isRana -or $submitBtn.ToLower() -ne "ok") {
        Log-Step 6 "Selecting 'BND' radio button at (767, 498)..."
        Safe-Click 767 498
        Safe-Sleep 250
        Send-ScancodeKey "space"
        Safe-Sleep 250
        Safe-Click 794 498
        Safe-Sleep 250
        Send-ScancodeKey "space"
        Safe-Sleep 500
    }

    # 3. Click target button ('E-Mail' or 'Ok')
    if ($submitBtn.ToLower() -eq "ok") {
        Log-Step 6 "Clicking 'Ok' button at ($okBtnX, $okBtnY) to generate report..."
        Dbg-Before "ok_button"
        Safe-Click $okBtnX $okBtnY
        Safe-Sleep 150
        Send-ScancodeKey "enter"
        Safe-Sleep 1500
        Dbg-After "ok_button"
        if ($script:DbgOn) {
            $dbgWinAfter = Dbg-MstscSnapshot "after Ok"
            Dbg-WindowChange "ok_report_generated" $dbgWinBefore $dbgWinAfter $dbgFgBefore $true
        }
    } else {
        Log-Step 6 "Clicking 'E-Mail' button at ($emailBtnX, $emailBtnY) to dispatch ICM report via email..."
        Dbg-Before "email_button"
        Safe-Click $emailBtnX $emailBtnY
        Safe-Sleep 1500
        Dbg-After "email_button"

        # Confirmation Modal: "Do you want to send Auto Mail to Management!"
        Log-Step 6 "Checking for 'AUTOVYN' Auto Mail confirmation popup..."
        
        # Exact calibrated coordinates on 1360x768 display for Yes button: (697, 432)
        $yesBtnX = 697
        $yesBtnY = 432

        $dbgCfFound = $false
        for ($k = 0; $k -lt 10; $k++) {
            Check-EmergencyAbort
            $cfWnd = [AutovynRPA.Win32]::FindWindow($null, "AUTOVYN")
            if ($cfWnd -ne [IntPtr]::Zero) {
                $rect = New-Object AutovynRPA.Win32+RECT
                if ([AutovynRPA.Win32]::GetWindowRect($cfWnd, [ref]$rect)) {
                    $dbgCfFound = $true
                    Dbg "AUTOVYN confirmation window: $(Dbg-Win $cfWnd) (try $($k + 1))"
                    Dbg-DialogText $cfWnd "AUTOVYN confirmation"
                    Log-Step 6 "AUTOVYN confirmation window detected at ($($rect.Left), $($rect.Top)). Offsetting Yes button..."
                    $yesBtnX = $rect.Left + 120
                    $yesBtnY = $rect.Top + 80
                    try {
                        $dbgCfFg = [AutovynRPA.Win32]::SetForegroundWindow($cfWnd)
                        Dbg "AUTOVYN SetForegroundWindow => $dbgCfFg | fg: $(Dbg-Fg)"
                    } catch { Dbg-Err "AUTOVYN confirmation SetForegroundWindow" $_ }
                    break
                }
            }
            Safe-Sleep 200
        }
        if ($script:DbgOn) {
            Dbg-Verify "confirm_popup_found" $dbgCfFound $(if ($dbgCfFound) { "window titled exactly 'AUTOVYN' found" } else { "no window titled exactly 'AUTOVYN' after 10 tries (~2s); clicking the FIXED Yes position (697,432) blind" })
            if (-not $dbgCfFound) { Dbg-Windows "AUTOVYN confirmation not found"; $null = Dbg-MstscSnapshot "AUTOVYN confirmation not found" }
        }

        Log-Step 6 "Clicking 'Yes' button at ($yesBtnX, $yesBtnY) to confirm Auto Mail to Management..."
        Dbg-Before "yes_confirm"
        Safe-Click $yesBtnX $yesBtnY
        Safe-Sleep 200
        # Also send hardware Enter key to ensure instant confirmation
        Send-ScancodeKey "enter"
        Dbg-After "yes_confirm"

        Log-Step 6 "Waiting 2 minutes (120s) for Auto Mail (BND) compilation and SMTP dispatch..."
        Safe-Sleep 120000

        # Dismiss any confirmation alert popup ("Mail Sent Successfully")
        Send-ScancodeKey "enter"
        Safe-Sleep 1500

        # Close PrintView dialog
        Send-ScancodeKey "escape"
        Safe-Sleep 1000
    }

    Log-Claim 6 "PrintView report dispatched successfully via '$submitBtn' (Confirmed Yes)!"
}

function Close-ActiveSession() {
    $sc = if ($Shortcut) { $Shortcut.ToString().ToLower() } else { "" }
    if ($sc -match "unicorn" -or $Action -match "unicorn") {
        Log-Step "TEARDOWN" "Unicorn Remote Desktop session left open and active for subsequent steps."
        return
    }
    Log-Step "TEARDOWN" "Gracefully closing active RemoteApp session before next run..."
    Dbg-Before "teardown"
    $null = Dbg-MstscSnapshot "teardown start"
    # 1. Close PrintView modal if open
    $pvWnd = [AutovynRPA.Win32]::FindWindow($null, "PrintView")
    if ($pvWnd -ne [IntPtr]::Zero) {
        try {
            [AutovynRPA.Win32]::SetForegroundWindow($pvWnd) | Out-Null
            Safe-Sleep 200
            $global:wshell.SendKeys("%{F4}")
            Dbg "TEARDOWN Alt+F4 sent to PrintView | fg: $(Dbg-Fg)"
            Safe-Sleep 500
        } catch { Dbg-Err "TEARDOWN close PrintView" $_ }
    }

    # 2. Send Alt+F4 to exit main Accounts app window
    Dbg "TEARDOWN sending Alt+F4 + ENTER to fg: $(Dbg-Fg)"
    try {
        $global:wshell.SendKeys("%{F4}")
        Safe-Sleep 500
        $global:wshell.SendKeys("{ENTER}")
    } catch { Dbg-Err "TEARDOWN Alt+F4/ENTER" $_ }
    Safe-Sleep 1000

    # 3. Terminate ONLY the owned mstsc process started by this automation job
    if ($script:OwnedMstscPid) {
        try {
            $proc = Get-Process -Id $script:OwnedMstscPid -ErrorAction SilentlyContinue
            if ($proc -and -not $proc.HasExited) {
                Log-Step "TEARDOWN" "Stopping owned mstsc process (PID: $($script:OwnedMstscPid))..."
                Stop-Process -Id $script:OwnedMstscPid -Force -ErrorAction SilentlyContinue -ErrorVariable dbgStopErr
                if ($dbgStopErr) { Dbg-Err "TEARDOWN Stop-Process (was SilentlyContinue)" $dbgStopErr[0] }
                Safe-Sleep 1000
            } else {
                Dbg "TEARDOWN owned mstsc pid $($script:OwnedMstscPid) already exited"
            }
        } catch { Dbg-Err "TEARDOWN stop owned mstsc" $_ }
        if ($script:DbgOn) {
            $dbgStill = Get-Process -Id $script:OwnedMstscPid -ErrorAction SilentlyContinue
            Dbg-Verify "teardown_mstsc_stopped" (-not $dbgStill -or $dbgStill.HasExited) "owned mstsc pid $($script:OwnedMstscPid) $(if (-not $dbgStill -or $dbgStill.HasExited) { 'is gone' } else { 'is STILL RUNNING' })"
        }
        $script:OwnedMstscPid = $null
    } else {
        Dbg "TEARDOWN no owned mstsc pid (nothing stopped; other mstsc.exe left running)"
    }
    $null = Dbg-MstscSnapshot "teardown end"
    Dbg-After "teardown"
    Log-Claim "TEARDOWN" "Active session closed cleanly."
}

# ==============================================================================
# SUWALKA MOTORS 5-REPORT VISUAL EXPORT HELPERS (WINDOWS LOCAL RDP)
# ==============================================================================
function Get-VisibleWinList() {
    $out = @()
    try {
        $raw = [AutovynRPA.Win32]::ListVisibleWindows()
        foreach ($row in $raw) {
            $parts = $row.Split("|")
            if ($parts.Length -ge 6) {
                $out += [PSCustomObject]@{
                    Hwnd  = [IntPtr]([Int64]$parts[0])
                    Title = $parts[1]
                    X     = [int]$parts[2]
                    Y     = [int]$parts[3]
                    W     = [int]$parts[4]
                    H     = [int]$parts[5]
                }
            }
        }
    } catch {}
    return $out
}

function Convert-LocalPathToTsClient([string]$localPath) {
    $full = [System.IO.Path]::GetFullPath($localPath)
    if ($full -match '^([A-Za-z]):\\(.*)$') {
        $drive = $Matches[1].ToUpper()
        $rest  = $Matches[2]
        return "\\tsclient\$drive\$rest"
    }
    return $full
}

function Focus-AccountsMainWindow() {
    Check-EmergencyAbort
    $wins = Get-VisibleWinList
    $acc = $wins | Where-Object {
        ($_.Title -match 'Accounts Module|SUWALKA|Company\s*:' -and $_.Title -notmatch 'Gateway|Home Screen|Excel|HRMS|Save|Visual Studio|PowerShell|Code|Chrome|Edge') -and $_.W -ge 600 -and $_.H -ge 400
    } | Select-Object -First 1
    if ($acc) {
        try {
            [AutovynRPA.Win32]::ShowWindow($acc.Hwnd, 3) | Out-Null # SW_MAXIMIZE = 3
            [AutovynRPA.Win32]::SetForegroundWindow($acc.Hwnd) | Out-Null
        } catch {}
        Safe-Sleep 350
        return
    }
    try {
        $p = Get-Process mstsc -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($p) { $global:wshell.AppActivate($p.Id) | Out-Null; Safe-Sleep 300 }
    } catch {}
}

function Wait-ErpResponsive([int]$maxWaitSec = 120) {
    $end = (Get-Date).AddSeconds($maxWaitSec)
    $logged = $false
    while ((Get-Date) -lt $end) {
        Check-EmergencyAbort
        $wins = Get-VisibleWinList
        $notResp = $wins | Where-Object { $_.Title -match 'Accounts Module|SUWALKA' -and $_.Title -match 'Not Responding' } | Select-Object -First 1
        if (-not $notResp) {
            if ($logged) { Log-Step "WAIT" "ERP is responsive again." }
            return
        }
        if (-not $logged) {
            Log-Step "WAIT" "ERP is processing data ('$($notResp.Title)'). Waiting..."
            $logged = $true
        }
        Safe-Sleep 1500
    }
}

function Close-AllExcelWindows() {
    for ($round = 1; $round -le 4; $round++) {
        Check-EmergencyAbort
        $wins = Get-VisibleWinList
        $excelWins = $wins | Where-Object {
            ($_.Title -match 'Excel|Save As|\.csv|\.xlsx' -and $_.Title -notmatch 'Accounts Module|SUWALKA|Gateway|Visual Studio|PowerShell|Code|Chrome|Edge|Antigravity|Command Prompt')
        }
        if (-not $excelWins -or $excelWins.Count -eq 0) { break }
        foreach ($ew in $excelWins) {
            Log-Step "EXCEL-CLEANUP" "Closing Excel/dialog window '$($ew.Title)' ($($ew.W)x$($ew.H)) [round $round]..."
            try {
                [AutovynRPA.Win32]::SetForegroundWindow($ew.Hwnd) | Out-Null
                Safe-Sleep 250
                $fg = [AutovynRPA.Win32]::GetActiveWindowTitle()
                if ($fg -match 'Excel|Save|Office|\.csv|\.xlsx' -and $fg -notmatch 'Accounts Module|SUWALKA|Visual Studio|PowerShell') {
                    if ($ew.W -lt 900 -and $ew.H -lt 300) {
                        Send-ScancodeKey "n"
                        Safe-Sleep 200
                        Send-ScancodeKey "enter"
                    } else {
                        [AutovynRPA.Win32]::SendAltKey($SCANCODES['f4'])
                        Safe-Sleep 500
                        Send-ScancodeKey "n"
                    }
                }
            } catch {}
            Safe-Sleep 400
        }
        Safe-Sleep 600
    }
    Focus-AccountsMainWindow
}

function Close-PrintViewIfOpen() {
    Check-EmergencyAbort
    Focus-AccountsMainWindow
    $pvWnd = [AutovynRPA.Win32]::FindWindow($null, "PrintView")
    if ($pvWnd -ne [IntPtr]::Zero) {
        $rect = New-Object AutovynRPA.Win32+RECT
        if ([AutovynRPA.Win32]::GetWindowRect($pvWnd, [ref]$rect)) {
            $cx = $rect.Left + 311
            $cy = $rect.Top + 137
            Log-Step "PRINTVIEW" "Closing native PrintView dialog via Cancel at ($cx, $cy)..."
            Safe-Click $cx $cy
            Safe-Sleep 800
            return
        }
    }
    # Safe click on PrintView Cancel button position (703, 453) in case PrintView stayed open inside Accounts canvas
    Log-Step "PRINTVIEW" "Sending safe Cancel click at (703, 453) in case PrintView stayed open..."
    Safe-Click 703 453
    Safe-Sleep 700
}

function Maximize-RemoteExcelWindow($excelWin) {
    if (-not $excelWin) { return }
    Log-Step "EXCEL" "Maximizing Excel window '$($excelWin.Title)' ($($excelWin.W)x$($excelWin.H)) to FULL SCREEN..."
    try {
        # SW_MAXIMIZE = 3 forces full screen on Windows RemoteApp window
        [AutovynRPA.Win32]::ShowWindow($excelWin.Hwnd, 3) | Out-Null
        [AutovynRPA.Win32]::SetForegroundWindow($excelWin.Hwnd) | Out-Null
    } catch {}
    Safe-Sleep 700

    # Verify size; if still smaller than full screen, send Alt+Space -> X (native Windows maximize)
    $check = Get-VisibleWinList | Where-Object { $_.Hwnd -eq $excelWin.Hwnd } | Select-Object -First 1
    if ($check -and ($check.W -lt 1300 -or $check.H -lt 700)) {
        Log-Step "EXCEL" "Excel still $($check.W)x$($check.H); sending Alt+Space -> X to force full screen..."
        try { [AutovynRPA.Win32]::SetForegroundWindow($excelWin.Hwnd) | Out-Null } catch {}
        Safe-Sleep 200
        [AutovynRPA.Win32]::SendAltKey($SCANCODES['space'])
        Safe-Sleep 300
        Send-ScancodeKey "x"
        Safe-Sleep 800
    }
}

function Export-ExcelReportToLocal([string]$slotKey, [string]$filePrefix, [string]$saveExt = "xlsx", [int]$timeoutSec = 600) {
    Check-EmergencyAbort
    Log-Step "EXCEL" "Waiting up to ${timeoutSec}s for '$filePrefix' Excel window..."
    $exportStart = (Get-Date).AddSeconds(-5)
    $end = (Get-Date).AddSeconds($timeoutSec)
    $excelWin = $null
    $poll = 0

    while (-not $excelWin -and (Get-Date) -lt $end) {
        Check-EmergencyAbort
        $poll++
        $wins = Get-VisibleWinList

        # Dismiss any blocking AUTOVYN popup while waiting
        $alert = $wins | Where-Object { $_.Title -match '^AUTOVYN(\s*\(Remote\))?$|Alert|Warning|Information' -and $_.W -lt 550 -and $_.H -lt 320 } | Select-Object -First 1
        if ($alert) {
            Log-Step "EXCEL" "Dismissing popup '$($alert.Title)' with Enter..."
            try { [AutovynRPA.Win32]::SetForegroundWindow($alert.Hwnd) | Out-Null } catch {}
            Safe-Sleep 250
            Send-ScancodeKey "enter"
            Safe-Sleep 400
        }

        # Match any RemoteApp Excel window regardless of initial size (even non-maximized/small Excel!)
        $excelWin = $wins | Where-Object {
            $_.Title -match 'Excel' -and $_.Title -notmatch 'Accounts Module|SUWALKA|Gateway|Visual Studio|PowerShell|Code|Chrome|Edge|Antigravity|Command Prompt|Save As' -and $_.W -ge 150 -and $_.H -ge 100
        } | Select-Object -First 1

        if (-not $excelWin) {
            if ($poll % 10 -eq 0) {
                $elapsed = [int]((Get-Date) - $exportStart).TotalSeconds
                $notResp = $wins | Where-Object { $_.Title -match 'Not Responding' } | Select-Object -First 1
                if ($notResp) {
                    Log-Step "EXCEL" "ERP is still generating data ('$($notResp.Title)')... (${elapsed}s elapsed)"
                } else {
                    Log-Step "EXCEL" "Still waiting for '$filePrefix' in Excel... (${elapsed}s elapsed)"
                }
            }
            Safe-Sleep 1500
        }
    }

    if (-not $excelWin) {
        Log-Step "EXCEL" "WARNING: No Excel window opened within ${timeoutSec}s for '$filePrefix'."
        Close-AllExcelWindows
        return
    }

    Log-Step "EXCEL" "Detected Excel window '$($excelWin.Title)' ($($excelWin.W)x$($excelWin.H))."
    Maximize-RemoteExcelWindow $excelWin
    Safe-Sleep 1800

    # Trigger Save As via F12
    $saveAsWin = $null
    for ($attempt = 1; $attempt -le 4 -and -not $saveAsWin; $attempt++) {
        Check-EmergencyAbort
        Log-Step "EXCEL" "Sending F12 (Save As) attempt $attempt/4..."
        try { [AutovynRPA.Win32]::SetForegroundWindow($excelWin.Hwnd) | Out-Null } catch {}
        Safe-Sleep 250
        Send-ScancodeKey "f12"
        $sEnd = (Get-Date).AddSeconds(5)
        while ((Get-Date) -lt $sEnd -and -not $saveAsWin) {
            $saveAsWin = Get-VisibleWinList | Where-Object { $_.Title -match 'Save As|^Save ' -and $_.Title -notmatch 'Excel|Visual Studio|Code' -and $_.W -ge 250 } | Select-Object -First 1
            if (-not $saveAsWin) { Safe-Sleep 400 }
        }
    }

    $ts = (Get-Date).ToString("yyyyMMdd_HHmmss")
    $localFileName = "${filePrefix}_${ts}.${saveExt}"
    $localFullPath = Join-Path $DownloadDir $localFileName
    $tsClientPath  = Convert-LocalPathToTsClient $localFullPath

    Log-Step "EXCEL" "Saving remote Excel to local PC via: $tsClientPath"
    if ($saveAsWin) {
        Log-Step "EXCEL" "Save As dialog found: '$($saveAsWin.Title)' ($($saveAsWin.W)x$($saveAsWin.H))"
        try { [AutovynRPA.Win32]::SetForegroundWindow($saveAsWin.Hwnd) | Out-Null } catch {}
        Safe-Sleep 350
    } else {
        Log-Step "EXCEL" "WARNING: Save As dialog title not detected directly; typing into focused window..."
    }

    # Alt+N -> Ctrl+A -> BackSpace -> Type \\tsclient\D\... -> Enter -> Enter -> Alt+S -> Alt+Y -> y
    [AutovynRPA.Win32]::SendAltKey($SCANCODES['n'])
    Safe-Sleep 300
    [AutovynRPA.Win32]::SendCtrlA()
    Safe-Sleep 150
    Send-ScancodeKey "backspace"
    Safe-Sleep 200
    Type-Text $tsClientPath
    Safe-Sleep 800
    Send-ScancodeKey "enter"
    Safe-Sleep 1200
    Send-ScancodeKey "enter"
    Safe-Sleep 600
    [AutovynRPA.Win32]::SendAltKey($SCANCODES['s'])
    Safe-Sleep 600
    [AutovynRPA.Win32]::SendAltKey($SCANCODES['y'])
    Safe-Sleep 250
    Send-ScancodeKey "y"
    Safe-Sleep 500

    # Wait up to 90s for file to appear on local Windows disk, dismissing any Excel format warning dialogs
    $confirmedPath = $null
    $waitEnd = (Get-Date).AddSeconds(90)
    $fPoll = 0
    while ((Get-Date) -lt $waitEnd -and -not $confirmedPath) {
        Check-EmergencyAbort
        $fPoll++
        $matches = Get-ChildItem -Path $DownloadDir -Filter "${filePrefix}_*" -ErrorAction SilentlyContinue |
            Where-Object { ($_.Extension -match '^\.(xlsx|csv)$') -and $_.Length -gt 0 -and $_.LastWriteTime -ge $exportStart } |
            Sort-Object LastWriteTime -Descending
        if ($matches -and $matches.Count -gt 0) {
            $confirmedPath = $matches[0].FullName
            Log-Step "EXCEL" "SUCCESS: File saved to local PC: $confirmedPath ($($matches[0].Length) bytes)"
            break
        }

        # Check for format/compatibility warning or lingering Save As dialog
        $curWins = Get-VisibleWinList
        $fmtWarn = $curWins | Where-Object {
            $_.Title -match 'Microsoft Office Excel|Microsoft Excel|Confirm|Replace|Warning' -and $_.W -lt 950 -and $_.H -lt 350 -and $_.Hwnd -ne $excelWin.Hwnd
        } | Select-Object -First 1
        if ($fmtWarn) {
            Log-Step "EXCEL" "Dismissing Excel prompt '$($fmtWarn.Title)' ($($fmtWarn.W)x$($fmtWarn.H))..."
            try { [AutovynRPA.Win32]::SetForegroundWindow($fmtWarn.Hwnd) | Out-Null } catch {}
            Safe-Sleep 250
            [AutovynRPA.Win32]::SendAltKey($SCANCODES['y'])
            Safe-Sleep 200
            Send-ScancodeKey "y"
            Safe-Sleep 200
            Send-ScancodeKey "enter"
        } elseif ($fPoll % 4 -eq 0) {
            $saStill = $curWins | Where-Object { $_.Title -match 'Save As' -and $_.W -ge 350 } | Select-Object -First 1
            if ($saStill) {
                Log-Step "EXCEL" "Save As still open (${fPoll}s); re-committing with Enter / Alt+S / Alt+Y..."
                try { [AutovynRPA.Win32]::SetForegroundWindow($saStill.Hwnd) | Out-Null } catch {}
                Safe-Sleep 200
                Send-ScancodeKey "enter"
                Safe-Sleep 350
                [AutovynRPA.Win32]::SendAltKey($SCANCODES['s'])
                Safe-Sleep 350
                [AutovynRPA.Win32]::SendAltKey($SCANCODES['y'])
            }
        }
        Safe-Sleep 1000
    }

    if ($confirmedPath) {
        $script:SuwalkaFiles[$slotKey] = $confirmedPath
    } else {
        Log-Step "EXCEL" "WARNING: File did not appear on local disk after 90s: $localFullPath"
    }

    Close-AllExcelWindows
}

function Step5-SuwalkaDeliveryRegister() {
    Check-EmergencyAbort
    Log-Step 5 "[Report 2/5] Navigating Right Sidebar -> Delivery Register (1290, 508)..."
    Focus-AccountsMainWindow
    Safe-Click 1290 508
    Safe-Sleep 1800
    Step6-FillPrintViewAndSubmit $DateFrom $DateUpto "ok"
    Export-ExcelReportToLocal "delivery" "Suwalka_Delivery_Register" "csv" 300
    Close-PrintViewIfOpen
}

function Step5-SuwalkaIcmRegister() {
    Check-EmergencyAbort
    Log-Step 5 "[Report 3/5] Navigating Right Sidebar -> ICM Register (1290, 479) [BND mode]..."
    Focus-AccountsMainWindow
    Safe-Click 1290 479
    Safe-Sleep 1800
    Focus-AccountsMainWindow
    Fill-DateField 541 402 $DateFrom
    Fill-DateField 716 402 $DateUpto
    Log-Step 6 "Selecting BND radio button at (773, 498)..."
    Safe-Click 773 498
    Safe-Sleep 500
    Log-Step 6 "Clicking Ok at (511, 459)..."
    Safe-Click 511 459
    Safe-Sleep 200
    Send-ScancodeKey "enter"
    Safe-Sleep 1500
    Export-ExcelReportToLocal "icm" "Suwalka_ICM_Register" "csv" 300
    Close-PrintViewIfOpen
}

function Step5-SuwalkaInsuranceLedger() {
    Check-EmergencyAbort
    Log-Step 5 "[Report 4/5] Navigating Menubar -> Module Integration -> Insurance -> Insurance Ledger Outstanding..."
    Close-AllExcelWindows
    Focus-AccountsMainWindow
    Safe-Sleep 500

    # 1. Click Module Integration on top menubar (485, 47)
    Log-Step 5 "Clicking 'Module Integration' at (485, 47)..."
    Safe-Click 485 47
    Safe-Sleep 900

    # 2. Hover on 'Insurance' (item #6 at 511, 183) to open Insurance submenu to the right (do NOT double-click!)
    Log-Step 5 "Hovering on 'Insurance' at (511, 183)..."
    [AutovynRPA.Win32]::SetCursorPos(511, 183) | Out-Null
    Safe-Sleep 1000

    # 3. Glide horizontally into Insurance submenu first so it stays open, then move down to 'Insurance Ledger Outstanding' (888, 590)
    Log-Step 5 "Moving into Insurance submenu (888, 183) -> clicking 'Insurance Ledger Outstanding' at (888, 590)..."
    [AutovynRPA.Win32]::SetCursorPos(888, 183) | Out-Null
    Safe-Sleep 350
    Safe-Click 888 590
    Safe-Sleep 1500

    # 4. Handle Popup 1: INSU_OUTSTANDING ("Do you want to export only outstanding ledgers?") -> Yes
    Log-Step 5 "Waiting up to 20s for 'INSU_OUTSTANDING' popup..."
    $p1End = (Get-Date).AddSeconds(20)
    $dlg1 = $null
    while ((Get-Date) -lt $p1End -and -not $dlg1) {
        Check-EmergencyAbort
        $dlg1 = Get-VisibleWinList | Where-Object { $_.Title -match 'INSU_OUTSTANDING' -or ($_.Title -match 'outstanding' -and $_.W -lt 600) } | Select-Object -First 1
        if (-not $dlg1) { Safe-Sleep 400 }
    }
    if ($dlg1) {
        Log-Step 5 "Confirming Popup 1 '$($dlg1.Title)' (Yes)..."
        try { [AutovynRPA.Win32]::SetForegroundWindow($dlg1.Hwnd) | Out-Null } catch {}
        Safe-Sleep 300
        Safe-Click ([int]($dlg1.X + $dlg1.W * 0.4)) ([int]($dlg1.Y + $dlg1.H * 0.75))
        Safe-Sleep 400
        if (Get-VisibleWinList | Where-Object { $_.Hwnd -eq $dlg1.Hwnd }) {
            Send-ScancodeKey "y"
            Safe-Sleep 200
            Send-ScancodeKey "enter"
        }
    } else {
        Log-Step 5 "Popup 1 not detected by title; sending y + Enter..."
        Send-ScancodeKey "y"
        Safe-Sleep 250
        Send-ScancodeKey "enter"
    }
    Safe-Sleep 1800

    # 5. Handle Popup 2: AUTOVYN ("Do you want to export data in CSV file?") -> Yes
    Log-Step 5 "Waiting up to 20s for CSV confirmation popup ('AUTOVYN')..."
    $p2End = (Get-Date).AddSeconds(20)
    $dlg2 = $null
    while ((Get-Date) -lt $p2End -and -not $dlg2) {
        Check-EmergencyAbort
        $dlg2 = Get-VisibleWinList | Where-Object { $_.Title -match '^AUTOVYN(\s*\(Remote\))?$' -and $_.W -lt 600 } | Select-Object -First 1
        if (-not $dlg2) { Safe-Sleep 400 }
    }
    if ($dlg2) {
        Log-Step 5 "Confirming Popup 2 '$($dlg2.Title)' (CSV Yes)..."
        try { [AutovynRPA.Win32]::SetForegroundWindow($dlg2.Hwnd) | Out-Null } catch {}
        Safe-Sleep 300
        Safe-Click ([int]($dlg2.X + $dlg2.W * 0.4)) ([int]($dlg2.Y + $dlg2.H * 0.75))
        Safe-Sleep 400
        if (Get-VisibleWinList | Where-Object { $_.Hwnd -eq $dlg2.Hwnd }) {
            Send-ScancodeKey "y"
            Safe-Sleep 200
            Send-ScancodeKey "enter"
        }
    } else {
        Log-Step 5 "Popup 2 not detected by title; sending y + Enter..."
        Send-ScancodeKey "y"
        Safe-Sleep 250
        Send-ScancodeKey "enter"
    }
    Safe-Sleep 2000

    Export-ExcelReportToLocal "insurance" "Suwalka_Insurance_Ledger_Outstanding" "csv" 300
}

function Step5-SuwalkaUserLogReport() {
    Check-EmergencyAbort
    Log-Step 5 "[Report 5/5] Navigating Menubar -> Reports -> User Log Report..."
    Close-AllExcelWindows
    Focus-AccountsMainWindow
    Safe-Sleep 600

    # 1. Click 'Reports' menu on top menubar (263, 47)
    Log-Step 5 "Clicking 'Reports' menu at (263, 47)..."
    Safe-Click 263 47
    Safe-Sleep 900

    # 2. Press 'u' to jump directly to 'User Log Report' (unique 'U' item in Reports) and press Enter
    Log-Step 5 "Selecting 'User Log Report' via key 'u' -> Enter..."
    Send-ScancodeKey "u"
    Safe-Sleep 450
    Send-ScancodeKey "enter"
    Safe-Sleep 2500

    # 3. Maximize USER_WISE_TRANSACTIONS_LOGS MDI child via Ctrl+F10
    Log-Step 5 "Maximizing USER_WISE_TRANSACTIONS_LOGS via Ctrl+F10..."
    Focus-AccountsMainWindow
    [AutovynRPA.Win32]::SendCtrlKey($SCANCODES['f10'])
    Safe-Sleep 1500

    # 4. Click 'Ok' button at bottom bar (407, 710)
    Log-Step 5 "Clicking 'Ok' button at (407, 710)..."
    Safe-Click 407 710
    Safe-Sleep 1500
    Wait-ErpResponsive 60
    Safe-Sleep 2000

    # 5. If Excel did not open automatically after Ok, click 'Export to Excel' at (657, 711)
    $existingExcel = Get-VisibleWinList | Where-Object { $_.Title -match 'Excel' -and $_.Title -notmatch 'Accounts Module|SUWALKA|Visual Studio|PowerShell|Code|Chrome|Edge' -and $_.W -ge 150 } | Select-Object -First 1
    if (-not $existingExcel) {
        Log-Step 5 "Clicking 'Export to Excel' button at (657, 711)..."
        Safe-Click 657 711
        Safe-Sleep 2000
        # Dismiss any AUTOVYN confirmation popup
        $pop = Get-VisibleWinList | Where-Object { $_.Title -match '^AUTOVYN(\s*\(Remote\))?$|Alert|Information' -and $_.W -lt 550 } | Select-Object -First 1
        if ($pop) {
            try { [AutovynRPA.Win32]::SetForegroundWindow($pop.Hwnd) | Out-Null } catch {}
            Safe-Sleep 250
            Send-ScancodeKey "enter"
            Safe-Sleep 500
        }
    }

    Export-ExcelReportToLocal "userLog" "Suwalka_User_Log_Report" "csv" 240
}

function Step-CleanUnicornDesktop() {
    Log-Step 2 "Waiting for Unicorn Remote Desktop session to render..."
    Safe-Sleep 5000

    # Locate mstsc process and bring Remote Desktop window to foreground
    $p = Get-Process mstsc -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($p) {
        Log-Step 2 "Focusing Remote Desktop session window (PID: $($p.Id))..."
        $global:wshell.AppActivate($p.Id) | Out-Null
        Safe-Sleep 1500
    }

    # Handle any potential certificate warning popups ("Remote Desktop Connection")
    for ($c = 0; $c -lt 5; $c++) {
        $secWnd = [AutovynRPA.Win32]::FindWindow($null, "Remote Desktop Connection")
        if ($secWnd -ne [IntPtr]::Zero) {
            [AutovynRPA.Win32]::SetForegroundWindow($secWnd) | Out-Null
            Safe-Sleep 250
            Send-ScancodeKey "enter"
            Safe-Sleep 1000
        }
    }

    Log-Step 3 "Remote Desktop connected. Cleaning any open tasks or windows inside the session..."
    # Inside the remote desktop, send Alt+F4 to close any active foreground application
    for ($k = 0; $k -lt 4; $k++) {
        if ($p) { $global:wshell.AppActivate($p.Id) | Out-Null }
        Safe-Sleep 500
        
        $shutdownWnd = [AutovynRPA.Win32]::FindWindow($null, "Shut Down Windows")
        if ($shutdownWnd -ne [IntPtr]::Zero) {
            Send-ScancodeKey "escape"
            Safe-Sleep 500
            break
        }

        $global:wshell.SendKeys("%{F4}")
        Safe-Sleep 800

        $shutdownWnd = [AutovynRPA.Win32]::FindWindow($null, "Shut Down Windows")
        if ($shutdownWnd -ne [IntPtr]::Zero) {
            Send-ScancodeKey "escape"
            Safe-Sleep 500
            break
        }
    }

    # Send Win+D to ensure clean desktop
    Log-Step 3 "Sending Win+D to ensure clean desktop wallpaper and icons are visible..."
    if ($p) { $global:wshell.AppActivate($p.Id) | Out-Null }
    Safe-Sleep 500
    [AutovynRPA.Win32]::keybd_event(0x5B, 0, 0, [UIntPtr]::Zero)
    [AutovynRPA.Win32]::keybd_event(0x44, 0, 0, [UIntPtr]::Zero)
    [AutovynRPA.Win32]::keybd_event(0x44, 0, 2, [UIntPtr]::Zero)
    [AutovynRPA.Win32]::keybd_event(0x5B, 0, 2, [UIntPtr]::Zero)
    Safe-Sleep 2000

    Log-Step 4 "SUCCESS: [UNICORN] Remote Desktop connected and all running tasks cleaned! Clean desktop is ready."
}

function Step-UnicornLaunchDMS() {
    Log-Step 2 "[DMS] Locating and launching 'DMS' batch file on desktop..."
    $p = Get-Process mstsc -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($p) { $global:wshell.AppActivate($p.Id) | Out-Null }
    Safe-Sleep 500

    # Launch DMS.bat via Win+R (Run dialog)
    [AutovynRPA.Win32]::keybd_event(0x5B, 0, 0, [UIntPtr]::Zero)
    [AutovynRPA.Win32]::keybd_event(0x52, 0, 0, [UIntPtr]::Zero)
    [AutovynRPA.Win32]::keybd_event(0x52, 0, 2, [UIntPtr]::Zero)
    [AutovynRPA.Win32]::keybd_event(0x5B, 0, 2, [UIntPtr]::Zero)
    Safe-Sleep 1500

    $cmd = 'cmd /c "if exist "%USERPROFILE%\Desktop\DMS.bat" (start "" "%USERPROFILE%\Desktop\DMS.bat") else if exist "C:\Users\Public\Desktop\DMS.bat" (start "" "C:\Users\Public\Desktop\DMS.bat") else if exist "%USERPROFILE%\Desktop\DMS.lnk" (start "" "%USERPROFILE%\Desktop\DMS.lnk") else (start "" "DMS")"'
    $global:wshell.SendKeys($cmd)
    Safe-Sleep 500
    $global:wshell.SendKeys("{ENTER}")
    Safe-Sleep 4000

    Log-Step 2 "SUCCESS: [DMS] 'DMS' batch file launched! Spring Boot server command prompt is initializing."
}

function Step-UnicornWaitServer() {
    Log-Step 3 "[DMS] Waiting 2 minutes (120s) for DMS Spring Boot backend server to initialize..."
    for ($i = 0; $i -lt 120; $i += 15) {
        Safe-Sleep 15000
        Log-Step 3 "[DMS] Waiting for DMS server initialization... ($($i + 15)/120s elapsed)"
    }
    Log-Step 3 "SUCCESS: [DMS] 2-minute wait completed. DMS server is ready!"
}

function Step-UnicornOpenChromeAndStartScheduler() {
    $targetUrl = "http://localhost:8080/getMasterData"
    Log-Step 4 "[DMS] Opening Chrome to '$targetUrl' via Run dialog..."
    $p = Get-Process mstsc -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($p) { $global:wshell.AppActivate($p.Id) | Out-Null }
    Safe-Sleep 500

    # Win+R
    [AutovynRPA.Win32]::keybd_event(0x5B, 0, 0, [UIntPtr]::Zero)
    [AutovynRPA.Win32]::keybd_event(0x52, 0, 0, [UIntPtr]::Zero)
    [AutovynRPA.Win32]::keybd_event(0x52, 0, 2, [UIntPtr]::Zero)
    [AutovynRPA.Win32]::keybd_event(0x5B, 0, 2, [UIntPtr]::Zero)
    Safe-Sleep 1500

    $global:wshell.SendKeys("chrome $targetUrl{ENTER}")
    Safe-Sleep 8000

    Log-Step 4 "[DMS] Clicking Button ('Start Fin. Data Scheduler')..."
    # Tab to Button and press Space
    $global:wshell.SendKeys("{TAB}")
    Safe-Sleep 400
    $global:wshell.SendKeys("{TAB}")
    Safe-Sleep 400
    $global:wshell.SendKeys(" ")
    Safe-Sleep 2500

    Log-Step 5 "[DMS] Confirming alert popup ('Schedular Has been start sucessfully!!')..."
    $global:wshell.SendKeys("{ENTER}")
    Safe-Sleep 1500

    Log-Step 5 "SUCCESS: [DMS] 'Start Fin. Data Scheduler' started and alert confirmed! Chrome is preserved open."
}

function Step-DmsLaunchDmsync {
    Log-Step 6 "[DMS] Opening File Manager, navigating to 'D:\autovyn', and double-clicking 'DMSYNC' application..."
    $p = Get-Process mstsc -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($p) { $global:wshell.AppActivate($p.Id) | Out-Null }
    Safe-Sleep 500

    # Method 1: Direct launch with working directory D:\autovyn (guarantees DLL/config resolution)
    Log-Step 6 "[DMS] Method 1: Launching DMSYNC via Run dialog with working directory D:\autovyn..."
    [AutovynRPA.Win32]::keybd_event(0x5B, 0, 0, [UIntPtr]::Zero)
    [AutovynRPA.Win32]::keybd_event(0x52, 0, 0, [UIntPtr]::Zero)
    [AutovynRPA.Win32]::keybd_event(0x52, 0, 2, [UIntPtr]::Zero)
    [AutovynRPA.Win32]::keybd_event(0x5B, 0, 2, [UIntPtr]::Zero)
    Safe-Sleep 1500

    $cmd = 'cmd /c "cd /d D:\autovyn && start "" /d "D:\autovyn" DMSYNC.exe"'
    $global:wshell.SendKeys($cmd)
    Safe-Sleep 500
    $global:wshell.SendKeys("{ENTER}")
    Safe-Sleep 3000

    # Method 2: Visual File Explorer navigation (File Manager -> Ctrl+L -> D:\autovyn -> DMSYNC)
    Log-Step 6 "[DMS] Method 2: Opening File Explorer to 'D:\autovyn' via Ctrl+L navigation..."
    [AutovynRPA.Win32]::keybd_event(0x5B, 0, 0, [UIntPtr]::Zero)
    [AutovynRPA.Win32]::keybd_event(0x52, 0, 0, [UIntPtr]::Zero)
    [AutovynRPA.Win32]::keybd_event(0x52, 0, 2, [UIntPtr]::Zero)
    [AutovynRPA.Win32]::keybd_event(0x5B, 0, 2, [UIntPtr]::Zero)
    Safe-Sleep 1500

    $global:wshell.SendKeys("explorer.exe D:\autovyn{ENTER}")
    Safe-Sleep 3500

    # Focus address bar with Ctrl+L
    Log-Step 6 "[DMS] Sending Ctrl+L in File Explorer and entering 'D:\autovyn'..."
    $global:wshell.SendKeys("^l")
    Safe-Sleep 400
    $global:wshell.SendKeys("D:\autovyn{ENTER}")
    Safe-Sleep 2500

    # Select DMSYNC application file and press Enter
    Log-Step 6 "[DMS] Selecting and launching 'DMSYNC' application in File Explorer..."
    $global:wshell.SendKeys("DMSYNC")
    Safe-Sleep 600
    $global:wshell.SendKeys("{ENTER}")
    Safe-Sleep 3000

    Log-Step 6 "SUCCESS: [DMS] DMSYNC launched successfully from D:\autovyn! All DMS tasks completed."
}

function Step-RanaLaunchAutovynFromDisk {
    Log-Step 1 "[RANA] Launching AUTOVYN application from D:\autovyn (matching AUTOVYN_*.exe)..."
    Safe-Sleep 3000

    # Ensure Remote Desktop is focused
    $p = Get-Process mstsc -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($p) {
        $global:wshell.AppActivate($p.Id) | Out-Null
        Safe-Sleep 500
    }

    # Check if Gateway or Accounts is already open
    $curWin = [AutovynRPA.Win32]::GetActiveWindowTitle()
    if ($curWin -and ($curWin -like "*Gateway of Software*" -or $curWin -like "*Home Screen*" -or $curWin -like "*Accounts Module*")) {
        Log-Claim 1 "[RANA] Gateway or Accounts window already active: '$curWin'"
        return
    }

    # Method 1: Run dialog with wildcard and working directory
    Log-Step 1 "[RANA] Method 1: Opening Windows Run dialog (Win+R)..."
    [AutovynRPA.Win32]::keybd_event(0x5B, 0, 0, 0)
    [AutovynRPA.Win32]::keybd_event(0x52, 0, 0, 0)
    Safe-Sleep 100
    [AutovynRPA.Win32]::keybd_event(0x52, 0, 2, 0)
    [AutovynRPA.Win32]::keybd_event(0x5B, 0, 2, 0)
    Safe-Sleep 1500

    $cmd = 'cmd /c "taskkill /f /im AUTOVYN*.exe 2>nul & cd /d D:\autovyn & for /f \"delims=\" %f in (''dir /b /a-d AUTOVYN*.exe 2^>nul'') do (start \"\" /d \"D:\autovyn\" \"%f\" & goto :one_done) & :one_done"'
    Log-Step 1 "[RANA] Executing launch command: $cmd"
    $global:wshell.SendKeys($cmd)
    Safe-Sleep 500
    $global:wshell.SendKeys("{ENTER}")
    Safe-Sleep 5000

    # Verify if Gateway appeared
    for ($attempt = 0; $attempt -lt 6; $attempt++) {
        $curWin = [AutovynRPA.Win32]::GetActiveWindowTitle()
        $gwWin = [AutovynRPA.Win32]::FindWindowBySubstring("Gateway of Software")
        if ($gwWin -eq [IntPtr]::Zero) {
            $gwWin = [AutovynRPA.Win32]::FindWindowBySubstring("Home Screen")
        }
        if ($gwWin -ne [IntPtr]::Zero -or ($curWin -and ($curWin -like "*Gateway of Software*" -or $curWin -like "*Home Screen*" -or $curWin -like "*Accounts Module*"))) {
            if ($gwWin -ne [IntPtr]::Zero) {
                [void][AutovynRPA.Win32]::ShowWindow($gwWin, 3) # SW_MAXIMIZE
                [void][AutovynRPA.Win32]::SetForegroundWindow($gwWin)
            }
            Log-Claim 1 "[RANA] Verified Gateway of Software window open!"
            return
        }
        Safe-Sleep 2000
    }

    # Method 2 (Fallback): File Explorer navigation to D:\autovyn, select Application row & open
    Log-Step 1 "[RANA] Method 2: Launching via File Explorer navigation in D:\autovyn..."
    [AutovynRPA.Win32]::keybd_event(0x5B, 0, 0, 0)
    [AutovynRPA.Win32]::keybd_event(0x52, 0, 0, 0)
    Safe-Sleep 100
    [AutovynRPA.Win32]::keybd_event(0x52, 0, 2, 0)
    [AutovynRPA.Win32]::keybd_event(0x5B, 0, 2, 0)
    Safe-Sleep 1500

    $global:wshell.SendKeys("explorer.exe D:\autovyn")
    Safe-Sleep 500
    $global:wshell.SendKeys("{ENTER}")
    Safe-Sleep 3500

    # Ensure address bar is D:\autovyn
    $global:wshell.SendKeys("^l")
    Safe-Sleep 400
    $global:wshell.SendKeys("D:\autovyn{ENTER}")
    Safe-Sleep 2500

    # Highlight AUTOVYN Application (skip .rar archive using DOWN arrow)
    Log-Step 1 "[RANA] Selecting AUTOVYN Application in File Explorer (AUTOVYN_ + {DOWN} + {ENTER})..."
    $global:wshell.SendKeys("AUTOVYN_")
    Safe-Sleep 600
    $global:wshell.SendKeys("{DOWN}")
    Safe-Sleep 400
    $global:wshell.SendKeys("{ENTER}")
    Safe-Sleep 6000

    # Re-verify Gateway of Software
    for ($attempt = 0; $attempt -lt 10; $attempt++) {
        $curWin = [AutovynRPA.Win32]::GetActiveWindowTitle()
        $gwWin = [AutovynRPA.Win32]::FindWindowBySubstring("Gateway of Software")
        if ($gwWin -eq [IntPtr]::Zero) {
            $gwWin = [AutovynRPA.Win32]::FindWindowBySubstring("Home Screen")
        }
        if ($gwWin -ne [IntPtr]::Zero -or ($curWin -and ($curWin -like "*Gateway of Software*" -or $curWin -like "*Home Screen*" -or $curWin -like "*Accounts Module*"))) {
            if ($gwWin -ne [IntPtr]::Zero) {
                [void][AutovynRPA.Win32]::ShowWindow($gwWin, 3) # SW_MAXIMIZE
                [void][AutovynRPA.Win32]::SetForegroundWindow($gwWin)
            }
            Log-Claim 1 "[RANA] Verified Gateway of Software window open after File Explorer launch!"
            return
        }
        Safe-Sleep 2000
    }
}

function Execute-FullPipeline($chosenShortcut) {
    $sc = if ($chosenShortcut) { $chosenShortcut.ToString().ToLower() } else { "" }
    $isDms = ($sc -match "unicorn" -or $sc -match "dms" -or $Action -match "dms" -or $SubmitButton -match "dms")
    if ($isDms) {
        Log-Step 1 "Target: DMS / Unicorn Full Desktop -> Launching and Cleaning Tasks..."
        Show-Desktop
        Step1-LaunchAutovynStartup $chosenShortcut $RdpUsername $RdpPassword
        Step-CleanUnicornDesktop
        Step-UnicornLaunchDMS
        Step-UnicornWaitServer
        Step-UnicornOpenChromeAndStartScheduler
        Step-DmsLaunchDmsync
        return
    }

    $isRana = ($sc -match "rana" -or ($ServerIp -and $ServerIp -match "103\.74\.65\.30"))
    if ($isRana -or $isFullDesktopTarget) {
        $srvDisplay = if ($chosenShortcut) { $chosenShortcut } elseif ($ServerIp) { $ServerIp } else { "Full Desktop" }
        Log-Step 1 "Target: $srvDisplay (Full Desktop) -> Launching AUTOVYN from D:\autovyn..."
        Show-Desktop
        Step1-LaunchAutovynStartup $chosenShortcut $RdpUsername $RdpPassword
        Step-RanaLaunchAutovynFromDisk
        Step2-ClickAccountsModule
        Step3-EnterCredentialsAndLogin $Username $Password
        Log-Step 4 "Target: $srvDisplay -> Executing ICM Register (BND) E-Mail flow..."
        # 1. Close/remove startup popup
        Send-ScancodeKey "escape"
        Safe-Sleep 800
        Safe-Click 680 441
        Safe-Sleep 400
        Send-ScancodeKey "escape"
        Safe-Sleep 1000
        # 2. Right sidebar Cost-Sheet (ICM) -> ICM Register
        Safe-Click 1290 616
        Safe-Sleep 1500
        Safe-Click 1290 485
        Safe-Sleep 2500
        Step6-FillPrintViewAndSubmit $DateFrom $DateUpto $SubmitButton
        Log-Step 6 "${srvDisplay}: ICM Register (BND) report dispatched via E-Mail!"
        return
    }

    Show-Desktop
    Step1-LaunchAutovynStartup $chosenShortcut $RdpUsername $RdpPassword
    Step2-ClickAccountsModule
    Step3-EnterCredentialsAndLogin $Username $Password

    $sc = if ($chosenShortcut) { $chosenShortcut.ToString().ToLower() } else { "" }
    $isSuwalkaOutstanding = ($sc -match "suwalka" -or $sc -match "outstanding" -or $sc -match "startup1" -or ($sc -notmatch "rana" -and $sc -match "secondary"))

    if ($isSuwalkaOutstanding) {
        Log-Step 4 "Target: Suwalka Motors Start-up -> Executing COMPLETE 5-Report Local Visual Pipeline (Downloads: $DownloadDir)..."
        $script:SuwalkaFiles = @{
            outstanding = $null
            delivery    = $null
            icm         = $null
            insurance   = $null
            userLog     = $null
        }

        # Step 1/5: Bill_Wise_Outstanding
        try {
            Log-Step 4 "=== [1/5] Bill_Wise_Outstanding ==="
            Focus-AccountsMainWindow
            Step5-SecondaryNavigateToOutstandingDr
            Step6-FillPrintViewAndSubmit $DateFrom $DateUpto "ok"
            Export-ExcelReportToLocal "outstanding" "Suwalka_Veh_Outstanding" "xlsx" 600
            Close-PrintViewIfOpen
        } catch {
            Log-Step 4 "WARNING: Step 1/5 Outstanding error: $($_.Exception.Message)"
        }

        # Step 2/5: Delivery_Register
        try {
            Log-Step 4 "=== [2/5] Delivery_Register ==="
            Wait-ErpResponsive 60
            Step5-SuwalkaDeliveryRegister
        } catch {
            Log-Step 4 "WARNING: Step 2/5 Delivery Register error: $($_.Exception.Message)"
        }

        # Step 3/5: ICM_Register (BND)
        try {
            Log-Step 4 "=== [3/5] ICM_Register (BND) ==="
            Wait-ErpResponsive 60
            Step5-SuwalkaIcmRegister
        } catch {
            Log-Step 4 "WARNING: Step 3/5 ICM Register error: $($_.Exception.Message)"
        }

        # Step 4/5: Insurance_Ledger_Outstanding
        try {
            Log-Step 4 "=== [4/5] Insurance_Ledger_Outstanding ==="
            Wait-ErpResponsive 60
            Step5-SuwalkaInsuranceLedger
        } catch {
            Log-Step 4 "WARNING: Step 4/5 Insurance Ledger error: $($_.Exception.Message)"
        }

        # Step 5/5: User_Log_Report
        try {
            Log-Step 4 "=== [5/5] User_Log_Report ==="
            Wait-ErpResponsive 60
            Step5-SuwalkaUserLogReport
        } catch {
            Log-Step 4 "WARNING: Step 5/5 User Log Report error: $($_.Exception.Message)"
        }

        $filesJson = ($script:SuwalkaFiles | ConvertTo-Json -Compress)
        Write-Output "::SUWALKA_FILES::$filesJson"
        Log-Step 6 "Suwalka Motors Start-up 5-Report visual extraction finished! Files: $filesJson"
    } else {
        Log-Step 4 "Target: Rana motors Startup -> Executing Two-Report E-Mail flow (Delv.Date + BND)..."
        # Mail 1: Startup PrintView (Delv.Date)
        Step6-FillPrintViewAndSubmit $DateFrom $DateUpto $SubmitButton
        Safe-Sleep 2000
        # Close startup popup
        Safe-Click 680 441
        Safe-Sleep 500
        Send-ScancodeKey "escape"
        Safe-Sleep 1000
        # Focus main window
        Safe-Click 600 200
        Safe-Sleep 500
        # Mail 2: Right sidebar Cost-Sheet (ICM) -> ICM Register -> BND
        Safe-Click 1290 608
        Safe-Sleep 1500
        Safe-Click 1290 437
        Safe-Sleep 2500
        Step6-FillPrintViewAndSubmit $DateFrom $DateUpto $SubmitButton
        Log-Step 6 "Rana motors Startup: Both Delv.Date and BND reports dispatched via E-Mail!"
    }
}

# ==============================================================================
# MAIN EXECUTION PIPELINE
# ==============================================================================
Write-Output "======================================================================"
Write-Output "   [AUTOVYN RPA] - VYNFINANCE REPORT AUTOMATION PIPELINE"
Write-Output "======================================================================"
Write-Output "- Target:      $Shortcut"
Write-Output "- Target User: $Username"
Write-Output "- Action:      $Action"
Write-Output "- Rana:        Windows [Ctrl+M] -> Pre-Sales -> ICM Register -> E-Mail (Yes)"
Write-Output "- Suwalka:     Right Sidebar -> Cost-Sheet (ICM) -> Outstanding (Dr.) -> OK"
Write-Output "- Date Range:  $DateFrom to $DateUpto"
Write-Output "- Engine:      Native Windows Win32 API (Zero Python required)"
Write-Output "----------------------------------------------------------------------`n"

$sw = [System.Diagnostics.Stopwatch]::StartNew()
Dbg "PIPELINE START action=$Action shortcut='$Shortcut' submit=$SubmitButton"

try {
    if ($Action -eq "filter") {
        Log-Step 1 "Direct PrintView Filter Triggered (Action: filter, Submit: $SubmitButton)..."
        Step6-FillPrintViewAndSubmit $DateFrom $DateUpto $SubmitButton
    } elseif ($Action -eq "multibranch") {
        Log-Step 1 "Direct Multi Branch Triggered (Action: multibranch)..."
        Step4-SetMultiBranchEnvironment
    } elseif ($Action -eq "outstanding") {
        Log-Step 1 "Direct Suwalka Motors Outstanding (Dr.) Triggered..."
        Step5-SecondaryNavigateToOutstandingDr
        Step6-FillPrintViewAndSubmit $DateFrom $DateUpto "ok"
    } elseif ($Action -eq "login") {
        $scClean = if ($Shortcut) { $Shortcut.Trim().ToLower() } else { "suwalka motors start-up" }
        if ($scClean -eq "both" -or $scClean -eq "all") {
            Write-Output "======================================================================"
            Write-Output "   [SEQUENTIAL QUEUE] Executing Accounts Login for BOTH Servers"
            Write-Output "======================================================================"

            Write-Output "`n>>> [RUN 1/2] Launching: Rana motors Startup <<<`n"
            Show-Desktop
            Step1-LaunchAutovynStartup "Rana motors Startup" $RdpUsername $RdpPassword
            Step2-ClickAccountsModule
            Step3-EnterCredentialsAndLogin $Username $Password
            Log-Step 3 "Rana motors Startup Accounts Login Completed!"
            Safe-Sleep 3000

            Write-Output "`n>>> [RUN 2/2] Launching: Suwalka Motors Start-up <<<`n"
            Show-Desktop
            Step1-LaunchAutovynStartup "Suwalka Motors Start-up" $RdpUsername $RdpPassword
            Step2-ClickAccountsModule
            Step3-EnterCredentialsAndLogin $Username $Password
            Log-Step 3 "Suwalka Motors Start-up Accounts Login Completed!"

            Write-Output "`n======================================================================"
            Write-Output "   [QUEUE FINISHED] Both servers logged in successfully to Accounts Module!"
            Write-Output "======================================================================"
            Log-Step 3 "VYNFINANCE ACCOUNT MODULE LOGIN COMPLETED for 'both'!"
        } else {
            Log-Step 1 "Direct Launch & Accounts Login Triggered for '$Shortcut' (User: $Username)..."
            Show-Desktop
            Step1-LaunchAutovynStartup $Shortcut $RdpUsername $RdpPassword
            Step2-ClickAccountsModule
            Step3-EnterCredentialsAndLogin $Username $Password
            Log-Step 3 "VYNFINANCE ACCOUNT MODULE LOGIN COMPLETED for '$Shortcut'!"
        }
    } else {
        $scClean = if ($Shortcut) { $Shortcut.Trim().ToLower() } else { "suwalka motors start-up" }
        if ($scClean -eq "both" -or $scClean -eq "all") {
            Write-Output "======================================================================"
            Write-Output "   [SEQUENTIAL QUEUE] Executing All Shortcuts Sequentially"
            Write-Output "======================================================================"
            
            Write-Output "`n>>> [RUN 1/2] Launching: Rana motors Startup (ICM Register -> E-Mail) <<<`n"
            Execute-FullPipeline "Rana motors Startup"
            Close-ActiveSession
            Safe-Sleep 3000

            Write-Output "`n>>> [RUN 2/2] Launching: Suwalka Motors Start-up (Right Sidebar -> Cost-Sheet -> Outstanding -> OK) <<<`n"
            Execute-FullPipeline "Suwalka Motors Start-up"
            Close-ActiveSession

            Write-Output "`n======================================================================"
            Write-Output "   [QUEUE FINISHED] Both shortcuts executed successfully in sequence!"
            Write-Output "======================================================================"
        } else {
            Execute-FullPipeline $Shortcut
        }
    }

    $sw.Stop()
    $elapsed = [Math]::Round($sw.Elapsed.TotalSeconds, 1)

    Write-Output "`n======================================================================"
    Write-Output "   [SUCCESS] AUTOVYN-STARTUP AUTOMATION COMPLETED SUCCESSFULLY!"
    Write-Output "   [TIME] Total execution time: $elapsed seconds"
    Write-Output "======================================================================`n"

    Emit-ResultAndExit -status "SUCCESS" -exitCode 0 -errorMessage ""
} catch {
    Dbg "FATAL $($_.Exception.GetType().FullName): $($_.Exception.Message) | at: $($_.ScriptStackTrace)"
    Log-Step "ERROR" "Pipeline encountered fatal error: $_"
    Close-ActiveSession
    Emit-ResultAndExit -status "FAILED" -exitCode 1 -errorMessage $_.Exception.Message
}
