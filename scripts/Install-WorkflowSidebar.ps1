[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [string] $CallerThreadId,
    [switch] $CheckOnly
)

$ErrorActionPreference = 'Stop'
$threadId = [Guid]::Empty
if (![Guid]::TryParseExact($CallerThreadId, 'D', [ref]$threadId) -or $threadId -eq [Guid]::Empty) {
    throw 'CallerThreadId debe ser el UUID de un chat de Codex.'
}

$local = [Environment]::GetFolderPath('LocalApplicationData')
$programRoot = Join-Path $local 'Programs/WorkflowApp'
$workflowRoot = Join-Path $local 'WorkflowApp'
$destination = Join-Path $programRoot 'Sidebar'
$data = Join-Path $workflowRoot 'sidebar'
$node = Join-Path $programRoot 'Runner/node.exe'
$entry = Join-Path $destination 'sidebar.mjs'
$launcher = Join-Path $destination 'Run-WorkflowSidebar.vbs'
$wscript = Join-Path ([Environment]::GetFolderPath('System')) 'wscript.exe'
$config = Join-Path $data 'config.json'
$source = Join-Path $PSScriptRoot '../src/WorkflowApp.Runner'
$taskName = 'XSoft-WorkflowApp-Sidebar'
$taskPath = '\'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$legacyArguments = '--disable-warning=ExperimentalWarning "{0}" --once' -f $entry
$arguments = '//B //NoLogo "{0}"' -f $launcher
$utf8 = New-Object Text.UTF8Encoding($false)
$moduleNames = @('sidebar.mjs', 'sidebar-projection.mjs', 'codex-sidebar-client.mjs')

function Assert-LocalPath([string] $Path, [switch] $Directory, [switch] $Optional) {
    if (!(Test-Path -LiteralPath $Path)) {
        if ($Optional) { return }
        throw "Falta una ruta del observador: $Path"
    }
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.PSIsContainer -ne [bool]$Directory -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Ruta local no verificable: $Path"
    }
}

function Get-Sha([string] $Path) {
    Assert-LocalPath $Path
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
}

function Get-OwnedSidebarTask {
    $task = Get-ScheduledTask -TaskName $taskName -TaskPath $taskPath -ErrorAction SilentlyContinue
    if (!$task) { return }
    $actions = @($task.Actions)
    $principal = [string]$task.Principal.UserId
    $sameUser = $principal -ieq $identity.Name -or $principal -ieq $identity.User.Value
    if (!$sameUser -and $principal) {
        try { $sameUser = ([Security.Principal.NTAccount]::new($principal).Translate([Security.Principal.SecurityIdentifier])).Value -eq $identity.User.Value }
        catch { $sameUser = $false }
    }
    $currentAction = $actions.Count -eq 1 -and $actions[0].Execute -ieq $wscript -and $actions[0].Arguments -ceq $arguments
    $legacyAction = $actions.Count -eq 1 -and $actions[0].Execute -ieq $node -and $actions[0].Arguments -ceq $legacyArguments
    if (!$sameUser -or !($currentAction -or $legacyAction) -or $actions[0].WorkingDirectory -ine $destination) {
        throw 'Ya existe una tarea distinta con el nombre del observador.'
    }
    $task
}

function Test-SidebarRunning {
    $processes = Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='wscript.exe'" | Where-Object {
        ($_.ExecutablePath -ieq $node -and $_.CommandLine -match [regex]::Escape($entry) -and
            $_.CommandLine -match '(?:^|\s)--once(?:\s|$)') -or
        ($_.ExecutablePath -ieq $wscript -and $_.CommandLine -match [regex]::Escape($launcher))
    }
    return (@($processes).Count -gt 0)
}

foreach ($folder in @($local, (Split-Path -Parent $programRoot), $programRoot, (Split-Path -Parent $node))) {
    Assert-LocalPath $folder -Directory
}
foreach ($folder in @($workflowRoot, $destination, $data)) { Assert-LocalPath $folder -Directory -Optional }
Assert-LocalPath $node
Assert-LocalPath $wscript
Assert-LocalPath $source -Directory
Assert-LocalPath $config -Optional
if ((& $node --version) -notmatch '^v24\.' -or $LASTEXITCODE -ne 0) {
    throw 'El observador requiere el Node 24 ya instalado con Workflow App.'
}

