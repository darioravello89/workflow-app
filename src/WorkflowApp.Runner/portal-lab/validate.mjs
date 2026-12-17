import { randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { access, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withRecoveryLease } from '../recovery.mjs';
import { assertPortalCheckout, materializeCanonicalSources } from './checkout.mjs';
import { contableTests, startContable, verifyContableClosed } from './contable.mjs';
import { verifyPortalValidationProof } from './proof.mjs';
import { backendFixtureFiles, journalTests, prepareWindowsFixtures, runJournal } from './windows-fixtures.mjs';
import { createWindowsLabs, fail, reconcileWindowsLab } from './windows-lab.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const shaRE = /^[0-9a-f]{40}$/;
const selectorInput = { repoId: 'portal', mode: 'auto' };

function isWithin(root, path) {
  const suffix = relative(root, path);
  return suffix && !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith(`..${sep}`);
}

async function json(path) {
  return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
}

async function optionalJson(path) {
  try { return await json(path); } catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

async function writeJson(path, data) {
  const temporary = `${path}-${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  await rename(temporary, path);
}

function absolute(path) {
  if (!isAbsolute(path ?? '') || /[\r\n\0]/.test(path) || path.startsWith('\\\\'))
    throw fail('PORTAL_LAB_CONFIGURATION', 'Una ruta del laboratorio no es absoluta y local.');
  return resolve(path);
}

async function registeredFile(path) {
  if (!(await lstat(path)).isFile() || relative(await realpath(path), path) !== '')
    throw fail('PORTAL_LAB_CONFIGURATION', 'Un insumo del laboratorio no es un archivo regular propio de su instalación.');
  return path;
}

async function registeredDirectory(path) {
  const canonical = await realpath(path);
  if (relative(canonical, path) !== '' || !(await lstat(path)).isDirectory())
    throw fail('PORTAL_LAB_CONFIGURATION', 'Un directorio del laboratorio no corresponde a su ruta instalada.');
  return canonical;
}

async function checkedTools(config) {
  if (!config || config.verifiedAt && !Number.isFinite(Date.parse(config.verifiedAt)))
    throw fail('PORTAL_LAB_CONFIGURATION', 'Falta la instalación local de herramientas para XPortal.');
  try {
    const tools = { ...config };
    for (const key of ['mariaBin', 'fixturePackage', 'backendFixtureRoot']) tools[key] = await registeredDirectory(absolute(config[key]));
    for (const key of ['phpExe', 'curlStubIni', 'qa25264Setup']) tools[key] = await registeredFile(absolute(config[key]));
    tools.phpIni = await registeredFile(join(dirname(tools.phpExe), 'php.ini'));
    const pf = execFileSync(tools.phpExe, ['-r', `foreach(['mysqli','pdo_mysql','pdo_sqlite','zip','curl','bcmath'] as $ext) if(!extension_loaded($ext)) exit(1); echo php_ini_loaded_file();`],
      { encoding: 'utf8', windowsHide: true, timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (!pf || relative(absolute(pf), tools.phpIni) !== '') throw fail('PORTAL_LAB_CONFIGURATION', 'PHP no carga el perfil local de XPortal.');
    tools.powerShell = await registeredFile(absolute(config.powerShell || join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')));
    if (!tools.contable) throw new Error('Contable');
    return tools;
  } catch { throw fail('PORTAL_LAB_CONFIGURATION', 'Faltan herramientas o fixtures sintéticos registrados para XPortal.'); }
}

async function profileHash(tools) {
  const sources = ['validate.mjs', 'checkout.mjs', 'windows-lab.mjs', 'windows-fixtures.mjs', 'contable.mjs', 'proof.mjs',
    'contable-lab.sh', 'contable-fixture.php', 'seed-commercial-catalog.cjs', 'journal-migration.sql', 'mc-history-seed.sql'];
  const paths = [...sources.map(path => join(here, path)), tools.qa25264Setup, tools.phpExe, tools.phpIni, tools.curlStubIni,
    join(tools.fixturePackage, 'assets/estructura-sin-datos.json'),
    join(tools.fixturePackage, 'backend/build/utils/encriptador.js'),
    join(tools.fixturePackage, 'backend/node_modules/mysql/package.json'),
    ...['mariadbd.exe', 'mariadb-install-db.exe'].map(name => join(tools.mariaBin, name)),
    ...backendFixtureFiles.map(name => join(tools.backendFixtureRoot, name))];
  const identity = await Promise.all(paths.map(async path => digest(await readFile(await registeredFile(path)))));
  return digest(JSON.stringify([identity, tools.contable]));
}

function scopedEnv(values) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  };
}

function clearInheritedEnvironment() {
  const allowed = new Set(['ALLUSERSPROFILE', 'APPDATA', 'COMPUTERNAME', 'COMSPEC', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA',
    'NUMBER_OF_PROCESSORS', 'OS', 'PATH', 'PATHEXT', 'PROCESSOR_ARCHITECTURE', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
    'PSMODULEPATH', 'PUBLIC', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'TMP', 'USERNAME', 'USERPROFILE', 'WINDIR']);
  for (const key of Object.keys(process.env)) if (!allowed.has(key.toUpperCase())) delete process.env[key];
}

function processExists(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw fail('PORTAL_LAB_CLEANUP', 'El recibo de recuperación carece de PID válido.');
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

function verifiedTempRoot(tempRoot, tempParent) {
  return typeof tempRoot === 'string' && /^wfportal-[A-Za-z0-9]{6}$/.test(basename(tempRoot)) &&
    relative(dirname(tempRoot), tempParent) === '';
}

async function removeTempRoot(tempRoot, tempParent) {
  if (!verifiedTempRoot(tempRoot, tempParent)) throw fail('PORTAL_LAB_CLEANUP', 'La carpeta descartable no pertenece al laboratorio.');
  const stats = await lstat(tempRoot).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!stats) return;
  await registeredDirectory(tempRoot);
  await rm(tempRoot, { recursive: true, force: true, maxRetries: 3 });
}

async function recoverPrevious(active, tools, tempParent, cacheRoot, expected) {
  const previous = await optionalJson(active);
  if (!previous) return null;
  if (processExists(previous.pid)) throw fail('PORTAL_LAB_BUSY', 'La validación anterior todavía está activa.');
  if (!verifiedTempRoot(previous.tempRoot, tempParent) || !Array.isArray(previous.windows) ||
    (expected && (previous.commit !== expected.commit || previous.attemptDir !== expected.attemptDir)))
    throw fail('PORTAL_LAB_CLEANUP', 'El recibo del laboratorio anterior no permite verificar su identidad.');
  await reconcileWindowsLab({ tempRoot: previous.tempRoot, tool: tools, entries: previous.windows });
  if (previous.contable && previous.contable.phase !== 'stopped')
    await verifyContableClosed({ tools: tools.contable, contable: previous.contable });
  if (previous.nativeLock) {
    if (!isWithin(cacheRoot, previous.nativeLock) || dirname(previous.nativeLock) !== cacheRoot || !/^[a-f0-9]{64}\.lock$/.test(basename(previous.nativeLock)))
      throw fail('PORTAL_LAB_CLEANUP', 'El lock del selector anterior no pertenece a esta instalación.');
    const owner = await optionalJson(previous.nativeLock);
    if (owner?.pid !== undefined) {
      if (owner.pid !== previous.pid || processExists(owner.pid)) throw fail('PORTAL_LAB_BUSY', 'El selector anterior sigue ocupado.');
      await unlink(previous.nativeLock);
    }
  }
  if (previous.closingLock) {
    if (!isWithin(cacheRoot, previous.closingLock) || basename(previous.closingLock) !== 'checks.lock')
      throw fail('PORTAL_LAB_CLEANUP', 'El lock de controles anterior no pertenece a esta instalación.');
    await unlink(previous.closingLock).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  await removeTempRoot(previous.tempRoot, tempParent);
  const proof = { schemaVersion: 1, commit: previous.commit, teardownVerified: true, windows: previous.windows.length,
    contable: Boolean(previous.contable), recoveredAt: new Date().toISOString() };
  if (previous.attemptDir && relative(dirname(previous.attemptDir), dirname(cacheRoot)) === '' &&
      relative(await registeredDirectory(previous.attemptDir), previous.attemptDir) === '')
    await writeJson(join(previous.attemptDir, 'cleanup.json'), proof);
  else if (expected) await writeJson(join(expected.attemptDir, 'cleanup.json'), proof);
  await unlink(active);
  return proof;
}

async function saveSpecialResult(attempt, name, file, evidence) {
  const path = `tests/${name}.json`;
  const report = { testFiles: [file], summary: { tests: 1, executed: 1, failures: 0, errors: 0, skipped: 0 }, countUnit: 'scripts' };
  await writeFile(join(attempt, path), JSON.stringify({ ...report, evidence }), { flag: 'wx', mode: 0o600 });
  return { ...report, path };
}

async function runLabForPlan({ request, context, tools, windows, state, save, modules, tempRoot, runDir }) {
  const { repoRoot, commit } = request;
  const { attempt, plan } = context;
  const { execute, runNative } = modules;
  assertPortalCheckout(repoRoot, commit);
  const selected = plan.testFiles;
  const special = [];
  const ownSessions = [];
  const present = contableTests.filter(file => selected.includes(file));
  const restore = scopedEnv({ TEMP: tempRoot, TMP: tempRoot });
  try {
    if (present.length) {
      const lab = await startContable({ tools: tools.contable, repoRoot, commit, runDir, onState: async record => {
        state.contable = record; await save();
      } });
      try {
        for (const [index, file] of present.entries()) {
          const log = join(runDir, `contable-${index}.log`);
          const evidence = await lab.test(file, log);
          special.push(await saveSpecialResult(attempt, `contable-${index}`, file, { ...evidence, log }));
        }
      } finally { await lab.close(); }
    }
    for (const file of selected.filter(file => journalTests.has(file))) {
      const id = basename(file, '.php');
      const log = join(runDir, `${id}.log`);
      await runJournal(windows, { tools, repoRoot, runDir, execute }, file, log);
      special.push(await saveSpecialResult(attempt, id, file, { log }));
    }
    const normal = selected.filter(file => !present.includes(file) && !journalTests.has(file));
    if (!normal.length) return { reports: special };
    const fixtures = await prepareWindowsFixtures(windows, { tools, repoRoot, runDir, ownSessions }, normal);
    const reset = scopedEnv(fixtures.env);
    try {
      const result = await runNative({ ...context, plan: { ...plan, testFiles: normal } });
      return { reports: [...special, ...result.reports] };
    } finally { reset(); }
  } finally {
    restore();
    for (const path of ownSessions) await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

async function loadModules(workflowRoot) {
  const load = async relative => await import(pathToFileURL(await registeredFile(join(workflowRoot, 'src', relative))).href);
  return Object.assign({}, await load('validation-runtime.mjs'), await load('validation-adapters.mjs'),
    await load('validation-checks.mjs'), { hash: (await load('common.mjs')).hash });
}

async function runAttempt(request, tools, cacheRoot, tempParent) {
  const { attemptDir, repoRoot, commit, workflowRoot } = request;
  const active = join(cacheRoot, 'active-laboratory.json');
  await recoverPrevious(active, tools, tempParent, cacheRoot);
  const current = await optionalJson(join(attemptDir, 'validation.json'));
  if (current) {
    if (!await verifyPortalValidationProof(current, { cacheRoot, commit }))
      throw fail('PORTAL_LAB_RECEIPT', 'El recibo previo corresponde a otra validación.');
    return;
  }
  const runDir = join(attemptDir, `run-${randomUUID()}`);
  await mkdir(runDir);
  const tempRoot = await mkdtemp(join(tempParent, 'wfportal-'));
  const state = { schemaVersion: 1, pid: process.pid, commit, tempRoot, attemptDir, windows: [], phase: 'preparing' };
  const save = async () => {
    await writeJson(active, state);
    await writeJson(join(runDir, 'runtime.json'), state);
  };
  await save();
  let windows;
  let teardownVerified = false;
  try {
    assertPortalCheckout(repoRoot, commit);
    await writeJson(join(runDir, 'checkout-inputs.json'), await materializeCanonicalSources(repoRoot, commit));
    const modules = await loadModules(workflowRoot);
    const profile = await profileHash(tools);
    Object.assign(process.env, { XSOFT_PHP_PATH: tools.phpExe, XSOFT_PHP_CURL_STUB_INI: tools.curlStubIni, XSOFT_PORTAL_LAB_PROFILE_SHA: profile });
    const input = { ...selectorInput, repoRoot, cacheRoot, dependencyInputs: { portalLab: profile } };
    const expected = await modules.createValidationPlan(input);
    state.nativeLock = join(cacheRoot, `${modules.hash(expected.snapshot.repoRoot)}.lock`);
    state.phase = 'running-tests';
    await save();
    const result = await modules.validateRepository(input, { run: async context => {
      if (context.snapshot.commit !== commit || context.snapshot.branch !== 'master') throw fail('PORTAL_LAB_CHECKOUT', 'El selector recibió otro SHA.');
      state.nativeAttempt = context.attempt;
      await save();
      windows = await createWindowsLabs({ tools, tempRoot, runDir, onEntry: async entry => {
        const position = state.windows.findIndex(old => old.id === entry.id);
        if (position < 0) state.windows.push({ ...entry }); else state.windows[position] = { ...entry };
        await save();
      } });
      try { return await runLabForPlan({ request, context, tools, windows, state, save, modules, tempRoot, runDir }); }
      finally { await windows.close(); }
    } });
    const evidence = await json(result.receipt);
    const counts = evidence.coverageSummary || evidence.summary;
    const covered = new Set(evidence.reports.flatMap(report => report.testFiles));
    if (evidence.status !== 'passed' || evidence.snapshot.commit !== commit || evidence.snapshot.branch !== 'master' ||
      !counts.executed || counts.executed !== counts.tests || counts.skipped || counts.errors || counts.failures ||
      covered.size !== evidence.snapshot.tests.length || !evidence.snapshot.tests.every(path => covered.has(path)))
      throw fail('PORTAL_LAB_COVERAGE', 'La validación quedó incompleta o tuvo pruebas omitidas.');
    if (profile !== await profileHash(tools)) throw fail('PORTAL_LAB_CONFIGURATION', 'Cambió el perfil de herramientas y fixtures durante la ejecución.');
    if (state.windows.some(entry => !entry.cleanupVerified) || state.contable && state.contable.phase !== 'stopped')
      throw fail('PORTAL_LAB_CLEANUP', 'Quedan recursos descartables sin cierre verificado.');
    teardownVerified = true;
    const closeContext = { snapshot: evidence.snapshot, catalog: expected.catalog, plan: result };
    const identity = await modules.closingChecksIdentity(closeContext);
    const closingKey = modules.hash([result.inputFingerprint, identity.fingerprint]);
    state.closingLock = join(dirname(result.receipt), 'closing-checks', closingKey, 'checks.lock');
    state.phase = 'closing-checks';
    await save();
    const proof = await modules.ensureClosingChecks(closeContext, { receipt: result.receipt });
    const closing = await modules.verifyClosingChecks(proof, result.inputFingerprint, proof.recipesFingerprint, expected.catalog.checks);
    assertPortalCheckout(repoRoot, commit);
    const finished = { schemaVersion: 1, commit, branch: 'master', status: 'passed', tests: counts,
      checks: closing.checks.map(({ id, status, log, sha256 }) => ({ id, status, log, sha256 })), teardownVerified,
      nativeReceipt: result.receipt, nativeSha256: await modules.fileHash(result.receipt), closingReceipt: proof.path,
      closingSha256: proof.sha256, fingerprint: result.inputFingerprint, profile, coverageMode: evidence.mode,
      fixtureRun: runDir, finishedAt: new Date().toISOString() };
    await writeJson(join(attemptDir, 'validation.json'), finished);
    await writeJson(join(runDir, 'result.json'), finished);
  } catch (error) {
    teardownVerified = !state.windows.some(entry => !entry.cleanupVerified) && (!state.contable || state.contable.phase === 'stopped');
    const code = /^[A-Z][A-Z0-9_]{1,80}$/.test(error.code ?? '') ? error.code : 'PORTAL_LAB_VALIDATION';
    const report = { schemaVersion: 1, commit, status: 'failed', code, phase: state.phase, teardownVerified,
      fixtureRun: runDir, nativeAttempt: state.nativeAttempt, at: new Date().toISOString() };
    await writeJson(join(attemptDir, 'failure.json'), report);
    await writeJson(join(runDir, 'failure.json'), report);
    throw fail(code, 'No se acreditó la validación de XPortal. Consultar los recibos locales del laboratorio.');
  } finally {
    if (teardownVerified) {
      await removeTempRoot(tempRoot, tempParent);
      await unlink(active);
    }
  }
}

async function main() {
  const args = process.argv.slice(2);
  const recoveryOnly = args.includes('--recover-only');
  const [argument, input, ...rest] = args.filter(arg => arg !== '--recover-only');
  if (process.platform !== 'win32' || argument !== '--request' || !input || rest.length || args.length !== (recoveryOnly ? 3 : 2))
    throw fail('PORTAL_LAB_REQUEST', 'El laboratorio requiere un pedido local válido en Windows.');
  clearInheritedEnvironment();
  const request = await json(await registeredFile(absolute(input)));
  if (!shaRE.test(request.commit ?? '')) throw fail('PORTAL_LAB_REQUEST', 'Falta el SHA exacto del producto.');
  for (const key of ['repoRoot', 'attemptDir', 'workflowRoot']) request[key] = await registeredDirectory(absolute(request[key]));
  if (request.repoRoot === request.attemptDir || isWithin(request.repoRoot, request.attemptDir) || !isWithin(request.attemptDir, absolute(input)))
    throw fail('PORTAL_LAB_REQUEST', 'El pedido debe quedar en la carpeta privada del intento fuera del checkout.');
  const cacheRoot = absolute(request.validationCacheRoot || join(dirname(request.attemptDir), 'validation-cache'));
  if (cacheRoot === request.repoRoot || isWithin(request.repoRoot, cacheRoot)) throw fail('PORTAL_LAB_REQUEST', 'El caché de pruebas debe estar fuera del producto.');
  await mkdir(cacheRoot, { recursive: true });
  await registeredDirectory(cacheRoot);
  const tools = await checkedTools(request.tools);
  const tempParent = await realpath(tmpdir());
  await access(tempParent);
  try {
    await withRecoveryLease(join(cacheRoot, 'portal-lab-authority.sqlite'), async () => {
      if (!recoveryOnly) return runAttempt(request, tools, cacheRoot, tempParent);
      const proof = await optionalJson(join(request.attemptDir, 'cleanup.json'));
      if (proof?.commit === request.commit && proof.teardownVerified) return;
      if (!await recoverPrevious(join(cacheRoot, 'active-laboratory.json'), tools, tempParent, cacheRoot, request))
        throw fail('PORTAL_LAB_CLEANUP', 'No existe evidencia operativa del laboratorio anterior.');
    });
  } catch (error) {
    if (error.code === 'RECOVERY_BUSY') throw fail('PORTAL_LAB_BUSY', 'El laboratorio de XPortal ya está validando otra entrega.');
    throw error;
  }
}

main().catch(error => {
  const code = /^[A-Z][A-Z0-9_]{1,80}$/.test(error.code ?? '') ? error.code : 'PORTAL_LAB_VALIDATION';
  console.error(code);
  process.exitCode = code === 'PORTAL_LAB_BUSY' ? 75 : 1;
});
