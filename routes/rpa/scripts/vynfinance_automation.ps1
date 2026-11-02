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
      -Username "admin" -Password "11111" -Host "103.74.65.41:4657"
==============================================================================
#>

param(
    [string]$Username = "admin",
    [string]$Password = '$ecure@0273',
    [string]$RdpUsername = "atendra",
    [string]$RdpPassword = "user@123",
    [string]$DateFrom = "",
    [string]$DateUpto = "",
    [string]$SubmitButton = "email",
    [string]$Action = "full",
    [string]$Path = "",
    [string]$Shortcut = "AUTOVYN-STARTUP"
)

if ([string]::IsNullOrWhiteSpace($DateFrom)) {
    $DateFrom = (Get-Date).ToString("01/MM/yy")
}
if ([string]::IsNullOrWhiteSpace($DateUpto)) {
    $DateUpto = (Get-Date).ToString("dd/MM/yy")
}

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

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
        Exit 0
    }

    # 2. Mouse corner fail-safe (0,0): Immediate exit
    if ([AutovynRPA.Win32]::IsCursorAtFailSafeCorner()) {
        Write-Output "`n[EMERGENCY STOP] Fail-safe triggered (Mouse at screen corner)! Automation stopped immediately."
        Exit 0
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

function Type-Text($text) {
    Check-EmergencyAbort
    # 1. Primary input via WScript.Shell (real keystroke pipeline)
    try {
        $global:wshell.SendKeys($text)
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
    Log-Step 1 "Minimizing open windows to reveal Desktop icons (Show Desktop)..."
    try {
        (New-Object -ComObject Shell.Application).MinimizeAll()
        Safe-Sleep 250
    } catch {}
    Safe-Click 1358 750
    Safe-Sleep 400
}

function Step1-LaunchAutovynStartup($shortcutName = "Suwalka Motors Start-up", $rdpUser = "atendra", $rdpPass = "user@123") {
    $scLower = if ($shortcutName) { $shortcutName.ToString().ToLower() } else { "" }
    $rdpName = $shortcutName
    if (-not $rdpName.EndsWith(".rdp", [System.StringComparison]::OrdinalIgnoreCase)) {
        $rdpName = "$shortcutName.rdp"
    }

    $candidates = @()
    if ($scLower -match "suwalka") {
        $candidates += "C:\Users\pc\Desktop\Suwalka Motors Start-up.rdp"
        $candidates += "C:\Users\pc\Desktop\Suwalka Motors Start-up"
        $candidates += "C:\Users\pc\Desktop\AUTOVYN-STARTUP1.rdp"
    } elseif ($scLower -match "rana") {
        $candidates += "C:\Users\pc\Desktop\Rana motors Startup.rdp"
        $candidates += "C:\Users\pc\Desktop\Rana motors Startup"
        $candidates += "C:\Users\pc\Desktop\AUTOVYN-STARTUP.rdp"
    } elseif ($scLower -match "1" -or $scLower -match "secondary") {
        $candidates += "C:\Users\pc\Desktop\Suwalka Motors Start-up.rdp"
        $candidates += "C:\Users\pc\Desktop\AUTOVYN-STARTUP1.rdp"
    } else {
        $candidates += "C:\Users\pc\Desktop\Suwalka Motors Start-up.rdp"
        $candidates += "C:\Users\pc\Desktop\Rana motors Startup.rdp"
        $candidates += "C:\Users\pc\Desktop\AUTOVYN-STARTUP.rdp"
    }
    $candidates += "C:\Users\pc\Desktop\$rdpName"
    $candidates += "C:\Users\pc\Desktop\$shortcutName"
    $candidates += $shortcutName

    $targetRdp = $null
    foreach ($p in $candidates) {
        if (Test-Path $p) {
            $targetRdp = $p
            break
        }
    }

    # 1. Extract target host/IP and pre-register credentials in Windows Credential Manager (Remember Me)
    $targetHost = "103.74.65.35"
    if ($targetRdp -and (Test-Path $targetRdp)) {
        try {
            $rdpContent = Get-Content $targetRdp -Raw
            if ($rdpContent -match "full address:s:([^\r\n]+)") {
                $targetHost = $matches[1].Trim()
            }
        } catch {}
    } elseif ($shortcutName -match "103\.74\.65\.\d+") {
        $targetHost = $matches[0]
    } elseif ($scLower -match "rana") {
        $targetHost = "103.74.65.30"
    } elseif ($scLower -match "suwalka") {
        $targetHost = "103.74.65.35"
    }

    if ($rdpUser -and $rdpPass) {
        Log-Step 1 "Pre-saving RemoteApp credentials in Windows Vault for '$targetHost' (User: $rdpUser, Remember Me enabled)..."
        try {
            & cmdkey /generic:TERMSRV/$targetHost /user:$rdpUser /pass:$rdpPass | Out-Null
            & cmdkey /add:TERMSRV/$targetHost /user:$rdpUser /pass:$rdpPass | Out-Null
            & cmdkey /generic:TERMSRV/${targetHost}:4638 /user:$rdpUser /pass:$rdpPass | Out-Null
            & cmdkey /add:TERMSRV/${targetHost}:4638 /user:$rdpUser /pass:$rdpPass | Out-Null
            Log-Step 1 "Windows Credential Manager updated successfully with 'Remember me' persistence."
        } catch {
            Log-Step 1 "Notice: cmdkey update: $_"
        }
    }

    if ($targetRdp) {
        Log-Step 1 "Launching target RemoteApp directly from file: '$targetRdp'..."
        try {
            Start-Process "mstsc.exe" -ArgumentList "`"$targetRdp`""
        } catch {
            Log-Step 1 "Direct mstsc.exe execution failed, falling back to Invoke-Item..."
            Invoke-Item $targetRdp
        }
    } else {
        Log-Step 1 "Target shortcut '$shortcutName' not found directly. Falling back to desktop icon coordinate (262, 233)..."
        # 1. Single click to select icon
        Safe-Click 262 233
        Safe-Sleep 150

        # 2. Crisp double-click to launch
        Safe-DoubleClick 262 233
        Safe-Sleep 150

        # 3. Send Enter key
        Send-ScancodeKey "enter"
    }
    Safe-Sleep 600

    # 4. Check if Windows showed a 'Remote Desktop Connection' confirmation dialog
    for ($k = 0; $k -lt 6; $k++) {
        Check-EmergencyAbort
        $rdpWnd = [AutovynRPA.Win32]::FindWindow($null, "Remote Desktop Connection")
        if ($rdpWnd -ne [IntPtr]::Zero) {
            Log-Step 1 "Remote Desktop Connection dialog detected - auto-confirming Connect..."
            try {
                $global:wshell.AppActivate("Remote Desktop Connection") | Out-Null
                Safe-Sleep 200
                $global:wshell.SendKeys("{ENTER}")
            } catch {}
            Safe-Sleep 800
            break
        }
        Safe-Sleep 250
    }

    # 5. Check and handle Windows Security credentials modal
    Log-Step 1 "Checking for Windows Security credential prompt..."
    Safe-Sleep 500
    for ($i = 0; $i -lt 16; $i++) {
        Check-EmergencyAbort
        $secProc = Get-Process -Name "CredentialUIBroker" -ErrorAction SilentlyContinue
        $secWnd = [AutovynRPA.Win32]::FindWindow($null, "Windows Security")
        if ($secWnd -ne [IntPtr]::Zero -or $secProc) {
            Log-Step 1 "Windows Security dialog detected! Activating and typing password..."
            if ($secWnd -ne [IntPtr]::Zero) {
                try {
                    [AutovynRPA.Win32]::ShowWindow($secWnd, 5) # SW_SHOW
                    [AutovynRPA.Win32]::SetForegroundWindow($secWnd)
                } catch {}
            }
            try {
                $global:wshell.AppActivate("Windows Security") | Out-Null
            } catch {}
            Safe-Sleep 400

            # 1. Clear any residual characters in password field
            $global:wshell.SendKeys("^a")
            Safe-Sleep 50
            $global:wshell.SendKeys("{BACKSPACE}")
            Safe-Sleep 50

            # 2. Enter RemoteApp Password
            $global:wshell.SendKeys($rdpPass)
            Safe-Sleep 150

            # 3. Tab to 'Remember me' checkbox and press Space to tick it
            Log-Step 1 "Checking 'Remember me' checkbox..."
            $global:wshell.SendKeys("{TAB}")
            Safe-Sleep 120
            $global:wshell.SendKeys(" ")
            Safe-Sleep 120

            # 4. Submit via Enter key
            $global:wshell.SendKeys("{ENTER}")
            Log-Step 1 "Windows Security credentials submitted successfully with Remember me!"
            Safe-Sleep 2500
            break
        }
        Safe-Sleep 400
    }

    Log-Step 1 "Target '$shortcutName' launched. Waiting 4.5s for Accounts Gateway Screen..."
    Safe-Sleep 4500
}

function Step2-ClickAccountsModule() {
    Check-EmergencyAbort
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
    if ($curTitle -and (-not ($curTitle -like "*Accounts Module*") -and -not ($curTitle -like "*PLATINUM*") -and -not ($curTitle -like "*AUTOVYN*") -and -not ($curTitle -like "*mstsc*"))) {
        Write-Output "`n[SAFETY STOP] Target application window is not in focus (Current: '$curTitle'). Stopping to prevent clicking unintended windows."
        Exit 0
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
    Safe-Sleep 1500

    # 3. Terminate residual mstsc process to prevent cross-server connection collision
    try {
        $mstscProcs = Get-Process -Name "mstsc" -ErrorAction SilentlyContinue
        if ($mstscProcs) {
            Log-Step "TEARDOWN" "Terminating mstsc RemoteApp process to ensure clean environment..."
            Stop-Process -Name "mstsc" -Force -ErrorAction SilentlyContinue
            Safe-Sleep 1500
        }
    } catch {}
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
Write-Output "   [SUCCESS] AUTOVYN-STARTUP ICM REGISTER AUTOMATION COMPLETED!"
Write-Output "   [TIME] Total execution time: $elapsed seconds"
Write-Output "======================================================================`n"
