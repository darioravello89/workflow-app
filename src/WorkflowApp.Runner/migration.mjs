import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { captureSources } from './capture.mjs';
import { importCapture, readStatus } from './journal.mjs';
import { projectCapture } from './project.mjs';
import { loadRecoveryPlan } from './recovery-plan.mjs';
import { loadPinnedPolicy, policyRevision } from './pinned-policy.mjs';
import { openRehearsalProvider } from './rehearsal-provider.mjs';
import { prepareRecoveryJournal, readRecoveryStatus, runRecovery, withRecoveryLease } from './recovery.mjs';
import { openDeliverySandbox } from './delivery-sandbox.mjs';

const repo = await realpath(fileURLToPath(new URL('../../', import.meta.url)));
const usage = [
  'migration.mjs audit [--state-dir ruta] [--legacy-root ruta] [--sqlite ruta] [--shutdown-dir ruta] [--observations ruta] [--receipt ruta …]',
  'migration.mjs replay --capture id [--state-dir ruta]',
  'migration.mjs status [--state-dir ruta]',
  'migration.mjs rehearse-prepare|rehearse-run --run-id nombre --capture id --cycle ciclo --card id --commit sha --policy ruta [--state-dir ruta]',
  'migration.mjs rehearse-status --run-id nombre [--state-dir ruta]',
  'migration.mjs rehearse-inspect|rehearse-transports --run-id nombre --capture id --cycle ciclo --card id --commit sha --policy ruta --sandbox-config ruta [--state-dir ruta]',
].join('\n');
class InputError extends Error {}
const captureId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

function includes(parent, child) {
  const offset = relative(parent, child);
  return !offset || (!isAbsolute(offset) && offset !== '..' && !offset.startsWith(`..${sep}`));
}