$files = @(
    foreach ($module in $moduleNames) {
        $path = Join-Path $source $module
        $target = Join-Path $destination $module
        Assert-LocalPath $target -Optional
        $hash = Get-Sha $path
        & $node --check $path
        if ($LASTEXITCODE -ne 0) { throw "Node no pudo verificar $module." }
        [pscustomobject]@{ Name = $module; Source = $path; Target = $target; Hash = $hash }
    }
    $launcherSource = Join-Path $PSScriptRoot 'Run-WorkflowSidebar.vbs'
    Assert-LocalPath $launcher -Optional
    [pscustomobject]@{ Name = 'Run-WorkflowSidebar.vbs'; Source = $launcherSource; Target = $launcher; Hash = (Get-Sha $launcherSource) }
)
$existingTask = Get-OwnedSidebarTask
if ($CheckOnly) {
    [pscustomobject]@{ State = 'verified'; TaskName = $taskName; ExistingTask = [bool]$existingTask; Destination = $destination }
    return
}

foreach ($folder in @($workflowRoot, $destination, $data)) {
    [IO.Directory]::CreateDirectory($folder) | Out-Null
    Assert-LocalPath $folder -Directory
}
$lockPath = Join-Path $data 'install.lock'
Assert-LocalPath $lockPath -Optional
$lock = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None')
$backups = $null
$patches = @()
$applied = [Collections.Generic.List[object]]::new()
$taskDisabledForUpdate = $false
$registerAttempted = $false
$committed = $false
$restored = $false
try {
    $existingTask = Get-OwnedSidebarTask
    $wasDisabled = $existingTask -and $existingTask.State -eq 'Disabled'
    $stamp = [DateTimeOffset]::UtcNow.ToString('yyyyMMddHHmmssfff') + '-' + [Guid]::NewGuid().ToString('N')
    $backups = Join-Path $data ('backup-' + $stamp)
    $taskBackup = Join-Path $backups 'task.xml'
    if ($existingTask) {
        [IO.Directory]::CreateDirectory($backups) | Out-Null
        $taskXml = Export-ScheduledTask -TaskName $taskName -TaskPath $taskPath
        [IO.File]::WriteAllText($taskBackup, $taskXml, [Text.Encoding]::Unicode)
        if (!$wasDisabled) {
            $taskDisabledForUpdate = $true
            Disable-ScheduledTask -TaskName $taskName -TaskPath $taskPath | Out-Null
        }
    }

    # Let an in-flight observer finish its chat operation before changing its files.
    $deadline = (Get-Date).AddSeconds(55)
    while ((Test-SidebarRunning) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 300 }
    if (Test-SidebarRunning) { throw 'El observador sigue terminando un ciclo. Volvé a ejecutar el instalador cuando finalice.' }

    $patches = @(
        foreach ($file in $files) {
            [pscustomobject]@{ Name = $file.Name; Target = $file.Target; Source = $file.Source; Hash = $file.Hash; OriginalHash = $null;
                Temporary = "$($file.Target).install-$stamp"; Backup = Join-Path $backups $file.Name }
        }
        [pscustomobject]@{ Name = 'config.json'; Target = $config; Source = $null; Hash = $null; OriginalHash = $null;
            Temporary = "$config.install-$stamp"; Backup = Join-Path $backups 'config.json' }
    )
    foreach ($patch in $patches) {
        Assert-LocalPath $patch.Target -Optional
        if (Test-Path -LiteralPath $patch.Target) {
            [IO.Directory]::CreateDirectory($backups) | Out-Null
            $patch.OriginalHash = Get-Sha $patch.Target
        }
        if ($patch.Source) {
            [IO.File]::Copy($patch.Source, $patch.Temporary, $false)
            if ((Get-Sha $patch.Temporary) -cne $patch.Hash) { throw "Cambió el módulo $($patch.Name) durante la copia." }
        }
        else {
            $configText = ConvertTo-Json -InputObject @{ callerThreadId = $threadId.ToString('D') } -Compress
            [IO.File]::WriteAllText($patch.Temporary, $configText, $utf8)
            $patch.Hash = Get-Sha $patch.Temporary
        }
    }

    foreach ($patch in $patches) {
        if ($patch.OriginalHash) {
            if ((Get-Sha $patch.Target) -cne $patch.OriginalHash) { throw "Cambió $($patch.Name) antes de instalarlo." }
            [IO.File]::Replace($patch.Temporary, $patch.Target, $patch.Backup)
        }
        else { [IO.File]::Move($patch.Temporary, $patch.Target) }
        $applied.Add($patch)
        if ((Get-Sha $patch.Target) -cne $patch.Hash) { throw "La instalación de $($patch.Name) no coincide con el paquete." }
    }

    $action = New-ScheduledTaskAction -Execute $wscript -Argument $arguments -WorkingDirectory $destination
    $logon = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
    $repeat = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) -RepetitionInterval (New-TimeSpan -Minutes 2)
    $repeat.Repetition.StopAtDurationEnd = $false
    $principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
    $options = @{
        MultipleInstances = 'IgnoreNew'; ExecutionTimeLimit = New-TimeSpan -Seconds 110
        StartWhenAvailable = $true; AllowStartIfOnBatteries = $true; DontStopIfGoingOnBatteries = $true; Hidden = $true
    }
    $settings = New-ScheduledTaskSettingsSet @options
    if ($wasDisabled) { $settings.Enabled = $false }
    $registerAttempted = $true
    Register-ScheduledTask -TaskName $taskName -TaskPath $taskPath -Action $action -Trigger @($logon, $repeat) `
        -Principal $principal -Settings $settings -Description 'Mantiene visibles en Codex los chats de Workflow App.' -Force | Out-Null
    $registered = Get-OwnedSidebarTask
    $triggers = @($registered.Triggers)
    if (!$registered -or $registered.Actions[0].Execute -ine $wscript -or $registered.Actions[0].Arguments -cne $arguments -or
        $registered.Settings.MultipleInstances -ne 'IgnoreNew' -or
        $registered.Settings.ExecutionTimeLimit -ne 'PT1M50S' -or $registered.Principal.LogonType -ne 'Interactive' -or
        $triggers.Count -ne 2 -or @($triggers | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' }).Count -ne 1 -or
        @($triggers | Where-Object { $_.Repetition.Interval -eq 'PT2M' }).Count -ne 1) {
        throw 'Windows no confirmó la programación del observador.'
    }
    $committed = $true
    [pscustomobject]@{ TaskName = $taskName; State = $registered.State; Destination = $destination;
        BackupDirectory = if (Test-Path -LiteralPath $backups) { $backups } }
}
catch {
    if ($registerAttempted -and (Get-OwnedSidebarTask)) {
        Disable-ScheduledTask -TaskName $taskName -TaskPath $taskPath | Out-Null
    }
    if ($applied.Count -and (Test-SidebarRunning)) { throw 'El observador inició durante la actualización. Conservé el respaldo para conciliarla.' }
    for ($index = $applied.Count - 1; $index -ge 0; $index--) {
        $patch = $applied[$index]
        if ((Get-Sha $patch.Target) -cne $patch.Hash) { throw 'Un archivo del observador cambió durante la actualización. Conservé el respaldo.' }
        if ($patch.OriginalHash) {
            if ((Get-Sha $patch.Backup) -cne $patch.OriginalHash) { throw 'Cambió el respaldo del observador.' }
            [IO.File]::Replace($patch.Backup, $patch.Target, "$($patch.Backup).failed")
        }
        else { [IO.File]::Delete($patch.Target) }
    }
    if ($registerAttempted) {
        if ($existingTask) { Register-ScheduledTask -TaskName $taskName -TaskPath $taskPath -Xml ([IO.File]::ReadAllText($taskBackup)) -Force | Out-Null }
        elseif (Get-OwnedSidebarTask) { Unregister-ScheduledTask -TaskName $taskName -TaskPath $taskPath -Confirm:$false }
    }
    $restored = $true
    throw
}
finally {
    try {
        foreach ($patch in $patches) { [IO.File]::Delete($patch.Temporary) }
        if (!$committed -and $restored -and $taskDisabledForUpdate -and (Get-OwnedSidebarTask).State -eq 'Disabled') {
            Enable-ScheduledTask -TaskName $taskName -TaskPath $taskPath | Out-Null
        }
    }
    finally { $lock.Dispose() }
}
