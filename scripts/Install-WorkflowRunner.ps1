[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [string] $Node
)

$ErrorActionPreference = 'Stop'
$source = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../src/WorkflowApp.Runner')).Path
$nodePath = (Resolve-Path -LiteralPath $Node).Path
if ([IO.Path]::GetFileName($nodePath) -ne 'node.exe' -or (& $nodePath --version) -notmatch '^v24\.') {
    throw 'El ejecutor requiere Node 24 en Windows.'
}

$local = [Environment]::GetFolderPath('LocalApplicationData')
$destination = Join-Path $local 'Programs/WorkflowApp/Runner'
$config = Join-Path $local 'WorkflowApp/live/executor.json'
if (!(Test-Path -LiteralPath $config -PathType Leaf)) { throw 'Falta la configuración privada del ejecutor.' }
$powerShell = Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'
if ((& $powerShell -NoProfile -NonInteractive -File (Join-Path $source 'Test-LegacyInactive.ps1')) -ne 'WORKFLOWAPP_EXCLUSIVE') {
    throw 'El supervisor anterior todavía puede ejecutar tareas.'
}

$taskName = 'XSoft-WorkflowApp-Runner'
$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($task -and $task.State -eq 'Running') { throw 'Detené la instancia de Workflow App en un punto seguro antes de actualizar su ejecutor.' }
foreach ($folder in (Split-Path -Parent $destination), $destination) {
    if ((Test-Path -LiteralPath $folder) -and
        ((Get-Item -LiteralPath $folder).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'La carpeta de instalación del ejecutor apunta a otro destino.'
    }
}

New-Item -ItemType Directory -Path $destination -Force | Out-Null
$runtime = @('live.mjs', 'live-executor.mjs', 'live-exited-qa-guide.mjs', 'live-journal.mjs', 'live-adoption.mjs', 'live-local-repair.mjs', 'live-trello.mjs', 'live-qa-pdf.mjs',
    'live-worker.mjs', 'live-approvals.mjs', 'live-decision-plans.mjs', 'live-delivery.mjs', 'live-runtime-jar.mjs', 'live-delivery-build-retry.mjs', 'live-release.mjs', 'live-release-adapters.mjs', 'live-drive.mjs', 'live-drive-api.mjs',
    'live-build.mjs', 'live-installer.mjs', 'live-ftps.mjs', 'live-ftps.py', 'live-qa.mjs', 'live-xgestion.mjs', 'live-xgestion-integrate.mjs', 'live-lts-batch.mjs',
    'live-xgestion-plan.mjs',
    'live-backend.mjs', 'live-backend-qa.mjs', 'live-backend-evidence.mjs', 'backend-pdf-replay.cjs',
    'live-drive-chrome.mjs', 'Invoke-DriveChrome.ps1', 'recovery.mjs', 'Test-LegacyInactive.ps1',
    'live-portal.mjs', 'live-portal-publish.mjs', 'portal-lab/validate.mjs', 'portal-lab/checkout.mjs', 'portal-lab/proof.mjs', 'portal-lab/windows-lab.mjs',
    'portal-lab/windows-fixtures.mjs', 'portal-lab/seed-commercial-catalog.cjs', 'portal-lab/mc-history-seed.sql',
    'portal-lab/journal-migration.sql', 'portal-lab/contable.mjs', 'portal-lab/contable-lab.sh', 'portal-lab/contable-fixture.php')
$files = @{}
foreach ($file in $runtime) {
    $files[$file] = Join-Path $source $file
}
$files['Run-WorkflowApp.ps1'] = Join-Path $PSScriptRoot 'Run-WorkflowApp.ps1'
$files['node.exe'] = $nodePath
foreach ($file in $files.Keys) {
    if (!(Test-Path -LiteralPath $files[$file] -PathType Leaf)) { throw "Falta el archivo de instalación $file." }
}
$labDirectory = Join-Path $destination 'portal-lab'
if ((Test-Path -LiteralPath $labDirectory) -and
    ((Get-Item -LiteralPath $labDirectory).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'La carpeta de instalación del laboratorio apunta a otro destino.'
}
New-Item -ItemType Directory -Path $labDirectory -Force | Out-Null
foreach ($file in $files.Keys) {
    $original = $files[$file]
    $target = Join-Path $destination $file
    if ((Test-Path -LiteralPath $target) -and
        ((Get-Item -LiteralPath $target).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "El archivo de instalación $file apunta a otro destino."
    }
    if ([IO.Path]::GetFullPath($original) -ine [IO.Path]::GetFullPath($target)) {
        Copy-Item -LiteralPath $original -Destination $target -Force
    }
    if ((Get-FileHash -LiteralPath $original).Hash -cne (Get-FileHash -LiteralPath $target).Hash) {
        throw "El archivo $file no coincide con el paquete de Workflow App."
    }
}

$arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -File "{0}" -Node "{1}"' -f
    (Join-Path $destination 'Run-WorkflowApp.ps1'), (Join-Path $destination 'node.exe')
$taskAction = New-ScheduledTaskAction -Execute $powerShell -Argument $arguments -WorkingDirectory $destination
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$logon = New-ScheduledTaskTrigger -AtLogOn -User $user
$watch = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) -RepetitionInterval (New-TimeSpan -Minutes 2)
$watch.Repetition.StopAtDurationEnd = $false
$principal = New-ScheduledTaskPrincipal -UserId $user -RunLevel Limited -LogonType Interactive
$settingsOptions = @{
    MultipleInstances = 'IgnoreNew'; RestartCount = 5; RestartInterval = (New-TimeSpan -Minutes 1)
    ExecutionTimeLimit = [TimeSpan]::Zero; AllowStartIfOnBatteries = $true; DontStopIfGoingOnBatteries = $true
    StartWhenAvailable = $true; Hidden = $true
}
$settings = New-ScheduledTaskSettingsSet @settingsOptions
$definition = @{
    TaskName = $taskName; Action = $taskAction; Trigger = @($logon, $watch); Principal = $principal
    Settings = $settings; Description = 'Ejecutor de Workflow App, con diario local y una sola instancia.'
}
Register-ScheduledTask @definition -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
Get-ScheduledTask -TaskName $taskName | Select-Object TaskName, State
& (Join-Path $PSScriptRoot 'Install-WorkflowShutdown.ps1')
