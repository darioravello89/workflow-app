[CmdletBinding()]
param([Parameter(Mandatory)][string]$RequestPath, [switch]$ProbeOnly)

$ErrorActionPreference = 'Stop'
$request = Get-Content -LiteralPath $RequestPath -Raw | ConvertFrom-Json
$idPattern = '^[A-Za-z0-9_-]{10,100}$'
if ($request.profile -cne 'Dario' -or $request.account -cne 'darioravello@gmail.com' -or
    $request.profileDirectoryName -cnotmatch '^(Default|Profile [0-9]{1,4})$' -or
    $request.fileId -cnotmatch $idPattern -or $request.folderId -cnotmatch $idPattern -or
    $request.fileName -cnotmatch '^(2\.02\.[0-9]{3}(-lts)?\.jar|XGestion2_Installer\.exe)$' -or
    $request.nonce -cnotmatch '^[0-9a-f-]{36}$' -or
    $request.expectedSha256 -cnotmatch '^[0-9a-f]{64}$' -or
    $request.sizeBytes -lt 1) { throw 'LIVE_DRIVE_CHROME_SCOPE' }
$stateDir = [IO.Path]::GetDirectoryName($RequestPath)
if ([IO.Path]::GetDirectoryName($request.readyPath) -ne $stateDir -or
    [IO.Path]::GetDirectoryName($request.approvalPath) -ne $stateDir -or
    [IO.Path]::GetFileName($request.readyPath) -cne "$($request.nonce)-ready.json" -or
    [IO.Path]::GetFileName($request.approvalPath) -cne 'approval.json') {
    throw 'LIVE_DRIVE_CHROME_SCOPE'
}
$chrome = Get-Item -LiteralPath $request.chromeExecutable
$source = Get-Item -LiteralPath $request.path
if ($chrome.Name -ine 'chrome.exe' -or $chrome.PSIsContainer -or $source.PSIsContainer -or
    $source.Name -cne $request.fileName -or $source.Length -ne $request.sizeBytes -or
    ($source.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'LIVE_DRIVE_CHROME_ARTIFACT' }

Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase,System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class WorkflowDriveWindows {
    [StructLayout(LayoutKind.Sequential)]
    public struct Point {
        public int X, Y;
        public Point(int x, int y) { X = x; Y = y; }
    }
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hwnd, uint command);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(Point p);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr where, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr first, IntPtr second);
    [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr hwnd, int id);
    [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr hwnd);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr hwnd, System.Text.StringBuilder name, int max);
    private delegate bool EnumChild(IntPtr hwnd, IntPtr data);
    [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr hwnd, EnumChild callback, IntPtr data);
    [DllImport("user32.dll", EntryPoint="SendMessageTimeoutW", CharSet=CharSet.Unicode)]
    private static extern IntPtr MessageRead(IntPtr hwnd, uint message, UIntPtr arg, System.Text.StringBuilder text,
        uint flags, uint timeoutMs, out UIntPtr result);
    [DllImport("user32.dll", EntryPoint="SendMessageTimeoutW", CharSet=CharSet.Unicode)]
    private static extern IntPtr MessageWrite(IntPtr hwnd, uint message, UIntPtr arg, string text,
        uint flags, uint timeoutMs, out UIntPtr result);
    public static string WindowClass(IntPtr hwnd) {
        var name = new System.Text.StringBuilder(64);
        GetClassName(hwnd, name, name.Capacity);
        return name.ToString();
    }
    public static IntPtr FileNameEdit(IntPtr dialog) {
        var exact = new System.Collections.Generic.List<IntPtr>();
        EnumChildWindows(dialog, (item, data) => {
            if (GetDlgCtrlID(item) == 1148 && WindowClass(item) == "Edit" &&
                IsWindowVisible(item) && IsWindowEnabled(item)) exact.Add(item);
            return true;
        }, IntPtr.Zero);
        return exact.Count == 1 ? exact[0] : IntPtr.Zero;
    }
    public static string ControlText(IntPtr hwnd) {
        var text = new System.Text.StringBuilder(32768);
        UIntPtr count;
        return MessageRead(hwnd, 0x000D, (UIntPtr)text.Capacity, text, 0x0002, 3000, out count) == IntPtr.Zero
            ? null : text.ToString();
    }
    public static bool SetControlText(IntPtr hwnd, string text) {
        UIntPtr accepted;
        return MessageWrite(hwnd, 0x000C, UIntPtr.Zero, text, 0x0002, 3000, out accepted) != IntPtr.Zero
            && accepted != UIntPtr.Zero;
    }
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);
    [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
}
'@

