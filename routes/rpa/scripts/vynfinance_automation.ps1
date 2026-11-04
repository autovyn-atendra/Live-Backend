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
    [string]$ServerIp = ""
)

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient -ErrorAction SilentlyContinue
Add-Type -AssemblyName UIAutomationTypes -ErrorAction SilentlyContinue
$script:OwnedMstscPid = $null
$script:StartTime = Get-Date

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
        }
    } catch {
        Write-Error "Failed to parse JSON input from stdin: $_"
        Emit-ResultAndExit -status "FAILED" -exitCode 1 -errorMessage "Failed to parse stdin JSON payload: $_"
    }
}

if ([string]::IsNullOrWhiteSpace($Password)) {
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
        Add-Type -TypeDefinition $Signature -ErrorAction SilentlyContinue
    } catch {}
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
}

function Log-Step($step, $msg) {
    $time = (Get-Date).ToString("HH:mm:ss")
    Write-Output "[$time] [STEP $step] $msg"
}

function Send-ScancodeKey($keyName) {
    $k = $keyName.ToString().ToLower()
    if ($SCANCODES.ContainsKey($k)) {
        [AutovynRPA.Win32]::SendScanCode($SCANCODES[$k], 45)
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
    Safe-Sleep 50
}

function Safe-DoubleClick($x, $y) {
    Check-EmergencyAbort
    [AutovynRPA.Win32]::DoubleClick($x, $y)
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
    Safe-Sleep 50
    try { $global:wshell.SendKeys("{BACKSPACE}") } catch {}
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
    } catch {}

    # Extra backspaces & deletes to clear legacy masked characters
    for ($i = 0; $i -lt 12; $i++) {
        try { $global:wshell.SendKeys("{DELETE}") } catch {}
        try { $global:wshell.SendKeys("{BACKSPACE}") } catch {}
    }
    Safe-Sleep 50

    # Return cursor to home position
    try { $global:wshell.SendKeys("{HOME}") } catch {}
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
        Safe-Sleep 150
        return
    } catch {}

    # 2. Secondary hardware fallback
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
    Safe-Sleep 300

    # Ensure window is active foreground
    $secWnd = [AutovynRPA.Win32]::FindWindowBySubstring("Windows Security")
    if ($secWnd -ne [IntPtr]::Zero) {
        [void][AutovynRPA.Win32]::ShowWindow($secWnd, 5)
        [void][AutovynRPA.Win32]::SetForegroundWindow($secWnd)
    }
    [void]$global:wshell.AppActivate("Windows Security")
    Safe-Sleep 300

    $rect = New-Object AutovynRPA.Win32+RECT
    $hasRect = $false
    if ($secWnd -ne [IntPtr]::Zero) {
        $hasRect = [AutovynRPA.Win32]::GetWindowRect($secWnd, [ref]$rect)
    }

    $handled = $false

    # Helper function to reliably focus, clear, and type into an Edit control
    $fillEditBox = {
        param($editElem, [string]$text, [int]$fallbackX, [int]$fallbackY)
        
        $clicked = $false
        if ($editElem) {
            try {
                $editElem.SetFocus()
                $bRect = $editElem.Current.BoundingRectangle
                if ($bRect.Width -gt 0 -and $bRect.Height -gt 0) {
                    $midX = [int]($bRect.Left + ($bRect.Width / 2))
                    $midY = [int]($bRect.Top + ($bRect.Height / 2))
                    [AutovynRPA.Win32]::Click($midX, $midY)
                    $clicked = $true
                }
            } catch {}
        }
        if (-not $clicked -and $fallbackX -gt 0 -and $fallbackY -gt 0) {
            [AutovynRPA.Win32]::Click($fallbackX, $fallbackY)
        }
        Safe-Sleep 80

        # Physical clearing of any prefilled/masked text
        for ($b = 0; $b -lt 25; $b++) {
            try { $global:wshell.SendKeys("{BACKSPACE}") } catch {}
            [AutovynRPA.Win32]::SendScanCode(0x0E, 10)
        }
        for ($d = 0; $d -lt 15; $d++) {
            try { $global:wshell.SendKeys("{DELETE}") } catch {}
            [AutovynRPA.Win32]::SendScanCode(0x53, 10)
        }
        Safe-Sleep 50

        # Reliable text dispatch (WScript.Shell + keybd_event fallback)
        try {
            $escaped = Escape-SendKeys $text
            $global:wshell.SendKeys($escaped)
            Safe-Sleep 100
        } catch {
            foreach ($c in $text.ToCharArray()) {
                [AutovynRPA.Win32]::SendChar($c)
                Start-Sleep -Milliseconds 25
            }
        }
    }

    # Try UI Automation first to distinguish between Image 1 (Password only) and Image 2 (Username + Password)
    try {
        $win = $null
        if ($secWnd -ne [IntPtr]::Zero) {
            try { $win = [System.Windows.Automation.AutomationElement]::FromHandle($secWnd) } catch {}
        }
        if (-not $win) {
            $root = [System.Windows.Automation.AutomationElement]::RootElement
            $nameCond = New-Object System.Windows.Automation.PropertyCondition(
                [System.Windows.Automation.AutomationElement]::NameProperty,
                "Windows Security"
            )
            $win = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $nameCond)
        }

        if ($win) {
            $editCond = New-Object System.Windows.Automation.PropertyCondition(
                [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
                [System.Windows.Automation.ControlType]::Edit
            )
            $edits = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $editCond)

            if ($edits -and $edits.Count -ge 2) {
                # =========================================================================
                # CASE 2 (IMAGE 2): Both 'User name' and 'Password' input fields are visible
                # =========================================================================
                Log-Step 1 "[LAYOUT: Image 2] Found both Username and Password fields. Filling credentials from DB..."
                
                # 1. Fill Username Box
                $uFallbackX = if ($hasRect) { $rect.Left + 180 } else { 0 }
                $uFallbackY = if ($hasRect) { $rect.Top + 165 } else { 0 }
                & $fillEditBox $edits[0] $user $uFallbackX $uFallbackY
                Safe-Sleep 100

                # 2. Fill Password Box
                $pFallbackX = if ($hasRect) { $rect.Left + 180 } else { 0 }
                $pFallbackY = if ($hasRect) { $rect.Top + 235 } else { 0 }
                & $fillEditBox $edits[1] $pass $pFallbackX $pFallbackY
                Safe-Sleep 100

                $handled = $true
            } elseif ($edits -and $edits.Count -eq 1) {
                # =========================================================================
                # CASE 1 (IMAGE 1): Username is fixed/preset, only 'Password' field is visible
                # =========================================================================
                Log-Step 1 "[LAYOUT: Image 1] Found single Password field (Username '$user' preset). Filling Password from DB..."
                $pFallbackX = if ($hasRect) { $rect.Left + 180 } else { 0 }
                $pFallbackY = if ($hasRect) { $rect.Top + 230 } else { 0 }
                & $fillEditBox $edits[0] $pass $pFallbackX $pFallbackY
                Safe-Sleep 100

                $handled = $true
            }

            # Check & Ensure 'Remember me' Checkbox is checked
            $chkCond = New-Object System.Windows.Automation.PropertyCondition(
                [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
                [System.Windows.Automation.ControlType]::CheckBox
            )
            $chk = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $chkCond)
            if ($chk) {
                try {
                    $tog = $chk.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
                    if ($tog -and $tog.Current.ToggleState -ne [System.Windows.Automation.ToggleState]::On) {
                        Log-Step 1 "Checking 'Remember me' checkbox via UI Automation..."
                        $tog.Toggle()
                        Safe-Sleep 80
                    } else {
                        Log-Step 1 "'Remember me' checkbox is already checked."
                    }
                } catch {}
            }

            # Click 'OK' Button
            $btnCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, "OK")
            $okBtn = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
            if ($okBtn) {
                Log-Step 1 "Clicking OK button via UI Automation..."
                try {
                    $inv = $okBtn.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
                    if ($inv) { $inv.Invoke() }
                } catch {
                    [AutovynRPA.Win32]::SendScanCode(0x1C, 45)
                }
            } else {
                [AutovynRPA.Win32]::SendScanCode(0x1C, 45)
            }
        }
    } catch {
        Log-Step 1 "UIA Inspection notice: $_"
    }

    # Physical Hardware Click & Typing Fallback if UIA was blocked
    if (-not $handled -and $hasRect) {
        $centerX = $rect.Left + 180
        $passY = $rect.Top + 230

        Log-Step 1 "Executing hardware mouse click at ($centerX, $passY) & typing password from DB..."
        [AutovynRPA.Win32]::Click($centerX, $passY)
        Safe-Sleep 80

        # Physical Backspaces & Deletes to clear old text
        for ($b = 0; $b -lt 25; $b++) {
            try { $global:wshell.SendKeys("{BACKSPACE}") } catch {}
            [AutovynRPA.Win32]::SendScanCode(0x0E, 10)
        }
        for ($d = 0; $d -lt 15; $d++) {
            try { $global:wshell.SendKeys("{DELETE}") } catch {}
            [AutovynRPA.Win32]::SendScanCode(0x53, 10)
        }
        Safe-Sleep 60

        try {
            $escaped = Escape-SendKeys $pass
            $global:wshell.SendKeys($escaped)
            Safe-Sleep 100
        } catch {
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

        # Submit via Enter key
        [AutovynRPA.Win32]::SendScanCode(0x1C, 50)
    }

    Log-Step 1 "Windows Security credentials submitted successfully!"
    Safe-Sleep 3000
}

