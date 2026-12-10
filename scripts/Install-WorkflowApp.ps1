[CmdletBinding(DefaultParameterSetName = 'Install')]
param(
    [Parameter(ParameterSetName = 'Install')]
    [string] $PublishDirectory = (Join-Path $PSScriptRoot '../artifacts/pilot'),
    [Parameter(ParameterSetName = 'Install')]
    [switch] $StartChatGPT,
    [Parameter(ParameterSetName = 'Uninstall', Mandatory)]
    [switch] $Uninstall
)

$ErrorActionPreference = 'Stop'
$installPath = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Programs/WorkflowApp'
$application = Join-Path $installPath 'WorkflowApp.exe'
$uninstaller = Join-Path $installPath 'Install-WorkflowApp.ps1'
$uninstallKey = 'HKCU:/Software/Microsoft/Windows/CurrentVersion/Uninstall/WorkflowApp'
$startupDir = [Environment]::GetFolderPath('Startup')
$programsDir = [Environment]::GetFolderPath('Programs')
$desktopDir = [Environment]::GetFolderPath('DesktopDirectory')
$startupLink = Join-Path $startupDir 'Workflow App.lnk'
$chatLink = Join-Path $startupDir 'ChatGPT (Workflow App).lnk'
$programsLink = Join-Path $programsDir 'Workflow App.lnk'
$desktopLink = Join-Path $desktopDir 'Workflow App.lnk'
$packageFiles = @('WorkflowApp.exe', 'WorkflowApp.dll', 'WorkflowApp.Core.dll', 'WorkflowApp.deps.json', 'WorkflowApp.runtimeconfig.json')
$shell = New-Object -ComObject WScript.Shell

function Get-InstalledInstance {
    Get-Process -Name 'WorkflowApp' -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -eq $application -and $_.SessionId -eq (Get-Process -Id $PID).SessionId }
}

function Stop-InstalledInstance {
    foreach ($process in @(Get-InstalledInstance)) {
        # Wait for the app to release its executable before updating the package.
        $request = Start-Process -FilePath $application -ArgumentList '--quit' -WindowStyle Hidden -PassThru
        if (!$request.WaitForExit(5000)) {
            $request.Kill()
            throw 'Cerrá la versión anterior de Workflow App y volvé a ejecutar el instalador.'
        }
        if ($request.ExitCode -ne 0 -or !$process.WaitForExit(6000)) {
            throw 'Cerrá la app desde su icono de Windows y volvé a ejecutar el instalador.'
        }
    }
}

function Write-Shortcut([string] $Path, [string] $Target, [string] $Arguments, [string] $Icon, [string] $Description) {
    if (Test-Path -LiteralPath $Path) {
        $current = $shell.CreateShortcut($Path)
        if ($current.TargetPath -ne $Target) { throw "Ya existe otro acceso en $Path." }
    }
    $shortcut = $shell.CreateShortcut($Path)
    $shortcut.TargetPath = $Target
    $shortcut.Arguments = $Arguments
    $shortcut.WorkingDirectory = Split-Path -Parent $Target
    $shortcut.Description = $Description
    if ($Icon) { $shortcut.IconLocation = $Icon }
    $shortcut.Save()
}

function Remove-OwnedShortcut([string] $Path, [string] $Target) {
    if ((Test-Path -LiteralPath $Path) -and $shell.CreateShortcut($Path).TargetPath -eq $Target) {
        Remove-Item -LiteralPath $Path
    }
}

if (Test-Path -LiteralPath $installPath) {
    $directory = Get-Item -LiteralPath $installPath
    if (!$directory.PSIsContainer -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'La carpeta de instalación local apunta a otro destino.'
    }
}

