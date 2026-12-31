import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { retryUnpublishedDelivery } from './live-delivery-build-retry.mjs';
import { readXGestionDelivery } from './live-delivery.mjs';
import { xgestionOperationDirectory } from './live-lts-batch.mjs';
import { openLiveRelease } from './live-release.mjs';
import { releaseAdapters } from './live-release-adapters.mjs';
import { applyVerifiedIntegration, loadVerifiedIntegration, verifiedSyncControls } from './live-xgestion-integrate.mjs';

const command = promisify(execFile);
const product = 'darioravello89/xgestion2';
const origin = `https://github.com/${product}.git`;
const id = /^[a-f0-9]{24}$/;
const sha = /^[a-f0-9]{40}$/;
const branchPattern = /^release\/\d{3}(?:-lts)?$/;
const novelty = 'src/META-INF/xsoft/novedades.json';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const field = (value, size) => typeof value === 'string' && value.trim() === value && value.length > 0 &&
  value.length <= size && !/[\x00-\x1f\x7f]/u.test(value);
const pathEqual = (left, right) => isAbsolute(left ?? '') && isAbsolute(right ?? '') && !relative(left, right);
const inside = (parent, child) => {
  const path = relative(parent, child);
  return path && !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
};
const nameOk = value => typeof value === 'string' && !/[\x00-\x1f\\:]/u.test(value) &&
  value.split('/').every(part => part && !['.', '..', '.git'].includes(part.toLowerCase()));
const sameEntry = (left, right) => left?.cardId === right?.cardId && left?.entryActionId === right?.entryActionId;
const blocked = (reason, next = 'Workflow App conserva el último paso verificado de esta entrega.') =>
  ({ phase: 'delivery-blocked', reason, next });
const working = next => ({ phase: 'delivery-checking', reason: null, next });
const messages = {
  LIVE_XG_SCOPE: 'La entrega no coincide con el ingreso y la aprobación preparados.',
  LIVE_XG_CHECKOUT: 'El checkout, la rama o la revisión de desarrollo cambiaron.',
  LIVE_XG_FILES: 'Los archivos locales ya no coinciden con los cambios sellados de la tarjeta.',
  LIVE_XG_REVIEW: 'No se pudo verificar la corrección de la validación ni su vínculo con la preparación aprobada.',
  LIVE_XG_NOVELTY: 'La novedad de esta tarjeta no coincide con el cambio preparado.',
  LIVE_XG_COMMIT: 'El resultado del commit requiere conciliación.',
  LIVE_XG_ORIGIN: 'Cambió la rama remota. Workflow App conserva el commit local.',
  LIVE_XG_CI_MODE: 'No se pudo confirmar que GitHub Actions esté desactivado para XGestión.',
  LIVE_XG_MERGE: 'La integración de LTS con esta rama tiene conflictos pendientes.',
  LIVE_XG_SYNC: 'La integración incorpora cambios de sincronización y necesita acreditar sus controles.',
};

function fail(code) { throw new Error(code); }

const whitelist = new Set(['path', 'pathext', 'systemroot', 'windir', 'comspec', 'temp', 'tmp',
  'userprofile', 'home', 'homedrive', 'homepath', 'localappdata', 'appdata', 'programdata',
  'programfiles', 'programfiles(x86)', 'systemdrive', 'username', 'userdomain', 'lang', 'lc_all']);
const processEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => whitelist.has(key.toLowerCase())));

async function git(cwd, args, extra = {}) {
  return (await command('git', ['--literal-pathspecs', '-C', cwd, ...args],
    { env: { ...processEnv(), GIT_TERMINAL_PROMPT: '0', ...extra }, timeout: 90_000, windowsHide: true,
      maxBuffer: 8 * 1024 * 1024 })).stdout;
}

async function readJson(file) {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.nlink !== 1 || info.size > 4 * 1024 * 1024) fail('LIVE_XG_SCOPE');
    return JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export function createXGestionPlanRefresher({ stateDir, prepare, install }) {
  const directory = join(stateDir, 'xgestion-deliveries');
  const registered = new Map();
  return async function refresh(names = []) {
    if (!Array.isArray(names) || names.some(name => typeof name !== 'string' || !/^[a-z0-9_-]+\.json$/.test(name)) ||
        new Set(names).size !== names.length || [...registered.keys()].some(name => !names.includes(name)))
      fail('LIVE_XG_SCOPE');

    const additions = [];
    const admissions = new Set(registered.values());
    for (const name of names) {
      if (registered.has(name)) continue;
      const path = await realpath(join(directory, name));
      if (relative(directory, path) !== name) fail('LIVE_XG_SCOPE');
      const plan = await readJson(path);
      if (!id.test(plan?.cardId ?? '') || !id.test(plan?.entryActionId ?? '')) fail('LIVE_XG_SCOPE');
      const admission = `${plan.cardId}:${plan.entryActionId}`;
      if (admissions.has(admission)) fail('LIVE_XG_SCOPE');
      admissions.add(admission);
      additions.push({ name, admission, delivery: prepare(plan) });
    }
    if (additions.length) install(additions.map(entry => entry.delivery));
    for (const { name, admission } of additions) registered.set(name, admission);
  };
}