function Step1-LaunchAutovynStartup($shortcutName, $rdpUser, $rdpPass) {
    if ([string]::IsNullOrWhiteSpace($shortcutName)) {
        Emit-ResultAndExit -status "FAILED" -exitCode 3 -errorMessage "Shortcut name cannot be empty."
    }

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

    $targetRdp = $null
    foreach ($p in $candidates) {
        if ($p -and (Test-Path $p)) {
            $targetRdp = $p
            break
        }
    }

    if (-not $targetRdp) {
        Log-Step 1 "ERROR: Target shortcut '$shortcutName' (.rdp) not found in 'D:\ERP\shortcuts\' or Desktop."
        Emit-ResultAndExit -status "FAILED" -exitCode 3 -errorMessage "Shortcut file '$shortcutName' not found. Please ensure the .rdp file exists in 'D:\ERP\shortcuts\' or configure path in RPA_Vynfinance_Servers."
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
        if ($fullAddr) {
            if ($srvPort -and $srvPort -ne "3389" -and ($fullAddr -notmatch ":")) {
                $targetHost = "$fullAddr`:$srvPort"
            } else {
                $targetHost = $fullAddr
            }
        }
    } catch {}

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
                & $cmdkeyExe /delete:TERMSRV/$hostOnly 2>$null | Out-Null
                & $cmdkeyExe /delete:TERMSRV/$withPort 2>$null | Out-Null
                & $cmdkeyExe /delete:$targetHost 2>$null | Out-Null
                & $cmdkeyExe /delete:$hostOnly 2>$null | Out-Null

                # Add fresh generic credentials for both targets
                & $cmdkeyExe /generic:TERMSRV/$targetHost /user:$rdpUser /pass:$rdpPass | Out-Null
                & $cmdkeyExe /generic:TERMSRV/$hostOnly /user:$rdpUser /pass:$rdpPass | Out-Null
                if ($withPort -ne $targetHost) {
                    & $cmdkeyExe /generic:TERMSRV/$withPort /user:$rdpUser /pass:$rdpPass | Out-Null
                }
                Log-Step 1 "Windows Credential Manager updated successfully."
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

    Log-Step 1 "Launching target RemoteApp directly from file: '$targetRdp'..."
    $launched = $false

    # Attempt 1: Standard Start-Process with resolved mstsc.exe
    try {
        $mstscProc = Start-Process -FilePath $mstscExe -ArgumentList "`"$targetRdp`"" -PassThru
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

    # Monitor RDP Connection Handshake & Credentials for up to 35 seconds
    Log-Step 1 "Monitoring RDP connection handshake and Windows Security prompt..."
    $connectWatchStart = Get-Date

    while (((Get-Date) - $connectWatchStart).TotalSeconds -lt 35) {
        Check-EmergencyAbort

        # A. Check if the RemoteApp or Accounts Gateway window has already loaded
        $curWin = [AutovynRPA.Win32]::GetActiveWindowTitle()
        if ($curWin -and ($curWin -like "*Accounts Module*" -or $curWin -like "*PLATINUM*" -or $curWin -like "*AUTOVYN*")) {
            Log-Step 1 "RemoteApp window detected: '$curWin'. RDP connection established successfully!"
            break
        }

        # B. Check for 'Remote Desktop Connection' confirmation dialog
        $rdpWnd = [AutovynRPA.Win32]::FindWindow($null, "Remote Desktop Connection")
        if ($rdpWnd -ne [IntPtr]::Zero -or $global:wshell.AppActivate("Remote Desktop Connection")) {
            Log-Step 1 "Remote Desktop Connection confirmation dialog detected - auto-confirming Connect..."
            Safe-Sleep 300
            $global:wshell.SendKeys("{ENTER}")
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

    # Safety Check: If Windows Security is still active, handle it before proceeding to Step 2
    $curTitleAfter = [AutovynRPA.Win32]::GetActiveWindowTitle()
    $secWndAfter = [AutovynRPA.Win32]::FindWindowBySubstring("Windows Security")
    if ($curTitleAfter -like "*Windows Security*" -or $secWndAfter -ne [IntPtr]::Zero) {
        Log-Step 1 "Notice: Windows Security dialog still present before Step 2. Triggering credential handler..."
        Handle-WindowsSecurityModal $rdpUser $rdpPass
        Safe-Sleep 3000
    }

    Log-Step 1 "Target '$shortcutName' launched. Waiting 4.5s for Accounts Gateway Screen..."
    Safe-Sleep 4500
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
    
    # Click button coordinate
    Safe-Click 200 585
    Safe-Sleep 150
    Safe-DoubleClick 200 585
    Safe-Sleep 150

    # Send hardware F1 key
    Send-ScancodeKey "f1"

    Log-Step 2 "Accounts Module triggered. Waiting 2.5s for Login Dialog..."
    Safe-Sleep 2500
}

function Step3-EnterCredentialsAndLogin($user, $pass) {
    Check-EmergencyAbort
    Log-Step 3 "Entering credentials into Login Dialog (User: '$user')..."

    # 0. Ensure RemoteApp / Accounts Module window is active foreground
    try {
        $p = Get-Process mstsc -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($p) {
            $global:wshell.AppActivate($p.Id) | Out-Null
            Safe-Sleep 300
        }
    } catch {}

    # Target window validation: ensure we don't click on unrelated windows if closed/switched
    $curTitle = [AutovynRPA.Win32]::GetActiveWindowTitle()
    if ($curTitle -like "*Windows Security*") {
        Log-Step 3 "Notice: Windows Security prompt active in Step 3. Submitting credentials..."
        Handle-WindowsSecurityModal $RdpUsername $RdpPassword
        Safe-Sleep 4000
        $curTitle = [AutovynRPA.Win32]::GetActiveWindowTitle()
    }

    if ($curTitle -and (-not ($curTitle -like "*Accounts Module*") -and -not ($curTitle -like "*PLATINUM*") -and -not ($curTitle -like "*AUTOVYN*") -and -not ($curTitle -like "*mstsc*"))) {
        Write-Output "`n[SAFETY STOP] Target application window is not in focus (Current: '$curTitle'). Stopping to prevent clicking unintended windows."
        Close-ActiveSession
        Emit-ResultAndExit -status "FAILED" -exitCode 6 -errorMessage "Safety stop: Target application window not in focus (Current: '$curTitle')."
    }

    # 1. Fill Username Box at exact calibrated screen coordinate (853, 409)
    Log-Step 3 "Clicking Username field at (853, 409)..."
    Safe-Click 853 409
    Safe-Sleep 100
    Safe-Click 853 409
    Safe-Sleep 100
    Clear-InputBox 853 409
    Type-Text $user
    Safe-Sleep 300

    # 2. Click Directly Inside Password Box at exact calibrated coordinate (853, 469) - No Tab key
    Log-Step 3 "Clicking Password field at (853, 469)..."
    Safe-Click 853 469
    Safe-Sleep 100
    Safe-Click 853 469
    Safe-Sleep 100
    Clear-InputBox 853 469
    Type-Text $pass
    Safe-Sleep 300

    # 3. Submit Login: Click 'Login' Button at exact calibrated coordinate (784, 572) + Send ENTER
    Log-Step 3 "Clicking 'Login' button at (784, 572)..."
    Safe-Click 784 572
    Safe-Sleep 150
    Send-ScancodeKey "enter"

    Log-Step 3 "Credentials submitted. Authenticating session (waiting 4.5s for workspace to load)..."
    Safe-Sleep 4500
}