$root = [Windows.Automation.AutomationElement]::RootElement
$condition = [Windows.Automation.Condition]::TrueCondition
$children = [Windows.Automation.TreeScope]::Children
$descendants = [Windows.Automation.TreeScope]::Descendants
$windowHandle = [IntPtr]::Zero
$chooser = $null
$submitted = $false
$recordPath = Join-Path $stateDir "$($request.nonce)-status.txt"
$folderUrl = "https://drive.google.com/drive/u/0/folders/$($request.folderId)"
$folderPattern = '^(https://)?drive\.google\.com/drive/u/0/folders/' + [regex]::Escape($request.folderId) + '/?([?#].*)?$'
$accountPattern = '^(Cuenta de Google|Google Account):[^\r\n]*\(darioravello@gmail\.com\)(?:,.*)?$'
$rowPattern = '^' + [regex]::Escape($request.fileName) + '(\s|$)'

function Names($Element) {
    foreach ($name in $Element.Current.Name, $Element.Current.HelpText) {
        if (![string]::IsNullOrWhiteSpace($name)) { $name.Trim() }
    }
}

function Elements($Element, [string]$Type) {
    if (!$Element) { return }
    $filter = if ($Type) {
        New-Object Windows.Automation.PropertyCondition(
            [Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::$Type)
    } else { $condition }
    $Element.FindAll($descendants, $filter)
}

function Find-One($Element, [string]$Pattern, [string]$Type) {
    $found = @(Elements $Element $Type | Where-Object {
        $_.Current.IsEnabled -and !( $_.Current.IsOffscreen ) -and @(Names $_ | Where-Object { $_ -imatch $Pattern }).Count -gt 0
    })
    if ($found.Count -eq 1) { return $found[0] }
}

function Wait-For([scriptblock]$Probe, [int]$Seconds, [string]$Stage) {
    [IO.File]::WriteAllText($recordPath, $Stage)
    $until = [DateTime]::UtcNow.AddSeconds($Seconds)
    do {
        try { $result = & $Probe; if ($result) { return $result } }
        catch [Windows.Automation.ElementNotAvailableException] {}
        Start-Sleep -Milliseconds 300
    } while ([DateTime]::UtcNow -lt $until)
    throw "LIVE_DRIVE_CHROME_${Stage}"
}

function Chrome-Window {
    [Windows.Automation.AutomationElement]::FromHandle($windowHandle)
}

function Folder-IsCurrent($Element) {
    foreach ($address in @(Elements $Element 'Edit' | Where-Object {
        $_.Current.Name -match 'Address and search bar|Barra de direcciones'
    })) {
        $value = $null
        if ($address.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern, [ref]$value) -and
            $value.Current.Value -cmatch $folderPattern) { return $true }
    }
    return $false
}

function Test-ControlWithin($Element, $Container) {
    $walker = [Windows.Automation.TreeWalker]::ControlViewWalker
    $expected = $Container.GetRuntimeId() -join ','
    for ($depth = 0; $depth -lt 14 -and $Element; $depth++) {
        if (($Element.GetRuntimeId() -join ',') -ceq $expected) { return $true }
        $Element = $walker.GetParent($Element)
    }
    return $false
}

