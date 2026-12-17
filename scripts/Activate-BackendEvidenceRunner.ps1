[CmdletBinding()]
param([switch] $CheckOnly)

$ErrorActionPreference = 'Stop'
$local = [Environment]::GetFolderPath('LocalApplicationData')
$workspace = Join-Path $local 'WorkflowApp'
$live = Join-Path $workspace 'live'
$package = Join-Path $workspace 'activate-backend-evidence-25636'
$runner = Join-Path $local 'Programs\WorkflowApp\Runner'
$task = 'XSoft-WorkflowApp-Activate-BackendEvidence-25636'
$runnerTask = 'XSoft-WorkflowApp-Runner'
$node = Join-Path $runner 'node.exe'
$main = Join-Path $runner 'live.mjs'
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$config = Join-Path $live 'executor.json'
$intent = Join-Path $package 'intent.json'
$transactionPath = Join-Path $package 'transaction.json'
$receiptPath = Join-Path $package 'activation.json'
$requestDirectory = Join-Path $live 'backend-evidence-requests'
$allowedModules = @('live.mjs', 'live-backend-evidence.mjs', 'live-trello.mjs', 'live-worker.mjs', 'live-executor.mjs')

function Assert-SafePath([string] $Path, [string] $Type, [switch] $AllowMissing) {
    if (!(Test-Path -LiteralPath $Path)) {
        if ($AllowMissing) { return }
        throw "Falta una ruta requerida: $([IO.Path]::GetFileName($Path))"
    }
    $item = Get-Item -LiteralPath $Path -Force
    if (!(Test-Path -LiteralPath $Path -PathType $Type) -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Ruta no verificable: $([IO.Path]::GetFileName($Path))"
    }
}

function Read-Json([string] $Path) { Get-Content -LiteralPath $Path -Encoding utf8 -Raw | ConvertFrom-Json }
function Get-Sha([string] $Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }
function Get-OptionalSha([string] $Path) {
    Assert-SafePath $Path Leaf -AllowMissing
    if (Test-Path -LiteralPath $Path) { Get-Sha $Path }
}

function Write-Record([string] $Path, $Data) {
    Assert-SafePath $Path Leaf -AllowMissing
    $temp = Join-Path $package ('.record-' + [Guid]::NewGuid().ToString('N'))
    [IO.File]::WriteAllText($temp, ($Data | ConvertTo-Json -Depth 12 -Compress))
    if (Test-Path -LiteralPath $Path) {
        [IO.File]::Replace($temp, $Path, "$temp.previous")
        [IO.File]::Delete("$temp.previous")
    }
    else { [IO.File]::Move($temp, $Path) }
}

function Report([string] $State) {
    if (!$CheckOnly) {
        Write-Record (Join-Path $package 'status.json') @{ state=$State; at=[DateTimeOffset]::UtcNow.ToString('o') }
    }
    Write-Output $State
}

foreach ($directory in @($workspace, $package, $live, (Split-Path -Parent $runner), $runner)) {
    Assert-SafePath $directory Container
}
foreach ($path in @($intent, $node, $main, $config, (Join-Path $live 'jobs.sqlite'), (Join-Path $live 'deliveries.sqlite'))) {
    Assert-SafePath $path Leaf
}
foreach ($path in @($receiptPath, $transactionPath, (Join-Path $package 'activation.lock'))) {
    Assert-SafePath $path Leaf -AllowMissing
}
Assert-SafePath $requestDirectory Container -AllowMissing

$manifest = Read-Json $intent
$manifestSha = Get-Sha $intent
$name = $manifest.request.name
if ($manifest.schemaVersion -ne 1 -or $name -cnotmatch '^25636-[a-z0-9-]{1,65}\.json$' -or
    $manifest.request.sha256 -cnotmatch '^[a-f0-9]{64}$' -or !$manifest.modules -or
    @($manifest.modules).Count -gt $allowedModules.Count) { throw 'El paquete de evidencia no tiene un alcance válido.' }