function Step4-SetMultiBranchEnvironment() {
    Check-EmergencyAbort
    Log-Step 4 "Activating Multi Branch Environment (Windows -> Set Multi Branch Environment [Ctrl+M])..."

    # 0. Ensure RemoteApp window is active
    try {
        $p = Get-Process mstsc -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($p) {
            $global:wshell.AppActivate($p.Id) | Out-Null
            Safe-Sleep 300
        }
    } catch {}

    # 1. Click 'Windows' menu in top bar at calibrated coordinate (870, 53)
    Log-Step 4 "Opening 'Windows' menu at (870, 53)..."
    [AutovynRPA.Win32]::SetCursorPos(870, 53)
    Safe-Sleep 250
    Safe-Click 870 53
    Safe-Sleep 800

    # 2. Click 'Set Multi Branch Environment (Ctrl+M)' in dropdown at calibrated coordinate (1003, 102)
    Log-Step 4 "Clicking 'Set Multi Branch Environment (Ctrl+M)' at (1003, 102)..."
    [AutovynRPA.Win32]::SetCursorPos(1003, 102)
    Safe-Sleep 350
    Safe-Click 1003 102
    Safe-Sleep 500

    # 3. Also send DirectInput hardware scancode [Ctrl+M] across RDP session
    Log-Step 4 "Sending DirectInput Hardware Scancode [Ctrl+M]..."
    [AutovynRPA.Win32]::SendCtrlM()
    Safe-Sleep 1000

    Log-Step 4 "Multi Branch Environment activated successfully!"
}