function Click-Safe($Element, [IntPtr]$Owner, [switch]$Physical, [switch]$Right) {
    if (!$Element -or !$Element.Current.IsEnabled -or $Element.Current.IsOffscreen) {
        throw 'LIVE_DRIVE_CHROME_CONTROL'
    }
    $invoke = $null
    if (!$Physical -and $Element.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$invoke)) {
        $invoke.Invoke()
        return
    }
    [void][WorkflowDriveWindows]::SetForegroundWindow($Owner)
    $raised = $false
    if ([WorkflowDriveWindows]::GetForegroundWindow() -ne $Owner) {
        $raised = [WorkflowDriveWindows]::SetWindowPos($Owner, [IntPtr](-1), 0, 0, 0, 0, 0x0013)
        Start-Sleep -Milliseconds 120
    }
    try {
        $point = New-Object Windows.Point
        if (!$Element.TryGetClickablePoint([ref]$point)) {
            $rect = $Element.Current.BoundingRectangle
            if ($rect.IsEmpty -or $rect.Width -lt 2 -or $rect.Height -lt 2) { throw 'LIVE_DRIVE_CHROME_STALE_CONTROL' }
            $point = New-Object Windows.Point(($rect.X + $rect.Width / 2), ($rect.Y + $rect.Height / 2))
        }
        $hit = New-Object WorkflowDriveWindows+Point([int]$point.X, [int]$point.Y)
        if ([WorkflowDriveWindows]::GetAncestor([WorkflowDriveWindows]::WindowFromPoint($hit), 2) -ne $Owner) {
            throw 'LIVE_DRIVE_CHROME_FOREGROUND'
        }
        $hover = [Windows.Automation.AutomationElement]::FromPoint($point)
        if (!(Test-ControlWithin $hover $Element)) { throw 'LIVE_DRIVE_CHROME_STALE_CONTROL' }
        if (![WorkflowDriveWindows]::SetCursorPos($hit.X, $hit.Y)) { throw 'LIVE_DRIVE_CHROME_FOREGROUND' }
        $down = if ($Right) { 0x0008 } else { 0x0002 }
        $up = if ($Right) { 0x0010 } else { 0x0004 }
        [WorkflowDriveWindows]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
        [WorkflowDriveWindows]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
    } finally {
        if ($raised) { [void][WorkflowDriveWindows]::SetWindowPos($Owner, [IntPtr](-2), 0, 0, 0, 0, 0x0013) }
    }
}

function Find-Row {
    $window = Chrome-Window
    $rows = @(Elements $window 'DataItem' | Where-Object {
        @(Names $_ | Where-Object { $_ -imatch $rowPattern -and $_ -imatch 'acciones|actions' }).Count
    })
    if ($rows.Count -eq 1) { return $rows[0] }
    $labelPattern = '^' + [regex]::Escape($request.fileName) + '$'
    $texts = @(Elements $window 'Text' | Where-Object { $_.Current.Name -cmatch $labelPattern })
    if ($texts.Count -eq 1) {
        $walker = [Windows.Automation.TreeWalker]::ControlViewWalker
        $parent = $walker.GetParent($texts[0])
        for ($i = 0; $i -lt 7 -and $parent; $i++) {
            if ((Names $parent | Where-Object { $_ -imatch $rowPattern -and $_ -match 'acciones|actions' })) { return $parent }
            $parent = $walker.GetParent($parent)
        }
    }
}

function Reveal-Row($Element) {
    if (!$Element.Current.IsOffscreen) { return }
    $scroll = $null
    if ($Element.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern, [ref]$scroll)) {
        $scroll.ScrollIntoView()
    } else {
        $Element.SetFocus()
    }
    Start-Sleep -Milliseconds 350
    for ($page = 0; $page -lt 8; $page++) {
        $row = Find-Row
        if ($row -and !$row.Current.IsOffscreen) { return }
        [void][WorkflowDriveWindows]::SetForegroundWindow($windowHandle)
        if ([WorkflowDriveWindows]::GetForegroundWindow() -ne $windowHandle -or !(Folder-IsCurrent (Chrome-Window))) {
            throw 'LIVE_DRIVE_CHROME_FOREGROUND'
        }
        [Windows.Forms.SendKeys]::SendWait('{PGDN}')
        Start-Sleep -Milliseconds 400
    }
}

