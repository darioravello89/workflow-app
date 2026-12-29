[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $PackageRoot,
    [Parameter(Mandatory)][ValidatePattern('^XSoft-WorkflowApp-Activate-[a-zA-Z0-9_-]{1,80}$')][string] $TaskName,
    [switch] $CheckOnly
)

$ErrorActionPreference = 'Stop'
$local = [Environment]::GetFolderPath('LocalApplicationData')
$workspace = Join-Path $local 'WorkflowApp'
$package = [IO.Path]::GetFullPath($PackageRoot).TrimEnd('\', '/')
$runner = Join-Path $local 'Programs/WorkflowApp/Runner'
$live = Join-Path $workspace 'live'
$runnerTask = 'XSoft-WorkflowApp-Runner'
$node = Join-Path $runner 'node.exe'
$main = Join-Path $runner 'live.mjs'
$powershell = [IO.Path]::GetFullPath((Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'))
$manifestPath = Join-Path $package 'intent.json'
$readyPath = Join-Path $package 'restart-pending.json'
$receiptPath = Join-Path $package 'activation.json'
$statusPath = Join-Path $package 'status.json'
$configPath = Join-Path $live 'executor.json'
$allowlist = @('live.mjs', 'live-trello.mjs', 'live-worker.mjs', 'live-executor.mjs', 'live-approvals.mjs', 'live-qa-pdf.mjs',
    'live-xgestion.mjs', 'live-xgestion-integrate.mjs', 'backend-pdf-replay.cjs', 'live-backend.mjs', 'live-qa.mjs', 'Invoke-DriveChrome.ps1')

function Assert-PrivatePath([string] $Path, [ValidateSet('Leaf', 'Container')][string] $Type, [switch] $Optional) {
    if (!(Test-Path -LiteralPath $Path)) {
        if ($Optional) { return }
        throw 'Falta un archivo o una carpeta del paquete de activación.'
    }
    $item = Get-Item -LiteralPath $Path -Force
    if (!(Test-Path -LiteralPath $Path -PathType $Type) -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'El paquete de activación contiene una ruta no verificable.'
    }
}

function Get-Sha256([string] $Path) {
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Save-Json([string] $Path, $Value) {
    Assert-PrivatePath $Path Leaf -Optional
    $temp = Join-Path (Split-Path -Parent $Path) ('.record-' + [Guid]::NewGuid().ToString('N'))
    [IO.File]::WriteAllText($temp, ($Value | ConvertTo-Json -Depth 12 -Compress))
    if (Test-Path -LiteralPath $Path) {
        $prior = "$temp.prior"
        [IO.File]::Replace($temp, $Path, $prior)
        [IO.File]::Delete($prior)
    }
    else { [IO.File]::Move($temp, $Path) }
}

function Save-Status([string] $State) {
    if ($CheckOnly) { Write-Output $State; return }
    Save-Json $statusPath @{ state = $State; at = [DateTimeOffset]::UtcNow.ToString('o') }
}

if (!$package.StartsWith($workspace.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'El paquete debe estar en la carpeta privada de Workflow App.'
}
for ($folder = $package; $folder -ine $workspace; $folder = Split-Path -Parent $folder) {
    Assert-PrivatePath $folder Container
}
foreach ($folder in @($workspace, $live, (Split-Path -Parent $runner), $runner)) {
    Assert-PrivatePath $folder Container
}
foreach ($file in @($node, $main, $manifestPath, $configPath, (Join-Path $live 'jobs.sqlite'), (Join-Path $live 'deliveries.sqlite'))) {
    Assert-PrivatePath $file Leaf
}
foreach ($file in @($readyPath, $receiptPath, $statusPath)) { Assert-PrivatePath $file Leaf -Optional }

$manifest = Get-Content -LiteralPath $manifestPath -Encoding utf8 -Raw | ConvertFrom-Json
$manifestSha = Get-Sha256 $manifestPath
$predecessor = $manifest.predecessor
$parked = $manifest.parkedPreparation
$deferral = $manifest.preparationDeferral
$modules = @($manifest.modules)
if ($manifest.schemaVersion -ne 1 -or $predecessor.cardId -cnotmatch '^[0-9a-f]{24}$' -or
    $predecessor.entryActionId -cnotmatch '^[0-9a-f]{24}$' -or $predecessor.commit -cnotmatch '^[0-9a-f]{40}$' -or
    $null -eq $manifest.modules -or $modules.Count -gt $allowlist.Count) { throw 'El alcance de la activación no es válido.' }
if ($parked -and ($parked.cardId -cnotmatch '^[0-9a-f]{24}$' -or $parked.entryActionId -cnotmatch '^[0-9a-f]{24}$' -or
    $parked.pin -cnotmatch '^[0-9a-f]{64}$' -or ($parked.stagedIntegrationSha256 -and
        $parked.stagedIntegrationSha256 -cnotmatch '^[0-9a-f]{64}$'))) { throw 'El correctivo reservado no tiene un recibo válido.' }
if ($deferral -and ($deferral.cardId -cnotmatch '^[0-9a-f]{24}$' -or $deferral.entryActionId -cnotmatch '^[0-9a-f]{24}$')) {
    throw 'El ingreso que debe esperar su plan de entrega no es válido.'
}

$seen = @{ }
$changes = @(
    foreach ($module in $modules) {
        if ($module.name -cnotin $allowlist -or $seen.ContainsKey($module.name) -or
            $module.oldSha -cnotmatch '^[A-Fa-f0-9]{64}$' -or $module.newSha -cnotmatch '^[A-Fa-f0-9]{64}$' -or
            $module.oldSha -eq $module.newSha) { throw 'El paquete contiene un módulo fuera de alcance.' }
        $seen[$module.name] = $true
        $source = Join-Path $package $module.name
        $target = Join-Path $runner $module.name
        Assert-PrivatePath $source Leaf
        Assert-PrivatePath $target Leaf
        if ((Get-Sha256 $source) -ne $module.newSha) { throw 'Cambió un módulo del paquete verificado.' }
        [pscustomobject]@{ name = $module.name; source = $source; target = $target; oldSha = $module.oldSha; newSha = $module.newSha }
    }
)

function Get-InputFile([string] $Name, [string] $Hash, [string] $Directory) {
    if ($Name -cnotmatch '^[a-z0-9_-]+\.json(?:\.orientation\.json)?$' -or $Hash -cnotmatch '^[A-Fa-f0-9]{64}$') {
        throw 'El nombre o SHA del plan no es válido.'
    }
    Assert-PrivatePath $Directory Container
    $source = Join-Path $package $Name
    $target = Join-Path $Directory $Name
    Assert-PrivatePath $source Leaf
    Assert-PrivatePath $target Leaf -Optional
    if ((Get-Sha256 $source) -ne $Hash -or ((Test-Path -LiteralPath $target) -and (Get-Sha256 $target) -ne $Hash)) {
        throw 'Cambió un plan o su destino ya contiene una revisión distinta.'
    }
    [pscustomobject]@{ name = $Name; source = $source; target = $target; newSha = $Hash }
}

if ($manifest.deliveryPlan.name -cnotmatch '^[a-z0-9_-]+\.json$') { throw 'Falta el plan nombrado de XGestión.' }
$plan = Get-InputFile $manifest.deliveryPlan.name $manifest.deliveryPlan.sha256 (Join-Path $live 'xgestion-deliveries')
$inputs = @($plan)
$additionalPlan = $null
if ($manifest.additionalDeliveryPlan) {
    if ($manifest.additionalDeliveryPlan.name -cnotmatch '^[a-z0-9_-]+\.json$' -or
        $manifest.additionalDeliveryPlan.name -ceq $plan.name) { throw 'El segundo plan de XGestión no es válido.' }
    $additionalPlan = Get-InputFile $manifest.additionalDeliveryPlan.name $manifest.additionalDeliveryPlan.sha256 (Join-Path $live 'xgestion-deliveries')
    $inputs += $additionalPlan
}
$qaEvidencePlan = $null
if ($manifest.qaEvidenceRequest) {
    if ($manifest.qaEvidenceRequest.name -cnotmatch '^[a-z0-9_-]+\.json$') {
        throw 'El nombre del pedido de evidencia de QA no es válido.'
    }
    $qaEvidencePlan = Get-InputFile $manifest.qaEvidenceRequest.name $manifest.qaEvidenceRequest.sha256 (Join-Path $live 'qa-evidence-plans')
    $inputs += $qaEvidencePlan
}
if ($manifest.pdfSidecar) {
    $pdfDirectory = Join-Path $live 'backend-pdf-plans'
    $pdfPlanName = $manifest.pdfSidecar.planName
    if ($pdfPlanName -cnotmatch '^[a-z0-9_-]+\.json$') { throw 'El plan de diagnóstico del PDF no es válido.' }
    Assert-PrivatePath (Join-Path $pdfDirectory $pdfPlanName) Leaf
    $inputs += Get-InputFile "$pdfPlanName.orientation.json" $manifest.pdfSidecar.sha256 $pdfDirectory
}

$gate = @'
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
const [root, cardId, entryActionId, commit, parkedId, parkedPin, integrationSha] = process.argv.slice(2);
const expectedEffects = new Set(['jar-seal', 'jar-drive', 'jar-ftps', 'qa-comment', 'qa-move',
  'installer-seal', 'installer-drive', 'installer-ftps']);
const jobs = new DatabaseSync(join(root, 'jobs.sqlite'), { readOnly: true, timeout: 3000 });
const deliveries = new DatabaseSync(join(root, 'deliveries.sqlite'), { readOnly: true, timeout: 3000 });
const readJson = (...parts) => JSON.parse(readFileSync(join(root, ...parts), 'utf8').replace(/^\uFEFF/, ''));
function parkedBeforeRelease(job) {
  if (job.id !== parkedId || job.phase !== 'prepared' || !job.resource) return false;
  const card = JSON.parse(job.card);
  const prepared = JSON.parse(job.prepared);
  const proof = JSON.parse(job.receipt);
  if (card.source !== 'xgestion' || prepared?.repository !== 'darioravello89/xgestion2' ||
      prepared.checkout !== job.resource || prepared.pin !== parkedPin || proof?.pin !== parkedPin || proof.commit ||
      !Array.isArray(proof.files) || !proof.files.length) return false;
  const config = readJson('executor.json');
  // Keep the reservation across restart for a parked preparation or an exact staged merge.
  // Other plans with asynchronous effects must finish under the current runner.
  for (const folder of ['xgestion-deliveries', 'decision-plans']) {
    const key = folder === 'xgestion-deliveries' ? 'xgestionDeliveries' : 'decisionPlans';
    for (const name of config[key] ?? []) {
      if (!/^[a-z0-9_-]+\.json$/.test(name)) return false;
      const plan = readJson(folder, name);
      if (plan.cardId !== card.cardId || plan.entryActionId !== card.entryActionId) continue;
      const operations = join('xgestion-operations', createHash('sha256').update(parkedId).digest('hex'));
      if (folder !== 'xgestion-deliveries' || integrationSha === '-' || plan.dependsOn?.cardId !== cardId ||
          plan.dependsOn?.entryActionId !== entryActionId || plan.dependsOn?.branch !== 'release/189-lts' ||
          ['push-intent.json', 'push-verified.json'].some(file => existsSync(join(root, operations, file)))) return false;
      const report = readFileSync(join(root, operations, 'verified-integration.json'));
      if (createHash('sha256').update(report).digest('hex') !== integrationSha) return false;
      const staged = JSON.parse(report);
      const local = readJson(operations, 'prepared-commit.json');
      const conflict = readJson(operations, 'merge-conflicts.json');
      if (!staged.reviewedRestobarCashClose || staged.predecessor !== commit || local.pin !== parkedPin ||
          staged.localCommit !== local.commit || conflict.localCommit !== local.commit || conflict.predecessor !== commit) return false;
    }
  }
  return true;
}
try {
  if (jobs.prepare('PRAGMA application_id').get().application_id !== 0x57414c56 ||
      deliveries.prepare('PRAGMA application_id').get().application_id !== 0x5741444c)
    throw new Error('Unrecognized journals');
  const predecessor = jobs.prepare('SELECT phase, receipt FROM jobs WHERE id=?').get(`${cardId}:${entryActionId}`);
  const writes = jobs.prepare("SELECT id,phase,resource,card,prepared,receipt FROM jobs WHERE resource IS NOT NULL OR phase IN ('running','uncertain','adopting','approval_sending')").all()
    .some(job => !parkedBeforeRelease(job));
  const pending = deliveries.prepare('SELECT 1 FROM plans WHERE closed<>1 LIMIT 1').get();
  const matching = deliveries.prepare('SELECT key, scope, closed FROM plans').all().filter(row => {
    const scope = JSON.parse(row.scope);
    return scope.cardId === cardId && scope.entryActionId === entryActionId && scope.commit === commit &&
      /^release\/\d{3}-lts$/.test(scope.branch);
  });
  const delivery = matching.length === 1 ? matching[0] : null;
  const effects = delivery && deliveries.prepare('SELECT step, state, receipt FROM effects WHERE plan=?').all(delivery.key);
  if (predecessor?.phase === 'delivered' && JSON.parse(predecessor.receipt).xgestionDelivery?.commit === commit &&
      delivery?.closed === 1 && effects?.length === expectedEffects.size &&
      effects.every(effect => expectedEffects.delete(effect.step) && effect.state === 'verified' &&
        JSON.parse(effect.receipt)?.commit === commit) && !writes && !pending) process.stdout.write('IDLE');
} finally {
  jobs.close();
  deliveries.close();
}
'@

function Confirm-Idle {
    $parkedId = if ($parked) { "$($parked.cardId):$($parked.entryActionId)" } else { '-' }
    $parkedPin = if ($parked) { $parked.pin } else { '-' }
    $integrationSha = if ($parked.stagedIntegrationSha256) { $parked.stagedIntegrationSha256 } else { '-' }
    $allowed = $gate | & $node --disable-warning=ExperimentalWarning --input-type=module - $live $predecessor.cardId $predecessor.entryActionId $predecessor.commit $parkedId $parkedPin $integrationSha
    $LASTEXITCODE -eq 0 -and $allowed -ceq 'IDLE'
}

function Get-Runner {
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
        $_.ExecutablePath -ieq $node -and $_.CommandLine -match '(?i)\blive\.mjs(?:[" ]|$)' -and
        $_.CommandLine -notmatch '--verify-configuration'
    }
}

function Confirm-Authority {
    $guard = Join-Path $runner 'Test-LegacyInactive.ps1'
    Assert-PrivatePath $guard Leaf
    (Get-ScheduledTask -TaskName 'XSoft-Workflow-Coordinator' -TaskPath '\').State -eq 'Disabled' -and
        (& $powershell -NoProfile -NonInteractive -File $guard) -ceq 'WORKFLOWAPP_EXCLUSIVE'
}

function Confirm-RunnerTask {
    $scheduled = Get-ScheduledTask -TaskName $runnerTask -TaskPath '\'
    $actions = @($scheduled.Actions)
    $launch = Join-Path $runner 'Run-WorkflowApp.ps1'
    $settings = $scheduled.Settings
    $expectedArguments = '-NoProfile -NonInteractive -WindowStyle Hidden -File "{0}" -Node "{1}"' -f $launch, $node
    if ($scheduled.State -ne 'Running' -or $actions.Count -ne 1 -or $actions[0].Execute -ine $powershell -or
        $actions[0].WorkingDirectory -ine $runner -or $actions[0].Arguments -ine $expectedArguments -or
        $settings.MultipleInstances -ne 'IgnoreNew') {
        throw 'Cambió la definición de la tarea del ejecutor.'
    }
}

function Confirm-SelectedPlan {
    $config = Get-Content -LiteralPath $configPath -Encoding utf8 -Raw | ConvertFrom-Json
    $hasDeferral = !$deferral -or @($config.preparationDeferrals | Where-Object {
        $_.cardId -ceq $deferral.cardId -and $_.entryActionId -ceq $deferral.entryActionId
    }).Count -eq 1
    (@($config.xgestionDeliveries) -ccontains $plan.name) -and
        (!$additionalPlan -or @($config.xgestionDeliveries) -ccontains $additionalPlan.name) -and
        (!$qaEvidencePlan -or @($config.qaEvidenceRequests) -ccontains $qaEvidencePlan.name) -and $hasDeferral
}

function Confirm-InstalledFiles {
    Confirm-SelectedPlan
    foreach ($file in $changes + $inputs) {
        Assert-PrivatePath $file.target Leaf
        if ((Get-Sha256 $file.target) -ne $file.newSha) { throw 'Cambió un archivo de la actualización acreditada.' }
    }
}

function Complete-Restart($Pending) {
    if ($Pending.manifestSha256 -ne $manifestSha) { throw 'Cambió el paquete durante la activación.' }
    if (!(Confirm-InstalledFiles)) { throw 'Falta el plan en la configuración del ejecutor.' }
    $since = [DateTimeOffset]::Parse($Pending.at)
    $deadline = (Get-Date).AddSeconds(38)
    do {
        $running = @(Get-Runner)
        if ($running.Count -eq 1 -and $running[0].ProcessId -ne $Pending.oldPid) {
            try {
                $state = Get-Content -LiteralPath (Join-Path $live 'status.json') -Encoding utf8 -Raw | ConvertFrom-Json
                $heartbeat = [DateTimeOffset]$state.heartbeatAt
            } catch { $heartbeat = [DateTimeOffset]::MinValue }
            if ($heartbeat -gt $since -and !$state.authorityWarning) {
                Save-Json $receiptPath @{ installed = $true; oldPid = $Pending.oldPid; pid = $running[0].ProcessId;
                    heartbeatAt = $heartbeat.ToString('o'); manifestSha256 = $manifestSha; at = [DateTimeOffset]::UtcNow.ToString('o') }
                Save-Status 'installed'
                Disable-ScheduledTask -TaskName $TaskName -TaskPath '\' | Out-Null
                return
            }
        }
        Start-Sleep -Milliseconds 600
    } while ((Get-Date) -lt $deadline)
    Save-Status 'waiting-restart-verification'
}

if ($CheckOnly) {
    if (!(Confirm-Idle)) { Save-Status 'waiting-delivery-close'; return }
    if (!(Confirm-Authority)) { Save-Status 'waiting-authority'; return }
    Confirm-RunnerTask
    Save-Status 'idle'
    return
}

$lockPath = Join-Path $package 'activation.lock'
Assert-PrivatePath $lockPath Leaf -Optional
try { $lock = [IO.File]::Open($lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None) }
catch [IO.IOException] { return }
try {
    if (Test-Path -LiteralPath $receiptPath) {
        $record = Get-Content -LiteralPath $receiptPath -Encoding utf8 -Raw | ConvertFrom-Json
        if ($record.manifestSha256 -ne $manifestSha -or !(Confirm-InstalledFiles)) { throw 'Cambió la activación acreditada.' }
        Disable-ScheduledTask -TaskName $TaskName -TaskPath '\' | Out-Null
        return
    }
    if (Test-Path -LiteralPath $readyPath) {
        Complete-Restart (Get-Content -LiteralPath $readyPath -Encoding utf8 -Raw | ConvertFrom-Json)
        return
    }
    if (!(Confirm-Idle)) { Save-Status 'waiting-delivery-close'; return }
    if (!(Confirm-Authority)) { Save-Status 'waiting-authority'; return }
    Confirm-RunnerTask
    $old = @(Get-Runner)
    if ($old.Count -ne 1) { Save-Status 'waiting-runner'; return }
    if ((Get-ScheduledTask -TaskName $TaskName -TaskPath '\').State -ne 'Running') {
        throw 'La activación debe ejecutarse desde su tarea programada.'
    }
    $stamp = [DateTimeOffset]::UtcNow.ToString('yyyyMMddHHmmssfff')
    $backups = @()
    $created = @()
    $stopped = $false
    Disable-ScheduledTask -TaskName $runnerTask -TaskPath '\' | Out-Null
    try {
        if (!(Confirm-Idle) -or !(Confirm-Authority)) { Save-Status 'waiting-delivery-close'; return }
        Stop-ScheduledTask -TaskName $runnerTask -TaskPath '\'
        $stopped = $true
        $deadline = (Get-Date).AddSeconds(12)
        while (@(Get-Runner).Count -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 300 }
        if (@(Get-Runner).Count -or !(Confirm-Idle)) { throw 'El ejecutor no llegó a un punto seguro.' }
        foreach ($file in $changes) {
            if ((Get-Sha256 $file.target) -ne $file.oldSha -or (Get-Sha256 $file.source) -ne $file.newSha) {
                throw 'Cambió el módulo instalado o su reemplazo verificado.'
            }
            $temp = Join-Path $runner ".activate-$stamp-$($file.name)"
            $backup = Join-Path $package "old-$stamp-$($file.name)"
            [IO.File]::Copy($file.source, $temp, $false)
            if ((Get-Sha256 $temp) -ne $file.newSha) { throw 'Falló la copia verificada del módulo.' }
            [IO.File]::Replace($temp, $file.target, $backup)
            $backups += @{ target = $file.target; backup = $backup }
        }
        foreach ($file in $inputs) {
            if ((Get-Sha256 $file.source) -ne $file.newSha) { throw 'Cambió un plan verificado.' }
            if (Test-Path -LiteralPath $file.target) {
                if ((Get-Sha256 $file.target) -ne $file.newSha) { throw 'Ya existe un plan distinto.' }
                continue
            }
            $temp = Join-Path (Split-Path -Parent $file.target) ".activate-$stamp-$($file.name)"
            [IO.File]::Copy($file.source, $temp, $false)
            if ((Get-Sha256 $temp) -ne $file.newSha) { throw 'Falló la copia verificada del plan.' }
            [IO.File]::Move($temp, $file.target)
            $created += $file.target
        }
        $append = @'
import { readFileSync, writeFileSync } from 'node:fs';
const [current, candidate, plan, ...optionalPlans] = process.argv.slice(2);
const [additionalPlan, qaEvidencePlan, deferred] = optionalPlans.map(name => name === '-' ? null : name);
const config = JSON.parse(readFileSync(current, 'utf8').replace(/^\uFEFF/, ''));
if (config.schemaVersion !== 1 || config.publicationAuthorized !== false ||
    config.localPreparation !== true || !Array.isArray(config.xgestionDeliveries)) throw new Error('Unrecognized runner config');
if (!config.xgestionDeliveries.includes(plan)) config.xgestionDeliveries.push(plan);
if (additionalPlan && !config.xgestionDeliveries.includes(additionalPlan)) config.xgestionDeliveries.push(additionalPlan);
if (qaEvidencePlan) {
    config.qaEvidenceRequests ??= [];
    if (!Array.isArray(config.qaEvidenceRequests)) throw new Error('Unrecognized QA evidence requests');
    if (!config.qaEvidenceRequests.includes(qaEvidencePlan)) config.qaEvidenceRequests.push(qaEvidencePlan);
}
if (deferred) {
    config.preparationDeferrals ??= [];
    if (!Array.isArray(config.preparationDeferrals)) throw new Error('Unrecognized preparation deferrals');
    const [cardId, entryActionId] = deferred.split(':');
    if (!config.preparationDeferrals.some(item => item.cardId === cardId && item.entryActionId === entryActionId))
        config.preparationDeferrals.push({ cardId, entryActionId });
}
writeFileSync(candidate, JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
'@
        $configTemp = Join-Path $live ".activate-$stamp-executor.json"
        $configBackup = Join-Path $package "old-$stamp-executor.json"
        $configSha = Get-Sha256 $configPath
        $additionalName = if ($additionalPlan) { $additionalPlan.name } else { '-' }
        $requestName = if ($qaEvidencePlan) { $qaEvidencePlan.name } else { '-' }
        $deferEntry = if ($deferral) { "$($deferral.cardId):$($deferral.entryActionId)" } else { '-' }
        $append | & $node --input-type=module - $configPath $configTemp $plan.name $additionalName $requestName $deferEntry
        if ($LASTEXITCODE -ne 0 -or (Get-Sha256 $configPath) -ne $configSha) { throw 'Cambió la configuración privada durante la activación.' }
        [IO.File]::Replace($configTemp, $configPath, $configBackup)
        $backups += @{ target = $configPath; backup = $configBackup }
        if (!(Confirm-InstalledFiles) -or (& $node $main --verify-configuration) -cne 'WORKFLOWAPP_XGESTION_READY') {
            throw 'El ejecutor no validó el paquete instalado.'
        }
        $pending = @{ manifestSha256 = $manifestSha; oldPid = $old[0].ProcessId; at = [DateTimeOffset]::UtcNow.ToString('o') }
        Save-Json $readyPath $pending
    } catch {
        for ($i = $backups.Count - 1; $i -ge 0; $i--) {
            $entry = $backups[$i]
            [IO.File]::Replace($entry.backup, $entry.target, ($entry.backup + '.rejected'))
        }
        foreach ($target in $created) { [IO.File]::Delete($target) }
        Save-Status 'retry'
        throw
    } finally {
        Enable-ScheduledTask -TaskName $runnerTask -TaskPath '\' | Out-Null
        if ($stopped -and @(Get-Runner).Count -eq 0) { Start-ScheduledTask -TaskName $runnerTask -TaskPath '\' }
    }
    Complete-Restart $pending
} finally {
    $lock.Dispose()
}