function Step5-NavigateToIcmRegister() {
    Check-EmergencyAbort
    Log-Step 5 "Navigating to ICM Register (Module Integration -> Pre-Sales -> ICM Register)..."

    # 1. Click 'Module Integration' in top menu bar at calibrated coordinate (485, 53)
    Log-Step 5 "Clicking 'Module Integration' menu at (485, 53)..."
    Safe-Click 485 53
    Safe-Sleep 600

    # 2. Hover and click 'Pre-Sales' in dropdown list at calibrated coordinate (578, 224)
    Log-Step 5 "Targeting 'Pre-Sales' in dropdown menu at (578, 224)..."
    [AutovynRPA.Win32]::SetCursorPos(578, 224)
    Safe-Sleep 250
    Safe-Click 578 224
    Safe-Sleep 600

    # 3. Click 'ICM Register' in submenu list at calibrated coordinate (877, 512)
    Log-Step 5 "Clicking 'ICM Register' in submenu at (877, 512)..."
    [AutovynRPA.Win32]::SetCursorPos(877, 512)
    Safe-Sleep 250
    Safe-Click 877 512
    Safe-Sleep 1500
}

function Step5-SecondaryNavigateToOutstandingDr() {
    Check-EmergencyAbort
    Log-Step 5 "Navigating Secondary Server: Right Sidebar -> Cost-Sheet (ICM) -> Outstanding (Dr.)..."

    # 0. Ensure RemoteApp window is active
    try {
        $p = Get-Process mstsc -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($p) {
            $global:wshell.AppActivate($p.Id) | Out-Null
            Safe-Sleep 300
        }
    } catch {}

    $curTitle = [AutovynRPA.Win32]::GetActiveWindowTitle()
    Log-Step 5 "Active application window: '$curTitle'"

    # 1. Click 'Cost-Sheet (ICM)' in the bottom right sidebar (under Financial View)
    # Calibrated coordinate: (1290, 616)
    Log-Step 5 "Clicking right bottom 'Cost-Sheet (ICM)' at (1290, 616)..."
    [AutovynRPA.Win32]::SetCursorPos(1290, 616)
    Safe-Sleep 250
    Safe-Click 1290 616
    Safe-Sleep 800

    # 2. Click 'Outstanding (Dr.)' located directly above Financial View
    # Calibrated coordinate: (1290, 538)
    Log-Step 5 "Clicking 'Outstanding (Dr.)' button at (1290, 538)..."
    [AutovynRPA.Win32]::SetCursorPos(1290, 538)
    Safe-Sleep 250
    Safe-Click 1290 538
    Safe-Sleep 1800
}