function Exact-FileOnClipboard([switch]$FromMenu) {
    if ($FromMenu) {
        $sharing = Wait-For { Find-One (Chrome-Window) '^(Compartir|Share)$' 'MenuItem' } 5 'SHARING_MENU'
        Click-Safe $sharing $windowHandle -Physical
        $selected = Wait-For { Find-One (Chrome-Window) '^(Copiar enlace|Copy link)(\b|$)' 'MenuItem' } 5 'COPY_ACTION'
    } else {
        $selected = Wait-For { Find-One (Chrome-Window) '^(Copiar enlace|Copy link)(\b|$)' 'Button' } 4 'COPY_CONTROL'
    }
    $prior = [Windows.Forms.Clipboard]::GetDataObject()
    $sequence = [WorkflowDriveWindows]::GetClipboardSequenceNumber()
    $copied = $null
    try {
        Click-Safe $selected $windowHandle
        $text = Wait-For {
            if ([WorkflowDriveWindows]::GetClipboardSequenceNumber() -ne $sequence -and
                [Windows.Forms.Clipboard]::ContainsText()) { [Windows.Forms.Clipboard]::GetText() }
        } 5 'COPY_LINK'
        $copied = [WorkflowDriveWindows]::GetClipboardSequenceNumber()
        $exact = '^https://drive\.google\.com/file/d/' + [regex]::Escape($request.fileId) + '(?:/view)?(?:[?#].*)?$'
        if ($text.Trim() -cnotmatch $exact) { throw 'LIVE_DRIVE_CHROME_WRONG_FILE' }
    } finally {
        if ($null -ne $copied -and [WorkflowDriveWindows]::GetClipboardSequenceNumber() -eq $copied) {
            if ($prior) { [Windows.Forms.Clipboard]::SetDataObject($prior, $true) }
            else { [Windows.Forms.Clipboard]::Clear() }
        }
    }
}

function File-Cell($Row) {
    $labels = @(Elements $Row 'DataItem' | Where-Object {
        $_.Current.Name -cmatch $rowPattern -and $_.Current.Name -notmatch 'acciones|actions' -and
        !$_.Current.IsOffscreen
    })
    if ($labels.Count -eq 1) { return $labels[0] }
    return $Row
}

function Select-FileRow($Row) {
    Click-Safe (File-Cell $Row) $windowHandle -Physical
}

function Find-Chooser {
    $matches = @($root.FindAll($children, $condition) | Where-Object {
        $candidate = [IntPtr]$_.Current.NativeWindowHandle
        $_.Current.ClassName -eq '#32770' -and $candidate -ne [IntPtr]::Zero -and
        !($_.Current.IsOffscreen) -and
        ([WorkflowDriveWindows]::GetWindow($candidate, 4) -eq $windowHandle -or
            [WorkflowDriveWindows]::GetAncestor($candidate, 3) -eq $windowHandle)
    })
    if ($matches.Count -eq 1) { return $matches[0] }
    if (!$matches.Count) {
        $childrenOfBrowser = @(Elements (Chrome-Window) 'Window' | Where-Object {
            $_.Current.ClassName -eq '#32770' -and $_.Current.NativeWindowHandle -ne 0 -and !$_.Current.IsOffscreen
        })
        if ($childrenOfBrowser.Count -eq 1) { return $childrenOfBrowser[0] }
    }
}

function Invoke-RowActionsShortcut($Row) {
    if (!(Names $Row | Where-Object { $_ -imatch '(M.s acciones|More actions)\s*\(Alt\s*\+\s*A\)' })) {
        return $false
    }
    [void][WorkflowDriveWindows]::SetForegroundWindow($windowHandle)
    if ([WorkflowDriveWindows]::GetForegroundWindow() -ne $windowHandle -or !(Folder-IsCurrent (Chrome-Window))) {
        return $false
    }
    $focused = [Windows.Automation.AutomationElement]::FocusedElement
    if (!(Test-ControlWithin $focused $Row)) {
        if ($Row.Current.IsKeyboardFocusable) {
            try { $Row.SetFocus() }
            catch [InvalidOperationException] { return $false }
            catch [Windows.Automation.ElementNotAvailableException] { return $false }
        } else {
            Select-FileRow $Row
        }
        $focused = [Windows.Automation.AutomationElement]::FocusedElement
    }
    if (!(Test-ControlWithin $focused $Row) -or [WorkflowDriveWindows]::GetForegroundWindow() -ne $windowHandle -or
        !(Folder-IsCurrent (Chrome-Window))) {
        return $false
    }
    [Windows.Forms.SendKeys]::SendWait('%a')
    return $true
}

