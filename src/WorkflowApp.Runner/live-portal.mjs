import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, rmdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { verifyPortalValidationProof } from './portal-lab/proof.mjs';

const command = promisify(execFile);
const digest = data => createHash('sha256').update(data).digest('hex');
const sha = /^[a-f0-9]{40}$/;
const trelloId = /^[a-f0-9]{24}$/;
const repository = 'darioravello89/xportal';
const remoteUrl = 'https://github.com/darioravello89/xportal.git';
const noveltyFile = 'application/data/novedades.json';
const maxOutput = 4 * 1024 * 1024;
const inside = (root, file) => {
  const path = relative(root, file);
  return path && !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
};
const localVars = new Set(['path', 'pathext', 'systemroot', 'windir', 'comspec', 'temp', 'tmp',
  'userprofile', 'home', 'homedrive', 'homepath', 'localappdata', 'appdata', 'programdata',
  'programfiles', 'programfiles(x86)', 'systemdrive', 'username', 'userdomain', 'lang', 'lc_all']);
const environment = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => localVars.has(key.toLowerCase())));
const status = (phase, reason, next) => ({ phase, reason, next });
const blocked = reason => status('delivery-blocked', reason, 'Workflow App conserva los recibos verificados de esta revisión.');
const unavailable = { state: 'unknown' };
const transientLabFailures = new Set(['PORTAL_LAB_PORT_BUSY', 'PORTAL_CONTABLE_PORT_BUSY']);
const laboratoryProblems = {
  PORTAL_LAB_CONFIGURATION: 'Faltan herramientas o datos de prueba del laboratorio de XPortal.',
  PORTAL_LAB_CHECKOUT: 'El checkout de XPortal cambió antes de completar la validación.',
  PORTAL_LAB_CLEANUP: 'Falta comprobar el cierre de los procesos del laboratorio.',
  PORTAL_CONTABLE_CLEANUP: 'Falta comprobar el cierre de MariaDB de Contable.',
  PORTAL_LAB_COVERAGE: 'La validación de XPortal no acredita todas las pruebas ejecutadas.',
  PORTAL_LAB_TEST: 'Falló una prueba de XPortal. El detalle está en el recibo local.',
  PORTAL_CONTABLE_TEST: 'Falló una prueba de Contable. El detalle está en el recibo local.',
  VALIDATION_NATIVE_FAILED: 'Falló la suite de XPortal. El detalle está guardado en los reportes locales.',
};
const labWait = () => status('delivery-blocked', 'El puerto local del laboratorio está ocupado.',
  'Workflow App vuelve a comprobar el puerto antes de reintentar con la misma revisión.');

async function git(checkout, args, extra = {}) {
  const { stdout } = await command('git', ['--literal-pathspecs', '-C', checkout, ...args], {
    env: { ...environment(), GIT_TERMINAL_PROMPT: '0', ...extra },
    windowsHide: true, timeout: 60_000, maxBuffer: maxOutput,
  });
  return stdout;
}

async function readJson(path) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1 || info.size > maxOutput) throw new Error('LIVE_PORTAL_RECEIPT_INVALID');
    return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function seal(path, value) {
  const temporary = join(dirname(path), '.writing-' + randomUUID());
  const handle = await open(temporary, 'wx', 0o600);
  try { await handle.writeFile(JSON.stringify(value) + '\n'); await handle.sync(); }
  finally { await handle.close(); }
  try { await rename(temporary, path); }
  finally { await rm(temporary, { force: true }); }
}

function relativeFile(path) {
  return typeof path === 'string' && !/[\x00-\x1f\\:]/u.test(path) &&
    path.split('/').every(part => part && !['.', '..', '.git'].includes(part.toLowerCase()));
}

