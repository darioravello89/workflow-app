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
        ($alreadyOpen -or $clicks.Count)) { return 'file-information' }
}
function Wait-For([scriptblock]$probe, [int]$seconds, [string]$stage) { & $probe }

$row = @{ Current = @{ IsOffscreen = $false } }
$windowHandle = 42
$onTargetFolder = $true
$alreadyOpen = $false
$shortcutAvailable = $false
$clicks = [System.Collections.Generic.List[string]]::new()
$result = @(foreach ($label in @('Más acciones (Alt + A)', 'More actions (Alt + A)', 'Propiedad de yo')) {
    $clicks.Clear()
    $menu = Open-FileMenu
    [pscustomobject]@{ menu = $menu; clicks = @($clicks.ToArray()) }
})
$shortcutAvailable = $true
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

test('opens the expected Drive row menu by shortcut, actions button or context menu',
  { skip: process.platform !== 'win32' }, () => {
    const result = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(harness, 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true,
      env: { ...process.env, WORKFLOW_DRIVE_MENU_SCRIPT: menuScript } });
    assert.deepEqual(JSON.parse(result), [
      { menu: 'file-information', clicks: ['row-actions/False/False'] },
      { menu: 'file-information', clicks: ['row-actions/False/False'] },
      { menu: 'file-information', clicks: ['file-name/True/True'] },
      { menu: 'file-information', clicks: ['selected-row/Alt+A'] },
      { menu: 'file-information', clicks: [] },
    ]);
  });