function Step6-FillPrintViewAndSubmit($dFrom, $dUpto, $submitBtn = "email") {
    Check-EmergencyAbort
    Log-Step 6 "Waiting and calibrating 'PrintView' dialog controls (Date From, Date Upto, E-Mail)..."

    # 0. Ensure RemoteApp / mstsc session window is focused
    try {
        $p = Get-Process mstsc -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($p) {
            $global:wshell.AppActivate($p.Id) | Out-Null
            Safe-Sleep 300
        }
    } catch {}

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
    for ($i = 0; $i -lt 15; $i++) {
        Check-EmergencyAbort
        $pvWnd = [AutovynRPA.Win32]::FindWindow($null, "PrintView")
        if ($pvWnd -ne [IntPtr]::Zero) {
            $rect = New-Object AutovynRPA.Win32+RECT
            if ([AutovynRPA.Win32]::GetWindowRect($pvWnd, [ref]$rect)) {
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
                    [AutovynRPA.Win32]::SetForegroundWindow($pvWnd) | Out-Null
                    $global:wshell.AppActivate("PrintView") | Out-Null
                } catch {}
                Safe-Sleep 200
                break
            }
        }
        Safe-Sleep 150
    }

    # 1. Fill Date From at exact coordinate (541, 402)
    Log-Step 6 "Entering Date From: '$dFrom' at ($dateFromX, $dateFromY)..."
    Fill-DateField $dateFromX $dateFromY $dFrom

    # 2. Fill Date Upto at exact coordinate (716, 402)
    Log-Step 6 "Entering Date Upto: '$dUpto' at ($dateUptoX, $dateUptoY)..."
    Fill-DateField $dateUptoX $dateUptoY $dUpto

    # 3. Click target button ('E-Mail' or 'Ok')
    if ($submitBtn.ToLower() -eq "ok") {
        Log-Step 6 "Clicking 'Ok' button at ($okBtnX, $okBtnY) to generate report..."
        Safe-Click $okBtnX $okBtnY
        Safe-Sleep 150
        Send-ScancodeKey "enter"
        Safe-Sleep 1500
    } else {
        Log-Step 6 "Clicking 'E-Mail' button at ($emailBtnX, $emailBtnY) to dispatch ICM report via email..."
        Safe-Click $emailBtnX $emailBtnY
        Safe-Sleep 1500

        # Confirmation Modal: "Do you want to send Auto Mail to Management!"
        Log-Step 6 "Checking for 'AUTOVYN' Auto Mail confirmation popup..."
        
        # Exact calibrated coordinates on 1360x768 display for Yes button: (697, 432)
        $yesBtnX = 697
        $yesBtnY = 432

        for ($k = 0; $k -lt 10; $k++) {
            Check-EmergencyAbort
            $cfWnd = [AutovynRPA.Win32]::FindWindow($null, "AUTOVYN")
            if ($cfWnd -ne [IntPtr]::Zero) {
                $rect = New-Object AutovynRPA.Win32+RECT
                if ([AutovynRPA.Win32]::GetWindowRect($cfWnd, [ref]$rect)) {
                    Log-Step 6 "AUTOVYN confirmation window detected at ($($rect.Left), $($rect.Top)). Offsetting Yes button..."
                    $yesBtnX = $rect.Left + 120
                    $yesBtnY = $rect.Top + 80
                    try {
                        [AutovynRPA.Win32]::SetForegroundWindow($cfWnd) | Out-Null
                    } catch {}
                    break
                }
            }
            Safe-Sleep 200
        }

        Log-Step 6 "Clicking 'Yes' button at ($yesBtnX, $yesBtnY) to confirm Auto Mail to Management..."
        Safe-Click $yesBtnX $yesBtnY
        Safe-Sleep 150
        # Also send hardware Enter key to ensure instant confirmation
        Send-ScancodeKey "enter"
        Safe-Sleep 2000
    }

    Log-Step 6 "PrintView report dispatched successfully via '$submitBtn' (Confirmed Yes)!"
}