async function resolveExistingParent(path) {
  try {
    return await realpath(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(await resolveExistingParent(parent), relative(parent, path));
  }
}

async function fileDigest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function assertPrivatePaths(paths) {
  for (const path of paths)
    if (await resolveExistingParent(path) !== path)
      throw new InputError('El ensayo requiere rutas internas del directorio privado.');
}

async function assertPrivateFiles(paths) {
  for (const path of paths) {
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.nlink !== 1) throw new InputError('El ensayo requiere archivos privados sin enlaces.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

async function optionalText(path) {
  try { return await readFile(path, 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

async function rehearse(command, values, state, journal) {
  const name = values['run-id'];
  if (/^[\\/]{2}/.test(state) || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(name ?? '') || values['legacy-root'] || values.sqlite ||
      values['shutdown-dir'] || values.observations || values.receipt)
    throw new InputError('Indicá un --run-id válido y usá solamente el estado privado del ensayo.');
  const workspace = join(state, 'isolated-recovery');
  const run = join(workspace, name);
  const lockPath = join(workspace, 'authority.sqlite');
  const journalPath = join(run, 'recovery.sqlite');
  const providerPath = join(run, 'provider.sqlite');
  const marker = join(run, 'scenario.sha256');
  const databases = [lockPath, journalPath, providerPath];
  const transports = ['rehearse-inspect', 'rehearse-transports'].includes(command);
  if (transports !== Boolean(values['sandbox-config'])) throw new InputError('Indicá --sandbox-config sólo para el ensayo de transportes.');
  await assertPrivatePaths([workspace, run, ...databases, marker]);
  await assertPrivateFiles([marker, ...databases.flatMap(path => ['', '-wal', '-shm', '-journal'].map(suffix => path + suffix))]);

  if (command === 'rehearse-status') {
    if (values.capture || values.cycle || values.card || values.commit || values.policy)
      throw new InputError('rehearse-status usa solamente --run-id y el directorio de estado.');
    const status = readRecoveryStatus(journalPath);
    return { ...status, prepared: /^[a-f0-9]{64}$/.test(await optionalText(marker) ?? '') ||
      status.operations.some(op => op.state !== 'pending') };
  }
  if (!captureId.test(values.capture ?? '') || !values.cycle || !values.card || !values.commit || !values.policy)
    throw new InputError('Indicá la captura, la tanda, la tarjeta, el SHA y el archivo de política fijado.');

  const archived = loadRecoveryPlan(journal, values.capture, { cycleId: values.cycle, cardId: values.card, commit: values.commit });
  const advanceCycle = await loadPinnedPolicy(resolve(values.policy));
  if (transports) {
    const configPath = resolve(values['sandbox-config']);
    const info = await lstat(configPath);
    if (configPath !== await realpath(configPath) || !info.isFile() || info.nlink !== 1 || info.size > 65_536 ||
        /^[\\/]{2}/.test(configPath) || includes(repo, configPath))
      throw new InputError('La configuración de ensayo debe ser un archivo local privado fuera del repositorio.');
    const bytes = await readFile(configPath);
    const config = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
    const python = process.env.WORKFLOWAPP_FTPS_PYTHON;
    if (!python || !isAbsolute(python) || /^[\\/]{2}|[\r\n\0]/.test(python))
      throw new InputError('Configurá WORKFLOWAPP_FTPS_PYTHON con la ruta local absoluta del intérprete de ensayo.');
    const configuredPython = config?.ftps?.pythonExecutable;
    if (configuredPython !== undefined && (typeof configuredPython !== 'string' ||
        !isAbsolute(configuredPython) || relative(python, configuredPython) !== ''))
      throw new InputError('El intérprete FTPS del JSON debe coincidir con WORKFLOWAPP_FTPS_PYTHON.');
    const provider = await openDeliverySandbox({ scope: archived.scope,
      config: { ...config, ftps: { ...config.ftps, pythonExecutable: await realpath(python) } } });
    if (command === 'rehearse-inspect') {
      const operations = [];
      for (const operation of archived.operations)
        operations.push({ kind: operation.kind, state: (await provider.observe(operation)).state });
      return { mode: 'transport-rehearsal', executionAuthorized: false, inspectionOnly: true, operations };
    }
    const plan = { ...archived, scenario: 'loopback-transports', policyRevision,
      sandboxDigest: createHash('sha256').update(bytes).digest('hex'),
      operations: archived.operations.map(op => ({ ...op, archivedEvidenceStatus: op.evidenceStatus, evidenceStatus: 'uncertain' })) };
    await mkdir(run, { recursive: true, mode: 0o700 });
    return { ...await runRecovery({ lockPath, journalPath, plan, provider, advanceCycle }),
      mode: 'transport-rehearsal', policyRevision };
  }

  const earlier = archived.operations.slice(0, -1);
  if (earlier.some(op => op.evidenceStatus !== 'verified-local'))
    throw new InputError('El ensayo pos-QA requiere evidencia previa del JAR, QA y el destino Drive del instalador.');
  const plan = { ...archived, scenario: 'post-qa-installer-ftps', policyRevision,
    operations: archived.operations.map(op => op.kind === 'installer-ftps'
      ? { ...op, archivedEvidenceStatus: op.evidenceStatus, evidenceStatus: 'uncertain' } : op) };
  const fingerprint = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
  if (command === 'rehearse-prepare') {
    await mkdir(run, { recursive: true, mode: 0o700 });
    return withRecoveryLease(lockPath, async () => {
      const existing = await optionalText(marker);
      if (existing && existing !== fingerprint) throw new InputError('El nombre del ensayo ya tiene otro alcance.');
      prepareRecoveryJournal(journalPath, plan);
      const started = readRecoveryStatus(journalPath).operations.some(op => op.state !== 'pending');
      const provider = openRehearsalProvider(providerPath);
      try {
        for (const op of earlier) {
          const current = await provider.observe(op);
          if (current.state === 'unknown') throw new InputError('La evidencia simulada del proveedor no coincide.');
          if (current.state === 'absent') {
            if (existing || started) throw new InputError('Falta un comprobante del ensayo ya preparado.');
            provider.seed(op);
          }
        }
        if (!existing) {
          const staging = join(run, `scenario-${randomUUID()}.tmp`);
          await writeFile(staging, fingerprint, { flag: 'wx', mode: 0o600, flush: true });
          await rename(staging, marker);
        }
        return { mode: 'rehearsal', executionAuthorized: false, prepared: true,
          scenario: plan.scenario, seededEffects: earlier.length, simulatedWrites: provider.count() };
      } finally { provider.close(); }
    });
  }

  if (await optionalText(marker) !== fingerprint)
    throw new InputError('El alcance cambió. Prepará un ensayo con otro nombre.');
  await lstat(providerPath);
  const result = await runRecovery({ lockPath, journalPath, plan, advanceCycle,
    openProvider: () => openRehearsalProvider(providerPath) });
  return { ...result, policyRevision };
}

async function verifyCapture(capture, state) {
  const path = await realpath(capture.directory);
  if (!Array.isArray(capture.files) || !capture.files.length || !includes(state, path) || path === state)
    throw new InputError('La captura debe quedar dentro del estado privado del ensayo.');
  for (const file of capture.files) {
    if (typeof file.name !== 'string' || !file.name.split('/').every(piece =>
      /^[a-z0-9_. -]+$/i.test(piece) && !/[. ]$/.test(piece))) {
      throw new InputError('El manifiesto contiene una ruta inválida.');
    }
    const target = join(path, ...file.name.split('/'));
    const entry = await lstat(target);
    if (!entry.isFile() || !includes(path, await realpath(target)) || entry.size !== file.bytes ||
        await fileDigest(target) !== file.sha256) {
      throw new InputError('El contenido de la captura no coincide con su manifiesto.');
    }
  }
}

async function main(args) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      'state-dir': { type: 'string' },
      'legacy-root': { type: 'string' },
      sqlite: { type: 'string' },
      'shutdown-dir': { type: 'string' },
      observations: { type: 'string' },
      capture: { type: 'string' },
      receipt: { type: 'string', multiple: true },
      'run-id': { type: 'string' },
      cycle: { type: 'string' },
      card: { type: 'string' },
      commit: { type: 'string' },
      policy: { type: 'string' },
      'sandbox-config': { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const [command] = positionals;
  const rehearsalCommands = ['rehearse-prepare', 'rehearse-run', 'rehearse-status', 'rehearse-inspect', 'rehearse-transports'];
  if (positionals.length !== 1 || !['audit', 'replay', 'status', ...rehearsalCommands].includes(command))
    throw new InputError(usage);

  const appData = process.env.LOCALAPPDATA;
  if (!values['state-dir'] && !appData)
    throw new InputError('Indicá --state-dir para conservar el ensayo fuera del repositorio.');
  const state = await resolveExistingParent(resolve(values['state-dir'] ?? join(appData, 'WorkflowApp', 'migration')));
  if (includes(repo, state) || includes(state, repo))
    throw new InputError('El estado del ensayo debe quedar fuera del repositorio.');
  const journal = join(state, 'migration.sqlite');
  if ((await resolveExistingParent(journal)) !== journal)
    throw new InputError('La ruta del diario debe ser local al estado privado.');

  if (rehearsalCommands.includes(command)) {
    console.log(JSON.stringify(await rehearse(command, values, state, journal), null, 2));
    return;
  }
  if (values['run-id'] || values.cycle || values.card || values.commit || values.policy || values['sandbox-config']) throw new InputError(usage);

  if (command !== 'audit') {
    if (values['legacy-root'] || values.sqlite || values['shutdown-dir'] || values.observations || values.receipt)
      throw new InputError('status y replay usan exclusivamente el estado local del ensayo.');
    if (command === 'replay') {
      if (!captureId.test(values.capture ?? ''))
        throw new InputError('Indicá un ID de captura válido.');
      const directory = join(state, 'captures', values.capture);
      if ((await realpath(directory)) !== directory)
        throw new InputError('La captura debe estar en el directorio privado del ensayo.');
      const manifestPath = join(directory, 'manifest.json');
      if ((await realpath(manifestPath)) !== manifestPath)
        throw new InputError('El manifiesto debe pertenecer a la captura indicada.');
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      if (manifest.id !== values.capture) throw new InputError('El ID del manifiesto no coincide.');
      const inserted = await stage({ ...manifest, directory }, state, journal);
      console.log(JSON.stringify({ ...readStatus(journal), replayedCaptureId: manifest.id, inserted }, null, 2));
    } else {
      if (values.capture) throw new InputError(usage);
      console.log(JSON.stringify(readStatus(journal) ?? { mode: 'rehearsal', executionAuthorized: false, captureId: null }, null, 2));
    }
    return;
  }

  if (values.capture) throw new InputError(usage);
  const legacyRoot = await realpath(resolve(values['legacy-root'] ?? join(homedir(), '.codex-tools', 'workflow')));
  const sqlitePath = await realpath(resolve(values.sqlite ?? join(legacyRoot, 'state.sqlite')));
  if (includes(legacyRoot, state) || includes(state, legacyRoot) || includes(state, sqlitePath))
    throw new InputError('El estado nuevo debe quedar fuera de las fuentes del coordinador.');
  const shutdownHint = values['shutdown-dir'] ?? (appData && join(appData, 'WorkflowApp', 'one-shot-shutdown'));
  let shutdownDirectory;
  if (shutdownHint) {
    try { shutdownDirectory = await realpath(shutdownHint); }
    catch (error) { if (error.code !== 'ENOENT' || values['shutdown-dir']) throw error; }
    if (shutdownDirectory && (includes(shutdownDirectory, state) || includes(state, shutdownDirectory)))
      throw new InputError('El estado nuevo debe quedar fuera del directorio de apagado.');
  }
  const evidencePaths = await Promise.all((values.receipt ?? []).map(path => realpath(resolve(path))));
  const observationHint = values.observations ?? (appData && join(appData, 'WorkflowApp', 'observations.json'));
  let observationPath;
  if (observationHint) {
    try { observationPath = await realpath(resolve(observationHint)); }
    catch (error) { if (error.code !== 'ENOENT' || values.observations) throw error; }
  }
  if ((observationPath && includes(state, observationPath)) || evidencePaths.some(path => includes(state, path)))
    throw new InputError('Las fuentes de observación y recibos deben quedar fuera del estado nuevo.');
  await mkdir(state, { recursive: true, mode: 0o700 });
  const capture = await captureSources({ legacyRoot, stateDirectory: state, sqlitePath, shutdownDirectory, observationPath, evidencePaths });
  await stage(capture, state, journal);
  console.log(JSON.stringify(readStatus(journal), null, 2));
}

async function stage(capture, state, journal) {
  await verifyCapture(capture, state);
  const projection = await projectCapture(capture);
  return importCapture(journal, capture, projection);
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  const report = error instanceof InputError ? error.message
    : 'El ensayo se detuvo al leer o verificar las fuentes. Revisá la captura privada y los prerrequisitos.';
  console.error(['RECOVERY_BUSY', 'RECOVERY_POLICY_MISMATCH'].includes(error.code) ? error.message : report);
  process.exitCode = 1;
}
