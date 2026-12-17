param([Parameter(Mandatory)][string] $Node)
$ErrorActionPreference = 'Stop'
$state = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'WorkflowApp/live'
$log = Join-Path $state 'runner.log'
& $Node (Join-Path $PSScriptRoot 'live.mjs') *> $log
exit $LASTEXITCODE