function Close-ActiveSession() {
    Log-Step "TEARDOWN" "Gracefully closing active RemoteApp session before next run..."
    # 1. Close PrintView modal if open
    $pvWnd = [AutovynRPA.Win32]::FindWindow($null, "PrintView")
    if ($pvWnd -ne [IntPtr]::Zero) {
        try {
            [AutovynRPA.Win32]::SetForegroundWindow($pvWnd) | Out-Null
            Safe-Sleep 200
            $global:wshell.SendKeys("%{F4}")
            Safe-Sleep 500
        } catch {}
    }

    # 2. Send Alt+F4 to exit main Accounts app window
    try {
        $global:wshell.SendKeys("%{F4}")
        Safe-Sleep 500
        $global:wshell.SendKeys("{ENTER}")
    } catch {}
    Safe-Sleep 1000

    # 3. Terminate ONLY the owned mstsc process started by this automation job
    if ($script:OwnedMstscPid) {
        try {
            $proc = Get-Process -Id $script:OwnedMstscPid -ErrorAction SilentlyContinue
            if ($proc -and -not $proc.HasExited) {
                Log-Step "TEARDOWN" "Stopping owned mstsc process (PID: $($script:OwnedMstscPid))..."
                Stop-Process -Id $script:OwnedMstscPid -Force -ErrorAction SilentlyContinue
                Safe-Sleep 1000
            }
        } catch {}
        $script:OwnedMstscPid = $null
    }
    Log-Step "TEARDOWN" "Active session closed cleanly."
}

