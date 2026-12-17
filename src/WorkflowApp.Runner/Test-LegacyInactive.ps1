$ErrorActionPreference = 'Stop'

$legacy = Get-ScheduledTask | Where-Object TaskName -eq 'XSoft-Workflow-Coordinator'
if ($legacy | Where-Object State -ne 'Disabled') { exit 1 }

$runtime = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.codex-tools/workflow/local-coordinator'
$legacyScript = Join-Path $runtime 'coordinator.mjs'
$legacyProcess = Get-CimInstance -ClassName Win32_Process -Filter "Name='node.exe'" | Where-Object {
    $_.CommandLine -and $_.CommandLine.Replace('/', '\').IndexOf($legacyScript, [StringComparison]::OrdinalIgnoreCase) -ge 0
}
if ($legacyProcess) { exit 1 }

[Console]::WriteLine('WORKFLOWAPP_EXCLUSIVE')