async function seal(file, body) {
  const scratch = join(dirname(file), '.write-' + randomUUID());
  const handle = await open(scratch, 'wx', 0o600);
  try { await handle.writeFile(JSON.stringify(body) + '\n'); await handle.sync(); }
  finally { await handle.close(); }
  try { await rename(scratch, file); }
  finally { await rm(scratch, { force: true }); }
}

async function validateCheckout(checkout, prepared, run) {
  const read = async (...args) => (await run(checkout, args)).trim();
  const [top, common, branch, url, push, head, unresolved, files] = await Promise.all([
    read('rev-parse', '--show-toplevel'), read('rev-parse', '--path-format=absolute', '--git-common-dir'),
    read('branch', '--show-current'), read('remote', 'get-url', '--all', 'origin'),
    read('remote', 'get-url', '--push', '--all', 'origin'), read('rev-parse', 'HEAD'),
    read('ls-files', '-u'), run(checkout, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all']),
  ]);
  if (!pathEqual(checkout, top) || !pathEqual(prepared.gitCommonDir, common) || branch !== prepared.branch ||
      url !== origin || push !== origin || unresolved || !sha.test(head)) fail('LIVE_XG_CHECKOUT');
  return { head, files: files.split('\0').filter(Boolean) };
}

async function verifyFiles(checkout, sealed, changes, allowStaged) {
  const expected = new Map(sealed.map(file => [file.path, file]));
  if (!expected.size || expected.size !== sealed.length || expected.size !== changes.length) fail('LIVE_XG_FILES');
  for (const record of changes) {
    const name = record.slice(3);
    const file = expected.get(name);
    const status = record.slice(0, 2);
    if (!file || !nameOk(name) || !['??', ' M', ' D'].includes(file.change) ||
        !(status === file.change || allowStaged && status === (file.change === '??' ? 'A ' : file.change[1] + ' ')))
      fail('LIVE_XG_FILES');
    if (file.change === ' D') {
      if (file.sha256 !== null) fail('LIVE_XG_FILES');
    } else {
      const path = resolve(checkout, name);
      const stat = await lstat(path);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64 * 1024 * 1024 ||
          !inside(checkout, await realpath(path)) || digest(await readFile(path)) !== file.sha256) fail('LIVE_XG_FILES');
    }
  }
}

function catalogue(document, titles = []) {
  if (Array.isArray(document)) for (const node of document) catalogue(node, titles);
  else if (document && typeof document === 'object') {
    if (typeof document.titulo === 'string') titles.push(document.titulo);
    for (const value of Object.values(document)) catalogue(value, titles);
  }
  return titles;
}