function Open-FileMenu {
    $findFileInfo = { Find-One (Chrome-Window) '^(Informaci.n del archivo|File information)(\b|$)' 'MenuItem' }
    $expandedMenu = & $findFileInfo
    if ($expandedMenu) { return $expandedMenu }
    $row = Find-Row
    if (!$row -or $row.Current.IsOffscreen) { throw 'LIVE_DRIVE_CHROME_FILE_MENU' }
    if (!(Folder-IsCurrent (Chrome-Window))) { throw 'LIVE_DRIVE_CHROME_FILE_MENU' }
    if (Invoke-RowActionsShortcut $row) {
        try { return (Wait-For $findFileInfo 2 'FILE_INFO') }
        catch {
            if ($_.Exception.Message -cne 'LIVE_DRIVE_CHROME_FILE_INFO') { throw }
        }
        $expandedMenu = & $findFileInfo
        if ($expandedMenu) { return $expandedMenu }
        $row = Find-Row
        if (!$row -or $row.Current.IsOffscreen -or !(Folder-IsCurrent (Chrome-Window))) {
            throw 'LIVE_DRIVE_CHROME_FILE_MENU'
        }
    }
    $actions = Find-One $row '^(M.s acciones|More actions)(?:\s*\(Alt\s*\+\s*A\))?$' 'Button'
    if ($actions) {
        Click-Safe $actions $windowHandle
    } else {
        Click-Safe (File-Cell $row) $windowHandle -Physical -Right
    }
    Wait-For $findFileInfo 5 'FILE_INFO'
}