$seen = @{}
$files = @(
    foreach ($entry in $manifest.modules) {
        if ($entry.name -cnotin $allowedModules -or $seen.ContainsKey($entry.name) -or
            $entry.newSha -cnotmatch '^[a-f0-9]{64}$' -or
            ($null -eq $entry.oldSha -and $entry.name -cne 'live-backend-evidence.mjs') -or
            ($null -ne $entry.oldSha -and $entry.oldSha -cnotmatch '^[a-f0-9]{64}$') -or $entry.oldSha -ceq $entry.newSha) {
            throw 'El manifiesto incluye un módulo fuera de alcance.'
        }
        $seen[$entry.name] = $true
        @{ name=$entry.name; source=(Join-Path $package $entry.name); target=(Join-Path $runner $entry.name);
            oldSha=$entry.oldSha; newSha=$entry.newSha }
    }
    @{ name=$name; source=(Join-Path $package $name); target=(Join-Path $requestDirectory $name);
        oldSha=$null; newSha=$manifest.request.sha256; request=$true }
)
foreach ($item in $files) {
    Assert-SafePath $item.source Leaf
    if ((Get-Sha $item.source) -cne $item.newSha) { throw "Cambió el archivo sellado $($item.name)." }
}

function Get-Runner {
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
        $_.ExecutablePath -ieq $node -and $_.CommandLine -match '(?i)\blive\.mjs(?:[" ]|$)' -and
        $_.CommandLine -notmatch '--verify-configuration'
    }
}

function Get-RunnerTask {
    $scheduled = Get-ScheduledTask -TaskName $runnerTask -TaskPath '\'
    $actions = @($scheduled.Actions)
    $launch = Join-Path $runner 'Run-WorkflowApp.ps1'
    $arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -File "{0}" -Node "{1}"' -f $launch, $node
    if ($actions.Count -ne 1 -or $actions[0].Execute -ine $powershell -or
        $actions[0].WorkingDirectory -ine $runner -or $actions[0].Arguments -ine $arguments -or
        $scheduled.Settings.MultipleInstances -ne 'IgnoreNew') {
        throw 'Cambió la definición de la tarea del ejecutor.'
    }
    $scheduled
}