function reviewedReceipt(job, plan) {
  const { candidateReview: review } = plan;
  if (!review) return job.receipt;
  const initial = job.receipt?.files;
  const qaReturn = review.qaReturn;
  const verifiedQaReview = job.card.kind === 'qa-correction' && job.prepared?.readOnly === false &&
    !job.prepared.approvedDefinition && !job.receipt?.approval &&
    plan.qaReturnId && job.card.pendingQaCommentId === plan.qaReturnId && qaReturn?.commentId === plan.qaReturnId &&
    /^[a-f0-9]{64}$/.test(qaReturn.evidenceSha256 ?? '') && qaReturn.evidenceSha256 === job.prepared.evidenceSha256 &&
    /^[a-f0-9-]{36}$/.test(qaReturn.sessionId ?? '') && qaReturn.sessionId === job.receipt?.sessionId;
  if (!(plan.approval || verifiedQaReview) || review.workerPin !== job.prepared?.pin || !Array.isArray(initial) ||
      digest(JSON.stringify(initial)) !== review.initialFilesSha256 || !Array.isArray(review.files) ||
      !review.files.every(file => nameOk(file?.path) && (/^[a-f0-9]{64}$/.test(file.sha256) && ['??', ' M'].includes(file.change) ||
        file.sha256 === null && file.change === ' D')) || !Array.isArray(review.checks) || !review.checks.length ||
      review.checks.some(check => !field(check?.name, 200) || check.exitCode !== 0)) fail('LIVE_XG_REVIEW');
  const reviewed = new Map(review.files.map(file => [file.path, file]));
  const originalPaths = new Set(initial.map(file => file.path));
  if (reviewed.size !== review.files.length || initial.some(file => !reviewed.has(file.path)) ||
      review.files.some(file => !originalPaths.has(file.path) && !/^(src|test)\//.test(file.path)) ||
      reviewed.get(novelty)?.sha256 !== initial.find(file => file.path === novelty)?.sha256) fail('LIVE_XG_REVIEW');
  return { ...job.receipt, files: review.files };
}

async function ownedCommit(job, plan, path, checkout, run, authorize) {
  const prepared = job.prepared;
  const receipt = reviewedReceipt(job, plan);
  if (!sameEntry(plan, job.card) || !sameEntry(plan, prepared) || prepared?.pin !== receipt?.pin ||
      prepared.repository !== product || prepared.branch !== plan.branch || prepared.head !== plan.baseCommit ||
      (prepared.pendingQaCommentId ?? null) !== plan.qaReturnId || !pathEqual(prepared.checkout, checkout) ||
      !Array.isArray(receipt.files) || !receipt.files.some(file => file.path === novelty) ||
      !receipt.files.every(file => nameOk(file.path)) || !receipt.approval && !plan.qaReturnId ||
      plan.requiredQaImages && JSON.stringify(receipt.qaImages) !== JSON.stringify(plan.requiredQaImages) ||
      plan.approval && (receipt.approval?.decision !== 'approve' ||
        ['id', 'revision', 'hash'].some(field => receipt.approval?.[field] !== plan.approval[field])))
    fail('LIVE_XG_SCOPE');
  const state = await validateCheckout(checkout, prepared, run);
  if (plan.localRepairCommit) {
    if (state.head !== plan.localRepairCommit || state.files.length || !await authorize('push')) fail('LIVE_XG_COMMIT');
    const [parent, tree] = (await run(checkout, ['show', '-s', '--format=%P%n%T', state.head])).trim().split(/\r?\n/);
    if (parent !== plan.baseCommit || tree !== receipt.localRepair.tree) fail('LIVE_XG_COMMIT');
    const previous = catalogue(JSON.parse(await run(checkout, ['show', plan.baseCommit + ':' + novelty])));
    const titles = catalogue(JSON.parse(await run(checkout, ['show', state.head + ':' + novelty])));
    if (previous.includes(plan.noveltyTitle) || titles.filter(title => title === plan.noveltyTitle).length !== 1)
      fail('LIVE_XG_NOVELTY');
    return state.head;
  }
  const intentPath = join(path, 'commit-intent.json');
  const marker = 'Workflow-Run: ' + digest(job.id + ':' + prepared.pin);
  const args = receipt.files.map(file => file.path);
  let expected = await readJson(intentPath);
  if (!expected) {
    if (state.head !== plan.baseCommit || !await authorize('commit')) fail('LIVE_XG_CHECKOUT');
    await verifyFiles(checkout, receipt.files, state.files, false);
    const previous = catalogue(JSON.parse(await run(checkout, ['show', plan.baseCommit + ':' + novelty])));
    const after = catalogue(JSON.parse((await readFile(join(checkout, novelty), 'utf8')).replace(/^\uFEFF/, '')));
    if (previous.includes(plan.noveltyTitle) || after.filter(title => title === plan.noveltyTitle).length !== 1)
      fail('LIVE_XG_NOVELTY');
    const temp = await mkdtemp(join(path, 'index-'));
    const index = join(temp, 'index');
    try {
      const env = { GIT_INDEX_FILE: index };
      await run(checkout, ['read-tree', state.head], env);
      await run(checkout, ['add', '-A', '--', ...args], env);
      expected = { tree: (await run(checkout, ['write-tree'], env)).trim(), marker };
    } finally {
      await rm(index, { force: true });
      await rm(index + '.lock', { force: true });
      await rmdir(temp);
    }
    await seal(intentPath, expected);
  }
  if (expected.marker !== marker || !sha.test(expected.tree ?? '')) fail('LIVE_XG_COMMIT');
  if (state.head === plan.baseCommit) {
    if (!await authorize('commit')) fail('LIVE_XG_SCOPE');
    await verifyFiles(checkout, receipt.files, state.files, true);
    await run(checkout, ['add', '-A', '--', ...args]);
    if ((await run(checkout, ['write-tree'])).trim() !== expected.tree ||
        (await run(checkout, ['rev-parse', 'HEAD'])).trim() !== plan.baseCommit ||
        await run(checkout, ['diff', '--name-only'])) fail('LIVE_XG_FILES');
    await run(checkout, ['commit', '-m', plan.title, '-m', plan.body, '-m', marker]);
  }
  const after = await validateCheckout(checkout, prepared, run);
  const [parent, tree, ...message] = (await run(checkout, ['show', '-s', '--format=%P%n%T%n%B', after.head])).trim().split(/\r?\n/);
  if (after.files.length || parent !== plan.baseCommit || tree !== expected.tree || !message.includes(marker))
    fail('LIVE_XG_COMMIT');
  return after.head;
}

async function remoteHead(checkout, ref, run) {
  const answer = (await run(checkout, ['ls-remote', '--exit-code', 'origin', ref])).trim().split(/\s+/);
  if (answer.length !== 2 || !sha.test(answer[0]) || answer[1] !== ref) fail('LIVE_XG_ORIGIN');
  return answer[0];
}

async function integrateNewBase({ checkout, plan, localCommit, path, run, authorize }) {
  const head = async () => (await run(checkout, ['rev-parse', 'HEAD'])).trim();
  const upstream = plan.publishBase;
  const ref = 'refs/heads/' + plan.branch;
  const marker = 'Workflow-Base: ' + upstream;
  const intentFile = join(path, 'branch-update-intent.json');
  const resolution = join(path, 'reconciled-novelties.json');
  const before = await head();
  let intent = await readJson(intentFile);
  if (before !== localCommit) {
    const [parents, tree, ...message] = (await run(checkout, ['show', '-s', '--format=%P%n%T%n%B', before])).trim().split(/\r?\n/);
    if (intent?.localCommit === localCommit && intent.upstream === upstream && parents === localCommit + ' ' + upstream &&
        tree === intent.tree && message.includes(marker) && !await run(checkout, ['status', '--porcelain=v1'])) return before;
    fail('LIVE_XG_ORIGIN');
  }
  if (!await authorize('merge') || await remoteHead(checkout, ref, run) !== upstream) fail('LIVE_XG_ORIGIN');
  if (!intent) {
    if (await run(checkout, ['status', '--porcelain=v1'])) fail('LIVE_XG_FILES');
    await run(checkout, ['fetch', '--no-tags', 'origin', ref]);
    if ((await run(checkout, ['rev-parse', 'FETCH_HEAD'])).trim() !== upstream) fail('LIVE_XG_ORIGIN');
    await run(checkout, ['merge-base', '--is-ancestor', plan.baseCommit, upstream]);
    let tree;
    let resolvesNovelty = false;
    try { tree = (await run(checkout, ['merge-tree', '--write-tree', localCommit, upstream])).trim(); }
    catch (error) {
      if (error.code !== 1) throw error;
      const output = String(error.stdout ?? '').split(/\r?\n/);
      tree = output[0];
      const unmerged = new Set(output.flatMap(line => /^[0-9]+ [a-f0-9]{40} [123]\t(.+)$/.exec(line)?.slice(1) ?? []));
      if (!sha.test(tree) || unmerged.size !== 1 || !unmerged.has(novelty)) fail('LIVE_XG_MERGE');
      const rows = async commit => JSON.parse(await run(checkout, ['show', commit + ':' + novelty]));
      const [common, own, remote] = await Promise.all([rows(plan.baseCommit), rows(localCommit), rows(upstream)]);
      if (![common, own, remote].every(Array.isArray)) fail('LIVE_XG_NOVELTY');
      const additions = items => {
        const count = items.length - common.length;
        if (count < 0 || JSON.stringify(items.slice(count)) !== JSON.stringify(common)) fail('LIVE_XG_NOVELTY');
        return items.slice(0, count);
      };
      const combined = [...additions(own), ...additions(remote), ...common];
      if (combined.filter(item => item?.titulo === plan.noveltyTitle).length !== 1) fail('LIVE_XG_NOVELTY');
      await writeFile(resolution, JSON.stringify(combined, null, 2) + '\n');
      const scratch = await mkdtemp(join(path, 'index-'));
      const index = join(scratch, 'index');
      try {
        const env = { GIT_INDEX_FILE: index };
        const blob = (await run(checkout, ['hash-object', '-w', '--no-filters', resolution])).trim();
        await run(checkout, ['read-tree', tree], env);
        await run(checkout, ['update-index', '--cacheinfo', '100644,' + blob + ',' + novelty], env);
        tree = (await run(checkout, ['write-tree'], env)).trim();
      } finally {
        await rm(index, { force: true }); await rm(index + '.lock', { force: true }); await rmdir(scratch);
      }
      resolvesNovelty = true;
    }
    if (!sha.test(tree)) fail('LIVE_XG_MERGE');
    intent = { localCommit, upstream, tree, resolvesNovelty,
      ...(resolvesNovelty && { resolutionHash: digest(await readFile(resolution)) }) };
    await seal(intentFile, intent);
  }
  if (intent.localCommit !== localCommit || intent.upstream !== upstream || !sha.test(intent.tree ?? '')) fail('LIVE_XG_MERGE');
  const mergeHead = async () => {
    try { return (await run(checkout, ['rev-parse', '--verify', 'MERGE_HEAD'])).trim(); }
    catch { return null; }
  };
  if (!await mergeHead()) {
    if (await run(checkout, ['status', '--porcelain=v1'])) fail('LIVE_XG_FILES');
    try { await run(checkout, ['merge', '--no-commit', '--no-ff', upstream]); }
    catch (error) { if (error.code !== 1 || !intent.resolvesNovelty) throw error; }
  }
  if (await mergeHead() !== upstream) fail('LIVE_XG_MERGE');
  const unresolved = (await run(checkout, ['diff', '--name-only', '--diff-filter=U'])).trim();
  if (unresolved) {
    if (!intent.resolvesNovelty || unresolved !== novelty) fail('LIVE_XG_MERGE');
    const merged = await readFile(resolution);
    if (digest(merged) !== intent.resolutionHash) fail('LIVE_XG_NOVELTY');
    await writeFile(join(checkout, novelty), merged);
    await run(checkout, ['add', '--', novelty]);
  }
  if ((await run(checkout, ['write-tree'])).trim() !== intent.tree ||
      await run(checkout, ['diff', '--name-only'])) fail('LIVE_XG_FILES');
  await run(checkout, ['commit', '-m', '[refactor] - Incorporar la actualización publicada de la rama LTS',
    '-m', 'Conserva ambos cambios y las novedades registradas en la rama de la tarjeta.', '-m', marker]);
  return head();
}

async function integratePredecessor({ checkout, plan, predecessor, localCommit, path, run, authorize }) {
  const ref = 'refs/heads/' + plan.dependsOn.branch;
  if (!sha.test(predecessor ?? '') || await remoteHead(checkout, ref, run) !== predecessor) fail('LIVE_XG_ORIGIN');
  const source = join(path, 'merge-intent.json');
  const marker = 'Workflow-Integration: ' + predecessor;
  const gitHead = async () => (await run(checkout, ['rev-parse','HEAD'])).trim();
  const before = await gitHead();
  const previous = await readJson(source);
  const proofPath = join(path, 'verified-integration.json');
  const readProof = () => readJson(proofPath);
  if (before === localCommit) {
    if (!await authorize('merge')) fail('LIVE_XG_CHECKOUT');
    if (!previous && await run(checkout, ['status', '--porcelain=v1'])) {
      const reviewed = await readProof();
      const mergeHead = await run(checkout, ['rev-parse', '--verify', 'MERGE_HEAD']).catch(() => '');
      if (!reviewed?.reviewedRestobarCashClose || mergeHead.trim() !== predecessor) fail('LIVE_XG_CHECKOUT');
    }
    await run(checkout, ['fetch', '--no-tags', 'origin', ref]);
    if ((await run(checkout, ['rev-parse', 'FETCH_HEAD'])).trim() !== predecessor) fail('LIVE_XG_ORIGIN');
  } else if (previous?.localCommit !== localCommit || previous?.predecessor !== predecessor ||
      (await run(checkout, ['rev-list', '--parents', '-n', '1', 'HEAD'])).trim() !== [before, localCommit, predecessor].join(' ') ||
      !(await run(checkout, ['show', '-s', '--format=%B', before])).split(/\r?\n/).includes(marker) ||
      await run(checkout, ['status', '--porcelain=v1'])) {
    fail('LIVE_XG_MERGE');
  }
  let integration;
  try { integration = await loadVerifiedIntegration({ checkout, localCommit, predecessor, baselineCommit: plan.baseCommit,
    ...(plan.reviewedCashClose === true && { reviewedCashCloseProof: {
      path: join(path, 'verified-integration.json'), sha256: plan.reviewedIntegrationSha256,
    } }), directory: path, readProof, run }); }
  catch (error) {
    if (error.message === 'LIVE_XG_MERGE' && !await readJson(join(path, 'merge-conflicts.json')))
      await seal(join(path, 'merge-conflicts.json'), { localCommit, predecessor });
    throw error;
  }
  const { tree, indexTree = tree } = integration;
  const changed = (await run(checkout, ['diff', '--name-only', localCommit, tree])).split(/\r?\n/);
  if (!integration.files.length && changed.some(file => /sincroniza|integrity|integridad/i.test(file))) {
    const proof = await readProof();
    if (proof?.localCommit !== localCommit || proof.predecessor !== predecessor || proof.tree !== tree ||
        proof.verified !== true || !verifiedSyncControls(proof, plan.baseCommit))
      fail('LIVE_XG_SYNC');
  }
  if (previous && (previous.localCommit !== localCommit || previous.predecessor !== predecessor || previous.tree !== tree ||
      previous.indexTree && previous.indexTree !== indexTree))
    fail('LIVE_XG_MERGE');
  if (before !== localCommit) {
    if ((previous.indexTree ?? previous.tree) !== indexTree ||
        (await run(checkout, ['rev-parse', 'HEAD^{tree}'])).trim() !== indexTree) fail('LIVE_XG_MERGE');
    return before;
  }
  if (!previous?.indexTree) await seal(source, { localCommit, predecessor, tree, indexTree });
  const refOwn = 'refs/heads/' + plan.branch;
  if (!await authorize('merge') || await remoteHead(checkout, refOwn, run) !== plan.baseCommit) fail('LIVE_XG_ORIGIN');
  await applyVerifiedIntegration({ checkout, predecessor, integration, run });
  await run(checkout, ['commit', '-m', '[refactor] - Integrar la entrega LTS en la rama 189',
    '-m', 'Incorpora la revisión de LTS ya verificada en QA y conserva el correctivo de esta rama.', '-m', marker]);
  if ((await run(checkout, ['rev-parse', 'HEAD^{tree}'])).trim() !== indexTree ||
      await run(checkout, ['status', '--porcelain=v1'])) fail('LIVE_XG_MERGE');
  return gitHead();
}

export function createLiveXGestion({ plan, stateDir, route, powershell, verifyAuthority, isCurrent, lookup,
  isCurrentGroup, actionsDisabled, run = git, adapters = releaseAdapters, openDelivery = openLiveRelease, selectLtsBatch, ltsGroups }) {
  const checkout = route?.checkout;
  const groupEligible = ltsGroups && !plan.localRepairCommit && !plan.dependsOn &&
    !plan.startAfterDelivery && plan.branch === 'release/189-lts';
  const approvedFeature = plan.qaReturnId === null && /^[a-f0-9-]{36}$/.test(plan.approval?.id ?? '') &&
    Number.isSafeInteger(plan.approval.revision) && plan.approval.revision > 0 && /^[a-f0-9]{64}$/.test(plan.approval.hash ?? '');
  const titleTypes = approvedFeature ? ['fix', 'feat'] : ['fix'];
  if (![plan.cardId, plan.entryActionId, plan.qa.qaListId].every(value => id.test(value ?? '')) ||
      !(plan.qaReturnId === null || id.test(plan.qaReturnId)) || !sha.test(plan.baseCommit) ||
      !branchPattern.test(plan.branch) || route?.branch !== plan.branch || route.repository !== product ||
      route.remote !== 'origin' || !isAbsolute(checkout ?? '') || !Number.isSafeInteger(plan.ticket) ||
      !field(plan.title, 110) || !titleTypes.some(type => plan.title.startsWith(`[${type}] - `) ||
        plan.title.startsWith(`[${type}] [${plan.ticket}] - `)) || !field(plan.body, 400) ||
      !field(plan.noveltyTitle, 180) || plan.publishBase && !sha.test(plan.publishBase) ||
      plan.localRepairCommit && (!sha.test(plan.localRepairCommit) || !plan.qaReturnId || plan.candidateReview ||
        plan.dependsOn || plan.publishBase) ||
      plan.validationRepairCommit !== undefined && (!sha.test(plan.validationRepairCommit ?? '') ||
        !plan.qaReturnId && !groupEligible) ||
      !plan.release?.build || !plan.release?.drive ||
      !plan.release?.ftps || !Array.isArray(plan.release?.allowedEffects) ||
      plan.branch.endsWith('-lts') && !plan.release.installer ||
      !isAbsolute(plan.release.directory ?? '') || inside(checkout, plan.release.directory))
    fail('LIVE_XG_SCOPE');
  const predecessor = plan.startAfterDelivery;
  if (predecessor && (![predecessor.cardId, predecessor.entryActionId].every(value => id.test(value ?? '')) ||
      sameEntry(predecessor, plan))) fail('LIVE_XG_SCOPE');
  const directory = xgestionOperationDirectory(stateDir, plan);
  const matches = job => sameEntry(plan, job.card) && job.card.branch === plan.branch && job.card.source === 'xgestion';
  const candidateReviewSha256 = plan.candidateReview ? digest(JSON.stringify(plan.candidateReview)) : undefined;
  const qaFor = (member, commit) => ({ ...member.qa, cardId: member.cardId, entryActionId: member.entryActionId,
    qaReturnId: member.qaReturnId, noveltyTitle: member.noveltyTitle, branch: plan.branch, commit });
  let release;
  let group;
  let ltsBatchMode;
  let currentJob;
  async function currentMembers(pairs, stage) {
    if (pairs.some(({ job }) => !job?.inLane)) return false;
    if (isCurrentGroup) return isCurrentGroup(pairs, stage);
    for (const { job, member } of pairs) if (!await isCurrent(job, member, stage)) return false;
    return true;
  }
  return { matches, async step(job, progress = () => {}, findJob = lookup, listJobs = () => [job]) {
    if (!matches(job)) return blocked(messages.LIVE_XG_SCOPE);
    if (predecessor) {
      const prior = findJob?.(predecessor);
      if (prior?.phase !== 'delivered' || !sameEntry(prior.card, predecessor) ||
          !sha.test(prior.receipt?.xgestionDelivery?.commit ?? ''))
        return { phase: 'waiting', reason: 'La entrega vinculada todavía tiene pasos de publicación pendientes.',
          next: 'Workflow App retoma este correctivo en cuanto verifique esa entrega.' };
    }
    currentJob = job;
    const remoteBase = plan.publishBase ?? plan.baseCommit;
    const authorize = async effect => {
      if (!await verifyAuthority()) return false;
      if (effect.startsWith('installer-') || effect === 'jar-ftps' && (ltsBatchMode === 'batch-final' || plan.release.scope.qaFirst))
        return true;
      if (!group) return currentJob.inLane && await isCurrent(currentJob, plan, effect);
      const [stage, index] = effect.split(':');
      const members = stage.startsWith('qa-') ? [group.stages[index === undefined ? 0 : Number(index) + 1]] : group.stages;
      return currentMembers(members.map(member => ({ job: findJob(member), member: { ...member, branch: plan.branch } })), stage);
    };
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!pathEqual(await realpath(directory), directory)) return blocked(messages.LIVE_XG_SCOPE);
    try {
      const fast = groupEligible && await ltsGroups.supports(job, directory);
      if (plan.validationRepairCommit && (fast ? !job.receipt?.ltsStage : !plan.qaReturnId)) fail('LIVE_XG_REVIEW');
      if (fast && !await readJson(join(directory, 'lts-staging.json'))) await seal(join(directory, 'lts-staging.json'), { pin: job.prepared.pin });
      const batch = !fast && !release && selectLtsBatch ? await selectLtsBatch(job, listJobs) : { scope: {} };
      if (batch.phase) return batch;
      if (!release) ltsBatchMode = batch.scope.ltsBatchMode ?? plan.release.scope.ltsBatchMode;
      if (plan.localRepairCommit) {
        const proof = job.receipt?.localRepair;
        if (proof?.commit !== plan.localRepairCommit || !sha.test(proof.tree ?? '') ||
            !/^[a-f0-9]{64}$/.test(proof.planSha256 ?? '') || job.prepared?.readOnly !== false)
          fail('LIVE_XG_COMMIT');
      }
      const baseFile = join(directory, 'prepared-commit.json');
      let base = await readJson(baseFile);
      if (!base) {
        if (!job.inLane) return blocked(messages.LIVE_XG_SCOPE);
        if (!await actionsDisabled()) fail('LIVE_XG_CI_MODE');
        if (await remoteHead(checkout, 'refs/heads/' + plan.branch, run) !== remoteBase) fail('LIVE_XG_ORIGIN');
        progress(working(plan.localRepairCommit ? 'Conciliar el commit verificado del correctivo.' :
          'Registrar sólo los archivos del correctivo en la rama de la tarjeta.'));
        base = { commit: await ownedCommit(job, plan, directory, checkout, run, authorize), pin: job.prepared.pin,
          ...(candidateReviewSha256 && { candidateReviewSha256 }) };
        await seal(baseFile, base);
      }
      if (!sha.test(base.commit ?? '') || base.pin !== job.prepared?.pin || base.candidateReviewSha256 !== candidateReviewSha256 ||
          plan.localRepairCommit && base.commit !== plan.localRepairCommit)
        fail('LIVE_XG_COMMIT');
      let pushed = await readJson(join(directory, 'push-verified.json'));
      if (!pushed) {
        if (!job.inLane || !await actionsDisabled()) fail(job.inLane ? 'LIVE_XG_CI_MODE' : 'LIVE_XG_SCOPE');
        let commit = base.commit;
        if (remoteBase !== plan.baseCommit) {
          progress(working('Incorporar la actualización remota de la misma rama y conservar ambas novedades.'));
          commit = await integrateNewBase({ checkout, plan, localCommit: commit, path: directory, run, authorize });
        }
        if (plan.dependsOn) {
          const prior = findJob(plan.dependsOn);
          const publishedLts = prior?.receipt?.xgestionDelivery?.commit;
          if (prior?.phase !== 'delivered' || !sameEntry(prior.card, plan.dependsOn) || !sha.test(publishedLts ?? ''))
            return blocked('La rama v189 espera la entrega LTS y el cierre de su instalador.', 'El commit local está registrado. Luego corresponde integrar LTS.');
          commit = await integratePredecessor({ checkout, plan, predecessor: publishedLts, localCommit: base.commit, path: directory, run, authorize });
        }
        for (const earlier of batch.predecessors ?? []) {
          if (!sha.test(earlier ?? '')) fail('LIVE_XG_SCOPE');
          await run(checkout, ['merge-base', '--is-ancestor', earlier, commit]);
        }
        const ref = 'refs/heads/' + plan.branch;
        const before = await remoteHead(checkout, ref, run);
        if (before !== commit) {
          const exact = await validateCheckout(checkout, job.prepared, run);
          if (before !== remoteBase || exact.head !== commit || exact.files.length) fail('LIVE_XG_ORIGIN');
          if (!await authorize('push')) fail('LIVE_XG_SCOPE');
          const intent = join(directory, 'push-intent.json');
          const previous = await readJson(intent);
          if (previous && previous.commit !== commit) fail('LIVE_XG_ORIGIN');
          if (!previous) await seal(intent, { commit, ref, base: remoteBase });
          progress(working('Verificar el push exacto de la revisión antes de generar el FAT JAR.'));
          try { await run(checkout, ['push', '--no-follow-tags', 'origin', commit + ':' + ref]); }
          catch { /* Read the branch before deciding whether a retry is necessary. */ }
          if (await remoteHead(checkout, ref, run) !== commit) fail('LIVE_XG_ORIGIN');
        }
        pushed = { commit, pin: job.prepared.pin };
        await seal(join(directory, 'push-verified.json'), pushed);
      }
      if (!sha.test(pushed.commit ?? '') || pushed.pin !== job.prepared.pin) fail('LIVE_XG_COMMIT');
      if (fast && !job.receipt.ltsStage) {
        const stageFile = join(directory, 'lts-stage.json');
        let stage = await readJson(stageFile);
        if (!stage) {
          const exact = await validateCheckout(checkout, job.prepared, run);
          if (exact.head !== pushed.commit || exact.files.length ||
              await remoteHead(checkout, 'refs/heads/' + plan.branch, run) !== pushed.commit) fail('LIVE_XG_COMMIT');
          const { cardId, entryActionId, qaReturnId, preparationEvidence, qa, noveltyTitle } = plan;
          const profile = digest(JSON.stringify([plan.release.scope.targets, plan.release.build, qa.boardId, qa.qaListId]));
          stage = { cardId, entryActionId, qaReturnId, preparationEvidence, qa, noveltyTitle, profile,
            commit: pushed.commit, pin: pushed.pin, stagedAt: new Date().toISOString() };
          await seal(stageFile, stage);
        }
        if (stage.commit !== pushed.commit || stage.pin !== pushed.pin) fail('LIVE_XG_COMMIT');
        return { phase: 'waiting', reason: 'Correctivo integrado. Espera el FAT JAR de la tanda.',
          next: 'Agrupar las tarjetas listas de 189-LTS.', preparedCommit: pushed.commit,
          stage, developmentRelease: { developmentRoot: checkout, commit: pushed.commit } };
      }
      if (fast && !group) {
        const selected = await ltsGroups.select(job, listJobs, async (ancestor, head) => {
          try { await run(checkout, ['merge-base', '--is-ancestor', ancestor, head]); return true; }
          catch { return false; }
        }, staged => currentMembers(staged.map(({ candidate, stage }) => ({ job: candidate, member: { ...stage, branch: plan.branch } })),
          'group'), { existingOnly: Boolean(plan.validationRepairCommit) });
        if (selected.phase) return selected;
        if (!sameEntry(selected.stages[0], plan)) {
          const delivered = readXGestionDelivery(stateDir, { ...job.card, pendingQaCommentId: plan.qaReturnId });
          return delivered?.closed ? { phase: 'delivered', xgestionDelivery: delivered, next: 'QA debe verificar la entrega.' }
            : { phase: 'waiting', reason: 'Esta tarjeta comparte el FAT JAR de la tanda.', next: 'Verificar el pase grupal a QA.' };
        }
        group = selected;
        ltsBatchMode = 'batch-final';
      }
      const frozenCommit = group?.commit ?? pushed.commit;
      const commit = plan.validationRepairCommit ?? frozenCommit;
      if (!release) {
        const members = group?.stages.slice(1);
        const delivery = { ...plan.release, build: { ...plan.release.build, developmentRoot: checkout },
          scope: { ...plan.release.scope, cardId: plan.cardId, entryActionId: plan.entryActionId,
            qaCommentId: plan.qaReturnId, qaListId: plan.qa.qaListId, branch: plan.branch, commit, ...batch.scope,
            ...(group && { ltsBatchId: group.id, ltsBatchMode, ltsMembers: members.map(member => ({
              cardId: member.cardId, entryActionId: member.entryActionId, qaCommentId: member.qaReturnId,
              qaListId: member.qa.qaListId,
            })) }) },
          qa: qaFor(plan, commit), ...(group && { qaMembers: members.map(member => qaFor(member, commit)) }),
        };
        if (plan.validationRepairCommit) {
          const parent = (await run(checkout, ['show', '-s', '--format=%P', commit])).trim();
          const changed = (await run(checkout, ['diff', '--name-only', '-z', frozenCommit, commit])).split('\0').filter(Boolean);
          const preparedPaths = new Set(reviewedReceipt(job, plan)?.files?.map(file => file.path));
          if (parent !== frozenCommit || !changed.length ||
              changed.some(path => path === novelty || !preparedPaths.has(path))) fail('LIVE_XG_REVIEW');
          await retryUnpublishedDelivery({ stateDir, scope: { ...delivery.scope, commit: frozenCommit }, nextCommit: commit,
            authorize: async () => await authorize('validation-repair') && await actionsDisabled() &&
              await remoteHead(checkout, 'refs/heads/' + plan.branch, run) === commit });
        }
        await mkdir(delivery.directory, { recursive: true, mode: 0o700 });
        const providers = await adapters({ plan: delivery, stateDir, powershell, verifyAuthority });
        const allowed = new Set(delivery.allowedEffects ?? []);
        release = await openDelivery({ stateDir, plan: delivery, adapters: providers,
          authorize: effect => allowed.has(effect.split(':')[0]) && authorize(effect) });
      }
      const step = await release.step();
      return { ...step, preparedCommit: commit,
        ...(step.phase === 'delivered' && { xgestionDelivery: { commit,
          ...(candidateReviewSha256 && { candidateReviewSha256 }) } }) };
    } catch (error) {
      if (error.message === 'LIVE_DELIVERY_SHARED_RESERVATION' || error.code === 'RECOVERY_BUSY')
        return blocked('Otra entrega conserva la reserva compartida de publicación.', 'Workflow App vuelve a consultar sus recibos.');
      return blocked(messages[error.message] ?? 'Falta comprobar un paso de la entrega de XGestión.');
    }
  } };
}