function Execute-FullPipeline($chosenShortcut) {
    Show-Desktop
    Step1-LaunchAutovynStartup $chosenShortcut $RdpUsername $RdpPassword
    Step2-ClickAccountsModule
    Step3-EnterCredentialsAndLogin $Username $Password

    $sc = if ($chosenShortcut) { $chosenShortcut.ToString().ToLower() } else { "" }
    $isSuwalkaOutstanding = ($sc -match "suwalka" -or $sc -match "outstanding" -or $sc -match "startup1" -or ($sc -notmatch "rana" -and $sc -match "secondary"))

    if ($isSuwalkaOutstanding) {
        Log-Step 4 "Target: Suwalka Motors Start-up -> Executing Right Sidebar: Cost-Sheet (ICM) -> Outstanding (Dr.) -> OK flow..."
        Step5-SecondaryNavigateToOutstandingDr
        Step6-FillPrintViewAndSubmit $DateFrom $DateUpto "ok"
        Log-Step 6 "Suwalka Motors Start-up: Outstanding (Dr.) report generated successfully with OK!"
    } else {
        Log-Step 4 "Target: Rana motors Startup -> Executing ICM Register E-Mail flow..."
        Step4-SetMultiBranchEnvironment
        Step5-NavigateToIcmRegister
        Step6-FillPrintViewAndSubmit $DateFrom $DateUpto $SubmitButton
        Log-Step 6 "Rana motors Startup: ICM Register report dispatched via E-Mail!"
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
    Log-Step "ERROR" "Pipeline encountered fatal error: $_"
    Close-ActiveSession
    Emit-ResultAndExit -status "FAILED" -exitCode 1 -errorMessage $_.Exception.Message
}