$explorer = Join-Path $env:WINDIR 'explorer.exe'
if ($Uninstall) {
    $registration = Get-ItemProperty -LiteralPath $uninstallKey -ErrorAction SilentlyContinue
    if (!$registration -or $registration.InstallLocation -ne $installPath) {
        throw 'Windows no tiene esta instalación registrada para el usuario actual.'
    }
    Stop-InstalledInstance
    foreach ($shortcut in @($desktopLink, $programsLink, $startupLink)) { Remove-OwnedShortcut $shortcut $application }
    Remove-OwnedShortcut $chatLink $explorer
    foreach ($file in $packageFiles + 'Install-WorkflowApp.ps1') {
        $target = Join-Path $installPath $file
        if (Test-Path -LiteralPath $target -PathType Leaf) { Remove-Item -LiteralPath $target }
    }
    Remove-Item -LiteralPath $uninstallKey
    if ((Test-Path -LiteralPath $installPath) -and !(Get-ChildItem -LiteralPath $installPath -Force | Select-Object -First 1)) {
        Remove-Item -LiteralPath $installPath
    }
    return
}

$source = (Resolve-Path -LiteralPath $PublishDirectory).Path
$hashes = @{}
foreach ($file in $packageFiles) {
    $origin = Join-Path $source $file
    $hashes[$file] = (Get-FileHash -LiteralPath $origin -Algorithm SHA256).Hash
}
$chatArguments = $null
$chatStarts = $false
if ($StartChatGPT) {
    $entries = @(Get-StartApps | Where-Object { $_.Name -eq 'ChatGPT' })
    if ($entries.Count -ne 1) { throw 'Se necesita una única instalación de ChatGPT en el menú Inicio.' }
    $chatArguments = 'shell:AppsFolder\' + $entries[0].AppID
    $chatStarts = [bool](Get-ChildItem -LiteralPath $startupDir -Filter '*.lnk' -File | Where-Object {
        $candidate = $shell.CreateShortcut($_.FullName)
        $candidate.TargetPath -eq $explorer -and $candidate.Arguments -eq $chatArguments
    } | Select-Object -First 1)
}

Stop-InstalledInstance
New-Item -ItemType Directory -Path $installPath -Force | Out-Null
foreach ($file in $packageFiles) {
    $target = Join-Path $installPath $file
    Copy-Item -LiteralPath (Join-Path $source $file) -Destination $target -Force
    if ((Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash -ne $hashes[$file]) {
        throw "La copia del paquete no coincide para $file."
    }
}
Copy-Item -LiteralPath $PSCommandPath -Destination $uninstaller -Force
foreach ($shortcut in @($desktopLink, $programsLink)) {
    Write-Shortcut $shortcut $application '' "$application,0" 'Workflow App'
}
Write-Shortcut $startupLink $application '--tray' "$application,0" 'Iniciar Workflow App en la bandeja de Windows'
if ($chatArguments -and !$chatStarts) {
    Write-Shortcut $chatLink $explorer $chatArguments '' 'Iniciar ChatGPT con la sesión de Windows'
    $chatStarts = $true
}

$version = [Diagnostics.FileVersionInfo]::GetVersionInfo($application).ProductVersion -split '\+' | Select-Object -First 1
$powershell = Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'
$uninstallCommand = '"{0}" -NoProfile -ExecutionPolicy Bypass -File "{1}" -Uninstall' -f $powershell, $uninstaller
New-Item -Path $uninstallKey -Force | Out-Null
$properties = @{
    DisplayName = 'Workflow App'; Publisher = 'Workflow App'; DisplayVersion = $version
    DisplayIcon = "$application,0"; InstallLocation = $installPath; UninstallString = $uninstallCommand
}
foreach ($name in $properties.Keys) {
    New-ItemProperty -LiteralPath $uninstallKey -Name $name -PropertyType String -Value $properties[$name] -Force | Out-Null
}
foreach ($name in @('NoModify', 'NoRepair')) {
    New-ItemProperty -LiteralPath $uninstallKey -Name $name -PropertyType DWord -Value 1 -Force | Out-Null
}

[pscustomobject]@{ Version = $version; Executable = $application; Startup = $startupLink; ChatGPT = $chatStarts }