async function checkoutState(checkout, runGit) {
  const read = async (...args) => (await runGit(checkout, args)).trim();
  const [top, root, common, branch, url, head, files] = await Promise.all([
    read('rev-parse', '--show-toplevel'), read('rev-parse', '--path-format=absolute', '--git-dir'),
    read('rev-parse', '--path-format=absolute', '--git-common-dir'), read('symbolic-ref', '--short', 'HEAD'),
    read('remote', 'get-url', '--all', 'origin'), read('rev-parse', 'HEAD'),
    runGit(checkout, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all']),
  ]);
  if (relative(top, checkout) || relative(root, common) || branch !== 'master' || url !== remoteUrl || !sha.test(head))
    throw new Error('LIVE_PORTAL_CHECKOUT_CHANGED');
  return { head, files: files.split('\0').filter(Boolean) };
}

async function verifyFiles(checkout, sealed, files, allowStaged) {
  const expected = new Map(sealed.map(file => [file.path, file]));
  if (expected.size !== sealed.length || expected.size !== files.length) throw new Error('LIVE_PORTAL_FILES_CHANGED');
  for (const line of files) {
    const path = line.slice(3);
    const state = line.slice(0, 2);
    const file = expected.get(path);
    if (!file || !relativeFile(path) || !(state === file.change ||
        (allowStaged && state === (file.change === '??' ? 'A ' : file.change[1] + ' '))))
      throw new Error('LIVE_PORTAL_FILES_CHANGED');
    if (file.change === ' D') {
      if (file.sha256 !== null) throw new Error('LIVE_PORTAL_FILES_CHANGED');
    } else {
      const absolute = resolve(checkout, path);
      const facts = await lstat(absolute);
      if (!facts.isFile() || facts.nlink !== 1 || facts.size > 64 * 1024 * 1024 ||
          !inside(checkout, await realpath(absolute)) || digest(await readFile(absolute)) !== file.sha256)
        throw new Error('LIVE_PORTAL_FILES_CHANGED');
    }
  }
}

async function expectedTree(checkout, directory, base, files, runGit) {
  const temporary = await mkdtemp(join(directory, 'index-'));
  const index = join(temporary, 'index');
  try {
    const env = { GIT_INDEX_FILE: index };
    await runGit(checkout, ['read-tree', base], env);
    await runGit(checkout, ['add', '-A', '--', ...files.map(file => file.path)], env);
    return (await runGit(checkout, ['write-tree'], env)).trim();
  } finally {
    await rm(index, { force: true });
    await rm(index + '.lock', { force: true });
    await rmdir(temporary);
  }
}

async function noveltyTitle(checkout, base, qaManual, runGit) {
  const before = JSON.parse(await runGit(checkout, ['show', base + ':' + noveltyFile]));
  const after = JSON.parse((await readFile(join(checkout, noveltyFile), 'utf8')).replace(/^\uFEFF/, ''));
  if (!Array.isArray(before) || !Array.isArray(after)) throw new Error('LIVE_PORTAL_NOVELTY_REQUIRED');
  const byId = new Map(after.map(entry => [entry.id, entry]));
  const previous = new Set(before.map(entry => entry.id));
  const inserted = after.filter(entry => !previous.has(entry.id));
  const title = inserted[0]?.titulo;
  if (byId.size !== after.length || inserted.length !== 1 || typeof title !== 'string' || !title ||
      /[\r\n]/.test(title) || !qaManual.includes(title) ||
      before.some(entry => JSON.stringify(entry) !== JSON.stringify(byId.get(entry.id))))
    throw new Error('LIVE_PORTAL_NOVELTY_REQUIRED');
  return title;
}

async function commitFor(job, checkout, directory, authorize, runGit) {
  const { prepared, receipt, card } = job;
  const files = receipt.files;
  const { qaManual, qaBaseline } = receipt.portal;
  if (!Array.isArray(files) || files.length === 0 || !files.some(file => file.path === noveltyFile) ||
      !files.every(file => relativeFile(file.path)) || typeof qaManual !== 'string' || !qaManual.trim() ||
      typeof prepared.pin !== 'string' || prepared.pin !== receipt.pin || !sha.test(prepared.head) ||
      !Number.isSafeInteger(card.ticket) || (!prepared.pendingQaCommentId && (!qaBaseline || !receipt.approval)))
    throw new Error('LIVE_PORTAL_UNSEALED_PREPARATION');
  const intentPath = join(directory, 'commit-intent.json');
  const state = await checkoutState(checkout, runGit);
  let intent = await readJson(intentPath);
  const marker = 'Workflow-Run: ' + digest(job.id + ':' + prepared.pin);
  if (!intent) {
    if (!job.inLane || state.head !== prepared.head || !await authorize(job, 'commit'))
      throw new Error('LIVE_PORTAL_CHECKOUT_CHANGED');
    await verifyFiles(checkout, files, state.files, false);
    const title = await noveltyTitle(checkout, prepared.head, qaManual, runGit);
    const tree = await expectedTree(checkout, directory, prepared.head, files, runGit);
    intent = { pin: prepared.pin, baseCommit: prepared.head, tree, title, marker, card };
    await seal(intentPath, intent);
  }
  if (intent.pin !== prepared.pin || intent.baseCommit !== prepared.head || !sha.test(intent.tree) ||
      intent.marker !== marker || intent.card.cardId !== card.cardId || intent.card.entryActionId !== card.entryActionId)
    throw new Error('LIVE_PORTAL_COMMIT_UNCERTAIN');
  if (state.head === prepared.head) {
    if (!job.inLane || !await authorize(job, 'commit')) throw new Error('LIVE_PORTAL_AUTHORITY_REQUIRED');
    await verifyFiles(checkout, files, state.files, true);
    await runGit(checkout, ['add', '-A', '--', ...files.map(file => file.path)]);
    if ((await runGit(checkout, ['write-tree'])).trim() !== intent.tree ||
        (await runGit(checkout, ['rev-parse', 'HEAD'])).trim() !== intent.baseCommit ||
        await runGit(checkout, ['diff', '--name-only']))
      throw new Error('LIVE_PORTAL_FILES_CHANGED');
    await runGit(checkout, ['commit', '-m', `[fix] - Entregar el ajuste XPortal de la tarjeta ${card.ticket}`,
      '-m', intent.title, '-m', marker]);
  }
  const final = await checkoutState(checkout, runGit);
  const [parent, tree, ...body] = (await runGit(checkout, ['show', '-s', '--format=%P%n%T%n%B', final.head])).trim().split(/\r?\n/);
  if (parent !== intent.baseCommit || tree !== intent.tree ||
      !body.includes(marker) || final.files.length)
    throw new Error('LIVE_PORTAL_COMMIT_UNCERTAIN');
  return { card: intent.card, branch: 'master', checkout, baseCommit: parent, commit: final.head,
    noveltyTitle: intent.title, qaManual, qaBaseline };
}

function validateReceipt(receipt, commit) {
  const { tests, checks } = receipt ?? {};
  return receipt?.schemaVersion === 1 && receipt.branch === 'master' && receipt.commit === commit &&
    receipt.status === 'passed' && receipt.teardownVerified === true &&
    Number.isSafeInteger(tests?.tests) && tests.tests > 0 && tests.tests === tests.executed &&
    tests.errors === 0 && tests.failures === 0 && tests.skipped === 0 &&
    Array.isArray(checks) && ['php-syntax', 'deployment-policy'].every(id =>
      checks.some(check => check.id === id && check.status === 'passed'));
}

export function createLivePortal({ stateDir, checkout, lab, publisher, verifyAuthority, isCurrent,
  runGit = git, run = command, verifyProof = verifyPortalValidationProof }) {
  const matches = job => job.card.source === 'portal' && job.card.branch === 'master' &&
    job.prepared?.source === 'portal' && job.prepared.repository === repository &&
    isAbsolute(job.prepared.checkout) && !relative(checkout, job.prepared.checkout) && Boolean(job.receipt?.portal);
  const authorize = async (job, stage) => await verifyAuthority() && await isCurrent(job, stage);
  const why = {
    LIVE_PORTAL_FILES_CHANGED: 'Los archivos locales cambiaron después de preparar la tarjeta.',
    LIVE_PORTAL_NOVELTY_REQUIRED: 'La guía debe incluir el título exacto de la novedad nueva de XPortal.',
    LIVE_PORTAL_COMMIT_UNCERTAIN: 'El commit local no coincide con la revisión preparada.',
    LIVE_PORTAL_CHECKOUT_CHANGED: 'La rama master o la entrada vigente requieren conciliación.',
    LIVE_PORTAL_AUTHORITY_REQUIRED: 'La tarjeta o el permiso de ejecución requieren verificación.',
  };
  return { matches, async step(job, progress = () => {}) {
    if (!matches(job) || !trelloId.test(job.card.cardId) || !trelloId.test(job.card.entryActionId)) return blocked('La preparación de XPortal no pudo verificarse.');
    const directory = join(stateDir, 'portal-deliveries', digest(job.id + ':' + job.prepared.pin));
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (relative(directory, await realpath(directory))) return blocked('El diario local de XPortal apunta a otra ubicación.');
    const commitPath = join(directory, 'commit.json');
    let scope = await readJson(commitPath);
    if (!scope) {
      try {
        scope = await commitFor(job, checkout, directory, authorize, runGit);
        await seal(commitPath, scope);
      } catch (error) { return blocked(why[error.message] ?? 'No se pudo registrar el commit verificado de XPortal.'); }
    }
    if (scope.card?.cardId !== job.card.cardId || scope.card.entryActionId !== job.card.entryActionId ||
        scope.baseCommit !== job.prepared.head || scope.branch !== 'master' ||
        scope.checkout !== checkout || !sha.test(scope.commit ?? ''))
      return blocked('El recibo del commit corresponde a otro ingreso o checkout.');

    const validationPath = join(directory, 'validation.json');
    const cacheRoot = join(dirname(directory), 'validation-cache');
    const valid = async evidence => validateReceipt(evidence, scope.commit) &&
      await verifyProof(evidence, { cacheRoot, commit: scope.commit });
    let validation = await readJson(validationPath);
    if (!await valid(validation)) {
      if (validation) return blocked('El recibo del laboratorio no acredita este commit y su cierre.');
      const requestPath = join(directory, 'request.json');
      const request = { repoRoot: checkout, commit: scope.commit, attemptDir: directory,
        workflowRoot: lab.workflowRoot, tools: lab.tools };
      const prior = await readJson(requestPath);
      if (prior && JSON.stringify(prior) !== JSON.stringify(request)) return blocked('La configuración del laboratorio cambió desde el inicio.');
      const failurePath = join(directory, 'failure.json');
      const failure = await readJson(failurePath);
      const executeLab = (...flags) => run(process.execPath, [lab.entry, '--request', requestPath, ...flags],
        { env: environment(), cwd: directory, windowsHide: true, timeout: 3_600_000, maxBuffer: maxOutput });
      const reconcile = async () => {
        const path = join(directory, 'cleanup.json');
        const verified = value => value?.teardownVerified === true && value.commit === scope.commit &&
          (!failure || Date.parse(value.recoveredAt) >= Date.parse(failure.at));
        if (verified(await readJson(path))) return true;
        if (!prior || !await verifyAuthority()) return false;
        try { await executeLab('--recover-only'); } catch { return false; }
        return verified(await readJson(path));
      };
      if (!job.inLane || !await authorize(job, 'validate')) {
        if (prior && failure?.teardownVerified !== true) await reconcile();
        return blocked('La tarjeta ya no está habilitada para validar esta revisión.');
      }
      if (!prior) await seal(requestPath, request);
      if (failure) {
        if (failure.commit !== scope.commit) return blocked('El fallo del laboratorio corresponde a otra revisión.');
        if (!failure.teardownVerified && !await reconcile()) return blocked(laboratoryProblems.PORTAL_LAB_CLEANUP);
        if (!transientLabFailures.has(failure.code))
          return blocked(laboratoryProblems[failure.code] ?? 'Falló la validación o el cierre del laboratorio de XPortal.');
        if (!(Date.now() - Date.parse(failure.at) >= 120_000)) return labWait();
        const cleanupPath = join(directory, 'cleanup.json');
        if (await readJson(cleanupPath)) await rename(cleanupPath, join(directory, 'cleanup-' + randomUUID() + '.json'));
        await rename(failurePath, join(directory, 'failure-' + randomUUID() + '.json'));
      }
      progress(status('delivery-testing', null, 'Preparar MariaDB local, ejecutar la validación y verificar el apagado.'));
      try {
        await executeLab();
      } catch (error) {
        const code = /\b(?:PORTAL_(?:LAB|CONTABLE)_[A-Z0-9_]+|VALIDATION_NATIVE_FAILED)\b/.exec(error.stderr ?? '')?.[0];
        if (code === 'PORTAL_LAB_BUSY')
          return status('delivery-testing', null, 'Esperar el recibo del laboratorio que ya está ejecutándose.');
        if (transientLabFailures.has(code)) return labWait();
        if (laboratoryProblems[code]) return blocked(laboratoryProblems[code]);
      }
      validation = await readJson(validationPath);
      if (!await valid(validation)) return blocked('Falta el resultado completo del laboratorio y su comprobación de apagado.');
    }

    const operate = async (name, observe, apply, evidence) => {
      const path = join(directory, name + '.json');
      let result = await observe(scope, evidence);
      if (result?.state === 'absent' && result.safeToRetry && !await readJson(path) &&
          job.inLane && await authorize(job, name)) {
        const intent = join(directory, name + '-intent.json');
        if (!await readJson(intent)) await seal(intent, { commit: scope.commit, cardId: scope.card.cardId,
          entryActionId: scope.card.entryActionId, operation: name, createdAt: new Date().toISOString() });
        try { await apply(scope, evidence); } catch { /* Resolve uncertain operations with an independent read. */ }
        result = await observe(scope, evidence);
      }
      if (result?.state === 'applied' && result.receipt) {
        if (!await readJson(path)) await seal(path, result.receipt);
      }
      return result ?? unavailable;
    };
    const deploymentPath = join(directory, 'deploy.json');
    let deploy = !job.inLane && await readJson(deploymentPath);
    const priorPush = !job.inLane && await readJson(join(directory, 'push.json'));
    if (!deploy || deploy.commit !== scope.commit || priorPush?.commit !== scope.commit) {
      progress(status('delivery-publishing', null, 'Verificar la publicación del commit en master.'));
      const push = await operate('push', publisher.observePush, publisher.applyPush);
      if (push.state !== 'applied') return blocked('Falta confirmar la publicación del commit en master.');
      const observed = await publisher.observeDeploy(scope);
      if (observed.state !== 'applied') return observed.reason && observed.reason !== 'deploy-portal-pendiente'
        ? blocked(observed.reason === 'deploy-portal-fallo' ? 'Falló el despliegue de XPortal en GitHub.' : 'No se pudo verificar la revisión activa de XPortal.')
        : status('delivery-publishing', null, 'Esperar el despliegue de XPortal y verificar la revisión activa.');
      deploy = observed.receipt;
      if (!await readJson(deploymentPath)) await seal(deploymentPath, deploy);
    }
    const comment = await operate('qa-comment', publisher.observeQaComment, publisher.applyQaComment, deploy);
    if (comment.state !== 'applied') return blocked('Falta verificar la matriz y el comentario de QA de esta revisión.');
    const moved = await operate('qa-move', publisher.observeQaMove, publisher.applyQaMove, deploy);
    if (moved.state !== 'applied') return blocked('Falta confirmar la tarjeta en la lista de QA.');
    return { ...status('delivered', null, 'QA debe verificar la entrega.'), portalDelivery: { commit: scope.commit,
      validation: validationPath, comment: comment.receipt, move: moved.receipt } };
  } };
}
