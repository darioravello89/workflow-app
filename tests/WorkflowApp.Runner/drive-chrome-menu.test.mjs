import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const menuScript = fileURLToPath(new URL('../../src/WorkflowApp.Runner/Invoke-DriveChrome.ps1', import.meta.url));
const harness = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:WORKFLOW_DRIVE_MENU_SCRIPT, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors -join [Environment]::NewLine) }
$definition = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Open-FileMenu' }, $false)
. ([scriptblock]::Create($definition.Extent.Text))

function Chrome-Window { 'window' }
function Find-Row { $row }
function Folder-IsCurrent($window) { return $onTargetFolder -and $window -eq 'window' }
function File-Cell($element) { if ($element -ne $row) { throw 'Wrong file' }; 'file-name' }
function Invoke-RowActionsShortcut($element) {
    if ($element -ne $row) { throw 'Wrong shortcut target' }
    if (!$shortcutAvailable) { return $false }
    $clicks.Add('selected-row/Alt+A')
    return $true
}
function Click-Safe($element, $owner, [switch]$Physical, [switch]$Right) {
    if ($owner -ne 42) { throw 'Wrong owner' }
    $clicks.Add("$element/$($Physical.IsPresent)/$($Right.IsPresent)")
}
function Find-One($element, $pattern, $type) {
    if ($element -eq $row -and $type -eq 'Button' -and $label -match $pattern) { return 'row-actions' }
    if ($element -eq 'window' -and $type -eq 'MenuItem' -and 'Información del archivo' -match $pattern -and
        ($alreadyOpen -or ($shortcutOpens -and $clicks.Contains('selected-row/Alt+A')) -or
            $clicks.Contains('row-actions/False/False') -or $clicks.Contains('file-name/True/True'))) {
        return 'file-information'
    }
}
function Wait-For([scriptblock]$probe, [int]$seconds, [string]$stage) {
    $result = & $probe
    if (!$result) { throw "LIVE_DRIVE_CHROME_$stage" }
    return $result
}

$row = @{ Current = @{ IsOffscreen = $false } }
$windowHandle = 42
$onTargetFolder = $true
$alreadyOpen = $false
$shortcutAvailable = $false
$shortcutOpens = $true
$clicks = [System.Collections.Generic.List[string]]::new()
$result = @(foreach ($label in @('Más acciones (Alt + A)', 'More actions (Alt + A)', 'Propiedad de yo')) {
    $clicks.Clear()
    $menu = Open-FileMenu
    [pscustomobject]@{ menu = $menu; clicks = @($clicks.ToArray()) }
})
$shortcutAvailable = $true
$clicks.Clear()
$result += [pscustomobject]@{ menu = (Open-FileMenu); clicks = @($clicks.ToArray()) }
$shortcutOpens = $false
$label = 'Más acciones (Alt + A)'
$clicks.Clear()
$result += [pscustomobject]@{ menu = (Open-FileMenu); clicks = @($clicks.ToArray()) }
$alreadyOpen = $true
$clicks.Clear()
$result += [pscustomobject]@{ menu = (Open-FileMenu); clicks = @($clicks.ToArray()) }
$alreadyOpen = $false
$onTargetFolder = $false
$clicks.Clear()
try { Open-FileMenu | Out-Null; throw 'Expected folder validation' }
catch { if ($_.Exception.Message -ne 'LIVE_DRIVE_CHROME_FILE_MENU' -or $clicks.Count) { throw } }
$result | ConvertTo-Json -Compress
`;

test('falls back to the expected row actions when the Drive shortcut does not open the menu',
  { skip: process.platform !== 'win32' }, () => {
    const result = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(harness, 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true,
      env: { ...process.env, WORKFLOW_DRIVE_MENU_SCRIPT: menuScript } });
    assert.deepEqual(JSON.parse(result), [
      { menu: 'file-information', clicks: ['row-actions/False/False'] },
      { menu: 'file-information', clicks: ['row-actions/False/False'] },
      { menu: 'file-information', clicks: ['file-name/True/True'] },
      { menu: 'file-information', clicks: ['selected-row/Alt+A'] },
      { menu: 'file-information', clicks: ['selected-row/Alt+A', 'row-actions/False/False'] },
      { menu: 'file-information', clicks: [] },
    ]);
  });

const focusHarness = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
public static class WorkflowDriveWindows {
    public static IntPtr Window;
    public static bool SetForegroundWindow(IntPtr owner) { Window = owner; return true; }
    public static IntPtr GetForegroundWindow() { return Window; }
}
namespace Windows.Automation {
    public class ElementNotAvailableException : Exception {}
    public static class AutomationElement { public static string FocusedElement; }
}
namespace Windows.Forms {
    public static class SendKeys {
        public static string Sent;
        public static void SendWait(string keys) { Sent = keys; }
    }
}
'@
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:WORKFLOW_DRIVE_MENU_SCRIPT, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors -join [Environment]::NewLine) }
$definition = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Invoke-RowActionsShortcut' }, $false)
. ([scriptblock]::Create($definition.Extent.Text))

function Names($element) { if ($element -eq $row) { 'XGestion2_Installer.exe Más acciones (Alt + A)' } }
function Chrome-Window { 'window' }
function Folder-IsCurrent($window) { return $window -eq 'window' }
function Test-ControlWithin($element, $container) { return $element -eq 'selected-cell' -and $container -eq $row }
function Select-FileRow($element) {
    if ($element -ne $row) { throw 'Wrong shortcut target' }
    $script:selected++
    if ($case -eq 'selectable') { [Windows.Automation.AutomationElement]::FocusedElement = 'selected-cell' }
}
$row = @{ Current = @{ IsKeyboardFocusable = $false } }
$windowHandle = [IntPtr]42
$results = @(foreach ($case in @('already-focused', 'selectable', 'still-outside')) {
    $script:selected = 0
    [Windows.Forms.SendKeys]::Sent = $null
    [Windows.Automation.AutomationElement]::FocusedElement = if ($case -eq 'already-focused') { 'selected-cell' } else { 'other-control' }
    $opened = Invoke-RowActionsShortcut $row
    [pscustomobject]@{ opened = $opened; selected = $selected; sent = [Windows.Forms.SendKeys]::Sent }
})
$results | ConvertTo-Json -Compress
`;

test('permits the Drive shortcut only after focus reaches the exact row or one of its cells',
  { skip: process.platform !== 'win32' }, () => {
    const result = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(focusHarness, 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true,
      env: { ...process.env, WORKFLOW_DRIVE_MENU_SCRIPT: menuScript } });
    assert.deepEqual(JSON.parse(result), [
      { opened: true, selected: 0, sent: '%a' },
      { opened: true, selected: 1, sent: '%a' },
      { opened: false, selected: 1, sent: '' },
    ]);
  });