function Confirm-Authority {
    $guard = Join-Path $runner 'Test-LegacyInactive.ps1'
    Assert-SafePath $guard Leaf
    (Get-ScheduledTask -TaskName 'XSoft-Workflow-Coordinator' -TaskPath '\').State -eq 'Disabled' -and
        (& $powershell -NoProfile -NonInteractive -File $guard) -ceq 'WORKFLOWAPP_EXCLUSIVE'
}

$readGate = @'
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
const root=process.argv[2];
const js=new DatabaseSync(join(root,'jobs.sqlite'),{readOnly:true,timeout:2000});
const ds=new DatabaseSync(join(root,'deliveries.sqlite'),{readOnly:true,timeout:2000});
const hash=v=>createHash('sha256').update(v).digest('hex');
const read=(...p)=>JSON.parse(readFileSync(join(root,...p),'utf8').replace(/^\uFEFF/,''));
try {
  if(js.prepare('PRAGMA application_id').get().application_id!==0x57414c56 ||
     ds.prepare('PRAGMA application_id').get().application_id!==0x5741444c) throw new Error('wrong journals');
  if(ds.prepare('SELECT 1 FROM plans WHERE closed<>1 LIMIT 1').get()) process.exit(2);
  const status=read('status.json');
  const busyPhases=new Set(['running','adopting','diagnosing','approval_sending',
    'delivery-checking','delivery-building','delivery-publishing']);
  if(status.boardWarning||status.authorityWarning||!Date.parse(status.heartbeatAt)||
     (status.cards??[]).some(c=>busyPhases.has(c.phase))) process.exit(2);
  const config=read('executor.json');
  const publications=new Set();
  for(const [key,folder] of [['xgestionDeliveries','xgestion-deliveries'],['backendDeliveries','backend-plans'],
      ['deliveryPlans','delivery-plans']]){
    for(const n of config[key]??[]){
      if(!/^[a-z0-9_-]+\.json$/.test(n)) throw new Error('wrong delivery name');
      const p=read(folder,n);
      publications.add(p.cardId+':'+p.entryActionId);
    }
  }
  const pids=[];
  for(const job of js.prepare("SELECT * FROM jobs WHERE resource IS NOT NULL OR phase IN ('running','adopting','approval_sending')").all()){
    if(!['prepared','uncertain','diagnosed','blocked'].includes(job.phase) ||
       !job.resource || !Number.isInteger(job.attempts) || job.attempts<1 ||
       (job.phase==='prepared'&&publications.has(job.id))) process.exit(2);
    const prepared=JSON.parse(job.prepared), receipt=JSON.parse(job.receipt);
    if(!prepared?.pin||prepared.checkout!==job.resource) process.exit(2);
    const run=hash(hash(job.id+':'+job.attempts).slice(0,32));
    const child=read('runs',run,'process.json'), exit=read('runs',run,'exit.json');
    if(child.pin!==prepared.pin||exit.pin!==prepared.pin||
       !Number.isInteger(child.pid)||child.pid<1||!Date.parse(child.startedAt)||exit.code!==0||
       (job.phase!=='uncertain'&&(exit.completed!==true||receipt?.pin!==prepared.pin))) process.exit(2);
    pids.push({pid:child.pid,startedAt:child.startedAt});
  }
  console.log(JSON.stringify({pids,heartbeatAt:status.heartbeatAt}));
} finally {js.close();ds.close();}
'@
function Get-SafePoint {
    # Exit 2 means a busy queue. Silence native error text to avoid exposing private configuration data.
    $out = $readGate | & $node --disable-warning=ExperimentalWarning --input-type=module - $live 2>$null
    if ($LASTEXITCODE -ne 0 -or !$out) { return }
    $result = $out | ConvertFrom-Json
    foreach ($child in @($result.pids)) {
        $process = Get-Process -Id $child.pid -ErrorAction SilentlyContinue
        if ($process -and (!$process.StartTime -or
            ([DateTimeOffset]$process.StartTime) -le ([DateTimeOffset]$child.startedAt).AddSeconds(1))) { return }
    }
    $result
}

function Wait-FreshSafePoint {
    $deadline = (Get-Date).AddSeconds(38)
    do {
        $point = Get-SafePoint
        if (!$point) { return }
        if (([DateTimeOffset]::UtcNow - [DateTimeOffset]$point.heartbeatAt).TotalSeconds -le 5) { return $point }
        Start-Sleep -Milliseconds 500
    } while ((Get-Date) -lt $deadline)
}

function Assert-Installed {
    foreach ($item in $files) {
        if ((Get-OptionalSha $item.target) -cne $item.newSha) { throw "No coincide $($item.name)." }
    }
    if (@((Read-Json $config).backendEvidenceRequests | Where-Object { $_ -ceq $name }).Count -ne 1) {
        throw 'No se incorporó la solicitud a la configuración.'
    }
}

function Restore-Runner {
    if (!(Confirm-Authority)) { throw 'La autoridad del ejecutor cambió durante la activación.' }
    $scheduled = Get-RunnerTask
    if ($scheduled.State -eq 'Disabled') {
        Enable-ScheduledTask -TaskName $runnerTask -TaskPath '\' | Out-Null
    }
    if (@(Get-Runner).Count -eq 0 -and (Get-RunnerTask).State -eq 'Ready') {
        Start-ScheduledTask -TaskName $runnerTask -TaskPath '\'
    }
}

function Complete-Restart($Transaction) {
    Assert-Installed
    Restore-Runner
    $deadline = (Get-Date).AddSeconds(25)
    do {
        $active = @(Get-Runner)
        try { $heartbeat = [DateTimeOffset](Read-Json (Join-Path $live 'status.json')).heartbeatAt }
        catch { $heartbeat = [DateTimeOffset]::MinValue }
        if ($active.Count -eq 1 -and $active[0].ProcessId -ne $Transaction.oldPid -and
            $heartbeat -gt [DateTimeOffset]$Transaction.at) {
            Write-Record $receiptPath @{ installed=$true; manifestSha256=$manifestSha; pid=$active[0].ProcessId;
                heartbeatAt=$heartbeat.ToString('o'); at=[DateTimeOffset]::UtcNow.ToString('o') }
            Report 'installed'
            Disable-ScheduledTask -TaskName $task -TaskPath '\' | Out-Null
            return
        }
        Start-Sleep -Milliseconds 500
    } while ((Get-Date) -lt $deadline)
    Report 'waiting-new-heartbeat'
}

function Restore-Patches($Transaction) {
    if (@(Get-Runner).Count -ne 0) { throw 'Hay un ejecutor activo durante la reversión.' }
    foreach ($item in @($Transaction.patches)) {
        $actual = Get-OptionalSha $item.target
        if ($actual -cne $item.oldSha -and ($actual -cne $item.newSha -or
            ($item.oldSha -and (Get-OptionalSha $item.backup) -cne $item.oldSha))) {
            throw "Cambió un archivo durante la recuperación: $($item.name)."
        }
    }
    foreach ($item in @($Transaction.patches)) {
        if ((Get-OptionalSha $item.target) -ceq $item.newSha) {
            if ($item.oldSha) {
                $temp = "$($item.target).rollback-$($Transaction.stamp)"
                if (Test-Path -LiteralPath $temp) {
                    if ((Get-OptionalSha $temp) -cne $item.oldSha) { throw 'Copia de reversión distinta.' }
                } else { [IO.File]::Copy($item.backup, $temp, $false) }
                [IO.File]::Replace($temp, $item.target, "$($item.backup).rejected")
            } else { [IO.File]::Delete($item.target) }
        }
    }
    [IO.File]::Move($transactionPath, (Join-Path $package "rollback-$($Transaction.stamp).json"))
    Restore-Runner
    Report 'rolled-back'
}

function Assert-Transaction($Transaction) {
    if ($Transaction.manifestSha256 -cne $manifestSha -or $Transaction.stamp -cnotmatch '^\d{17}$' -or
        $Transaction.phase -cnotin @('prepared', 'verified') -or !$Transaction.patches) {
        throw 'La transacción de activación no coincide con el manifiesto.'
    }
    $targets = @{}
    foreach ($item in $Transaction.patches) {
        if ($targets.ContainsKey($item.name) -or $item.backup -ine (Join-Path $package "before-$($Transaction.stamp)-$($item.name)") -or
            $item.newSha -cnotmatch '^[a-f0-9]{64}$') { throw 'Identidad de archivo inválida durante la recuperación.' }
        $targets[$item.name] = $true
        if ($item.name -ceq 'executor.json') {
            if ($item.target -ine $config -or $item.oldSha -cnotmatch '^[a-f0-9]{64}$') {
                throw 'No coincide la configuración registrada.'
            }
        } else {
            $expected = @($files | Where-Object { $_.name -ceq $item.name })
            if ($expected.Count -ne 1 -or $item.target -ine $expected[0].target -or
                $item.oldSha -cne $expected[0].oldSha -or $item.newSha -cne $expected[0].newSha) {
                throw 'Cambió el alcance de la reversión.'
            }
        }
    }
}

if ($CheckOnly) {
    if (!(Confirm-Authority)) { Report 'waiting-authority'; return }
    $null = Get-RunnerTask
    if (Test-Path -LiteralPath $receiptPath) { Assert-Installed; Report 'installed'; return }
    if (!(Get-SafePoint)) { Report 'waiting-safe-point'; return }
    Report 'idle'
    return
}

if ((Get-ScheduledTask -TaskName $task -TaskPath '\').State -ne 'Running') {
    throw 'La activación debe ejecutarse desde su tarea programada.'
}
try { $lock = [IO.File]::Open((Join-Path $package 'activation.lock'), 'OpenOrCreate', 'ReadWrite', 'None') }
catch [IO.IOException] { return }
try {
    if (!(Confirm-Authority)) { Report 'waiting-authority'; return }
    if (Test-Path -LiteralPath $receiptPath) {
        if ((Read-Json $receiptPath).manifestSha256 -cne $manifestSha) { throw 'Cambió el manifiesto acreditado.' }
        Assert-Installed
        Disable-ScheduledTask -TaskName $task -TaskPath '\' | Out-Null
        return
    }
    if (Test-Path -LiteralPath $transactionPath) {
        $transaction = Read-Json $transactionPath
        Assert-Transaction $transaction
        if ($transaction.phase -ceq 'verified') { Complete-Restart $transaction; return }
        if (@(Get-Runner).Count) {
            $mutated = @($transaction.patches | Where-Object { (Get-OptionalSha $_.target) -cne $_.oldSha }).Count
            if (!$mutated) {
                [IO.File]::Move($transactionPath, (Join-Path $package "untouched-$($transaction.stamp).json"))
                Restore-Runner
                Report 'retry-safe-point'
            } else {
                Report 'waiting-runner-before-rollback'
            }
            return
        }
        else { Restore-Patches $transaction; return }
    }

    if ((Get-RunnerTask).State -ne 'Running' -or !(Get-SafePoint)) { Report 'waiting-safe-point'; return }
    $current = @(Get-Runner)
    if ($current.Count -ne 1) { Report 'waiting-runner'; return }
    $oldSha = Get-Sha $config
    $previous = Read-Json $config
    if ($previous.schemaVersion -ne 1 -or $previous.publicationAuthorized -ne $false -or $previous.localPreparation -ne $true) {
        throw 'Cambió la autoridad de la configuración privada.'
    }
    if (($null -ne $previous.backendEvidenceRequests -and $previous.backendEvidenceRequests -isnot [Array]) -or
        @($previous.backendEvidenceRequests) -ccontains $name) {
        throw 'La solicitud ya existe o el registro de solicitudes cambió.'
    }

    $stamp = [DateTimeOffset]::UtcNow.ToString('yyyyMMddHHmmssfff')
    $configTemp = Join-Path $package "candidate-$stamp-executor.json"
    $setConfig = @'
import{readFileSync,writeFileSync}from'node:fs';
const [src,dst,name]=process.argv.slice(2);
const c=JSON.parse(readFileSync(src,'utf8').replace(/^\uFEFF/,''));
c.backendEvidenceRequests=[...(c.backendEvidenceRequests??[]),name];
writeFileSync(dst,JSON.stringify(c,null,2)+'\n',{flag:'wx'});
'@
    $setConfig | & $node --input-type=module - $config $configTemp $name
    if ($LASTEXITCODE -ne 0) { throw 'No se generó una configuración válida.' }
    $patches = @(
        foreach ($item in $files) {
            $actual = Get-OptionalSha $item.target
            if ($item.request -and $actual -ceq $item.newSha) { continue }
            if ($actual -cne $item.oldSha) { throw "Cambió la versión instalada de $($item.name)." }
            $item + @{ backup=(Join-Path $package "before-$stamp-$($item.name)") }
        }
        @{ name='executor.json'; source=$configTemp; target=$config; oldSha=$oldSha; newSha=(Get-Sha $configTemp);
            backup=(Join-Path $package "before-$stamp-executor.json") }
    )
    $point = Wait-FreshSafePoint
    if (!$point -or !$point.heartbeatAt) {
        Report 'waiting-fresh-idle-tick'
        return
    }
    $transaction = @{ phase='prepared'; stamp=$stamp; manifestSha256=$manifestSha; patches=$patches;
        oldPid=$current[0].ProcessId; at=[DateTimeOffset]::UtcNow.ToString('o') }
    Write-Record $transactionPath $transaction
    $stopped = $false
    try {
        Disable-ScheduledTask -TaskName $runnerTask -TaskPath '\' | Out-Null
        $safe = Get-SafePoint
        if (!$safe -or !($safe.heartbeatAt -ceq $point.heartbeatAt) -or !(Confirm-Authority)) {
            throw 'La cola cambió antes del reinicio.'
        }
        Stop-ScheduledTask -TaskName $runnerTask -TaskPath '\'
        $stopped = $true
        $deadline = (Get-Date).AddSeconds(8)
        while (@(Get-Runner).Count -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 200 }
        if (@(Get-Runner).Count -ne 0 -or !(Get-SafePoint)) { throw 'La cola no quedó en un punto seguro.' }
        if (!(Test-Path -LiteralPath $requestDirectory)) { [IO.Directory]::CreateDirectory($requestDirectory) | Out-Null }
        Assert-SafePath $requestDirectory Container
        foreach ($item in $patches) {
            if ((Get-OptionalSha $item.target) -cne $item.oldSha -or (Get-Sha $item.source) -cne $item.newSha) {
                throw "Cambió una huella durante la activación: $($item.name)."
            }
            $temp = "$($item.target).activate-$stamp"
            [IO.File]::Copy($item.source, $temp, $false)
            if ((Get-Sha $temp) -cne $item.newSha) { throw 'La copia no coincide con el archivo sellado.' }
            if ($item.oldSha) { [IO.File]::Replace($temp, $item.target, $item.backup) }
            else { [IO.File]::Move($temp, $item.target) }
        }
        Assert-Installed
        $verified = & $node --disable-warning=ExperimentalWarning $main --verify-configuration
        if ($LASTEXITCODE -ne 0 -or $verified -cnotmatch '^WORKFLOWAPP_(?:XGESTION_|PORTAL_|CONFIGURATION_)?READY$') {
            throw 'El ejecutor rechazó el paquete.'
        }
        $transaction.phase = 'verified'
        Write-Record $transactionPath $transaction
    }
    catch {
        if ($stopped -and @(Get-Runner).Count -eq 0) { Restore-Patches $transaction }
        elseif (!$stopped) {
            [IO.File]::Move($transactionPath, (Join-Path $package "untouched-$stamp.json"))
            Restore-Runner
            Report 'queue-changed'
        }
        else { Report 'waiting-runner-before-rollback' }
        throw
    }
    Complete-Restart $transaction
} finally { $lock.Dispose() }
