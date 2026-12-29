[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$local = [Environment]::GetFolderPath('LocalApplicationData')
$directory = Join-Path $local 'WorkflowApp/one-shot-shutdown'
$source = Join-Path $PSScriptRoot '../src/WorkflowApp.Runner/live-shutdown.mjs'
$node = Join-Path $local 'Programs/WorkflowApp/Runner/node.exe'
$watcher = Join-Path $directory 'Watch-LiveForcedShutdown.mjs'
$launcher = Join-Path $directory 'Run-LiveForcedShutdown.vbs'
$hostExe = Join-Path $env:SystemRoot 'System32/wscript.exe'
$name = 'XSoft-WorkflowApp-Apagar-Al-Terminar'
$arguments = '//B //Nologo "{0}"' -f $launcher

foreach ($path in @((Split-Path -Parent $directory), $directory, $watcher, $launcher)) {
    if ((Test-Path -LiteralPath $path) -and
        ((Get-Item -LiteralPath $path).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'La ruta del supervisor de apagado apunta a otro destino.'
    }
}
if (!(Test-Path -LiteralPath $node -PathType Leaf)) { throw 'Falta el ejecutor local de Workflow App.' }
& $node --no-warnings --check $source
if ($LASTEXITCODE -ne 0) { throw 'El supervisor de apagado no se puede ejecutar.' }

$task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
if ($task) {
    if (@($task.Actions).Count -ne 1 -or $task.Actions[0].Execute -ine $hostExe -or
        $task.Actions[0].Arguments -ine $arguments -or !(Test-Path -LiteralPath $launcher -PathType Leaf)) {
        throw 'La tarea de apagado registrada usa otro lanzador.'
    }
    if ($task.State -in @('Running', 'Disabled')) { throw 'La tarea de apagado está ejecutándose o deshabilitada.' }
}

New-Item -ItemType Directory -Path $directory -Force | Out-Null
$staged = Join-Path $directory ('watcher-install-' + [guid]::NewGuid().ToString('N') + '.mjs')
Copy-Item -LiteralPath $source -Destination $staged
if (Test-Path -LiteralPath $watcher -PathType Leaf) {
    $backup = $watcher + '.before-' + (Get-Date -Format yyyyMMddHHmmssfff)
    [IO.File]::Replace($staged, $watcher, $backup)
} else {
    [IO.File]::Move($staged, $watcher)
}
if ((Get-FileHash -LiteralPath $source).Hash -ne (Get-FileHash -LiteralPath $watcher).Hash) {
    throw 'El supervisor instalado no coincide con el paquete.'
}

if (!$task) {
    if (Test-Path -LiteralPath $launcher) { throw 'Hay un lanzador de apagado sin una tarea registrada.' }
    @'
Option Explicit
Dim files, shell, folder, node, watcher, command, quote
Set files = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
folder = files.GetParentFolderName(WScript.ScriptFullName)
node = files.BuildPath(shell.ExpandEnvironmentStrings("%LOCALAPPDATA%"), "Programs\WorkflowApp\Runner\node.exe")
watcher = files.BuildPath(folder, "Watch-LiveForcedShutdown.mjs")
quote = Chr(34)
command = quote & node & quote & " --no-warnings " & quote & watcher & quote & " --execute"
WScript.Quit shell.Run(command, 0, True)
'@ | Set-Content -LiteralPath $launcher -Encoding ASCII
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
    $action = New-ScheduledTaskAction -Execute $hostExe -Argument $arguments -WorkingDirectory $directory
    $principal = New-ScheduledTaskPrincipal -UserId $user -RunLevel Limited -LogonType Interactive
    $settings = New-ScheduledTaskSettingsSet -Hidden -MultipleInstances IgnoreNew -StartWhenAvailable `
        -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null
}

Get-ScheduledTask -TaskName $name | Select-Object TaskName, State