try {
    $previousWindows = @($root.FindAll($children, $condition) | ForEach-Object { $_.Current.NativeWindowHandle })
    $arguments = @(
        '--profile-directory="' + $request.profileDirectoryName + '"',
        '--user-data-dir="' + $request.userDataDir + '"',
        '--new-window', '--force-renderer-accessibility', '"' + $folderUrl + '"'
    )
    Start-Process -FilePath $chrome.FullName -ArgumentList $arguments -WindowStyle Hidden
    $handle = Wait-For {
        $found = @($root.FindAll($children, $condition) | Where-Object {
            $_.Current.ClassName -eq 'Chrome_WidgetWin_1' -and
            $_.Current.NativeWindowHandle -notin $previousWindows -and
            [bool](Folder-IsCurrent $_)
        })
        if ($found.Count -eq 1) { [IntPtr]$found[0].Current.NativeWindowHandle }
    } 32 'WINDOW'
    $windowHandle = $handle
    $sizing = (Chrome-Window).GetCurrentPattern([Windows.Automation.WindowPattern]::Pattern)
    if ($sizing.Current.CanMaximize -and $sizing.Current.WindowVisualState -ne [Windows.Automation.WindowVisualState]::Maximized) {
        $sizing.SetWindowVisualState([Windows.Automation.WindowVisualState]::Maximized)
    }
    [void](Wait-For { Find-One (Chrome-Window) $accountPattern 'Button' } 9 'ACCOUNT')
    $item = Wait-For { Find-Row } 12 'FIND_ROW'
    Reveal-Row $item
    for ($attempt = 0; $attempt -lt 3; $attempt++) {
        $visibleRow = Wait-For { $visible = Find-Row; if ($visible -and !$visible.Current.IsOffscreen) { $visible } } 6 'VISIBLE_ROW'
        try {
            Select-FileRow $visibleRow
            try { Exact-FileOnClipboard }
            catch {
                if ($_.Exception.Message -notin @('LIVE_DRIVE_CHROME_COPY_CONTROL', 'LIVE_DRIVE_CHROME_COPY_LINK',
                    'LIVE_DRIVE_CHROME_STALE_CONTROL')) { throw }
                [void](Open-FileMenu)
                Exact-FileOnClipboard -FromMenu
            }
            break
        } catch {
            if ($_.Exception.Message -notin @('LIVE_DRIVE_CHROME_COPY_CONTROL', 'LIVE_DRIVE_CHROME_COPY_LINK',
                'LIVE_DRIVE_CHROME_SHARING_MENU', 'LIVE_DRIVE_CHROME_COPY_ACTION', 'LIVE_DRIVE_CHROME_WRONG_FILE',
                'LIVE_DRIVE_CHROME_STALE_CONTROL') -or $attempt -eq 2) { throw }
        }
    }
    $info = Open-FileMenu
    Click-Safe $info $windowHandle
    $versions = Wait-For { Find-One (Chrome-Window) '^(Gestionar versiones|Administrar versiones|Manage versions)$' 'MenuItem' } 5 'VERSIONS'
    Click-Safe $versions $windowHandle
    $upload = Wait-For { Find-One (Chrome-Window) '^(Subir nueva versi.n|Upload new version)$' 'Button' } 7 'UPLOAD_CONTROL'
    Click-Safe $upload $windowHandle -Physical
    $chooser = Wait-For { Find-Chooser } 12 'CHOOSER'
    $fields = Wait-For {
        $owner = Find-Chooser
        if (!$owner -or $owner.Current.NativeWindowHandle -ne $chooser.Current.NativeWindowHandle) { return }
        $ownerHandle = [IntPtr]$owner.Current.NativeWindowHandle
        $edit = [WorkflowDriveWindows]::FileNameEdit($ownerHandle)
        $open = [WorkflowDriveWindows]::GetDlgItem($ownerHandle, 1)
        if ($edit -ne [IntPtr]::Zero -and $open -ne [IntPtr]::Zero -and
            [WorkflowDriveWindows]::WindowClass($open) -eq 'Button' -and
            [WorkflowDriveWindows]::IsWindowVisible($open) -and [WorkflowDriveWindows]::IsWindowEnabled($open) -and
            ([string][WorkflowDriveWindows]::ControlText($open) -replace '&', '').Trim() -match '^(Abrir|Open)$') {
            [pscustomobject]@{ edit = $edit; open = $open }
        }
    } 12 'CHOOSER_FIELDS'

    # Opening the chooser is read-only. Publish readiness only once its exact
    # browser, file name edit and confirmation control have been validated.
    $ready = @{ nonce = $request.nonce; fileId = $request.fileId; folderId = $request.folderId;
        profile = $request.profile; account = $request.account } | ConvertTo-Json -Compress
    $readyTemp = $request.readyPath + '.tmp'
    [IO.File]::WriteAllText($readyTemp, $ready)
    [IO.File]::Move($readyTemp, $request.readyPath)
    if ($ProbeOnly) { return }
    $approval = Wait-For {
        if (Test-Path -LiteralPath $request.approvalPath -PathType Leaf) {
            try { Get-Content -LiteralPath $request.approvalPath -Raw | ConvertFrom-Json }
            catch [System.ArgumentException] {}
        }
    } 33 'APPROVAL'
    if ($approval.nonce -cne $request.nonce -or $approval.fileId -cne $request.fileId -or
        $approval.folderId -cne $request.folderId -or $approval.fileName -cne $request.fileName -or
        $approval.expectedSha256 -cne $request.expectedSha256 -or !(Folder-IsCurrent (Chrome-Window))) {
        throw 'LIVE_DRIVE_CHROME_SCOPE'
    }
    $readLock = [IO.File]::Open($source.FullName, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    try {
        if ($readLock.Length -ne $request.sizeBytes) { throw 'LIVE_DRIVE_CHROME_ARTIFACT' }
        $ownedChooser = Find-Chooser
        if (!$ownedChooser -or $ownedChooser.Current.NativeWindowHandle -ne $chooser.Current.NativeWindowHandle) {
            throw 'LIVE_DRIVE_CHROME_CHOOSER'
        }
        $ownerHandle = [IntPtr]$ownedChooser.Current.NativeWindowHandle
        if ([WorkflowDriveWindows]::FileNameEdit($ownerHandle) -ne $fields.edit -or
            [WorkflowDriveWindows]::GetDlgItem($ownerHandle, 1) -ne $fields.open -or
            ![WorkflowDriveWindows]::SetControlText($fields.edit, $source.FullName) -or
            [WorkflowDriveWindows]::ControlText($fields.edit) -cne $source.FullName) {
            throw 'LIVE_DRIVE_CHROME_CHOOSER'
        }
        if (![WorkflowDriveWindows]::PostMessage($ownerHandle, 0x0111, [IntPtr]1, $fields.open)) {
            throw 'LIVE_DRIVE_CHROME_CHOOSER'
        }
        $submitted = $true
        [IO.File]::WriteAllText($recordPath, 'SUBMITTED')
    } finally { $readLock.Dispose() }
} finally {
    if ($chooser -and !$submitted) {
        try {
            [void][WorkflowDriveWindows]::PostMessage([IntPtr]$chooser.Current.NativeWindowHandle, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
            Start-Sleep -Milliseconds 250
        } catch {}
    }
    if ($windowHandle -ne [IntPtr]::Zero -and !$submitted) {
        try {
            $pattern = (Chrome-Window).GetCurrentPattern([Windows.Automation.WindowPattern]::Pattern)
            $pattern.Close()
        } catch {}
    }
}
