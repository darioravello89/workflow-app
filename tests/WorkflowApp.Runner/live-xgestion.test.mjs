import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { createLiveXGestion, createXGestionPlanRefresher } from '../../src/WorkflowApp.Runner/live-xgestion.mjs';
import { createLtsGroupSelector } from '../../src/WorkflowApp.Runner/live-lts-batch.mjs';
import { advanceLiveDelivery } from '../../src/WorkflowApp.Runner/live-delivery.mjs';
import { applyVerifiedIntegration, loadVerifiedIntegration, verifiedSyncControls } from '../../src/WorkflowApp.Runner/live-xgestion-integrate.mjs';

const cmd = promisify(execFile);
const id = value => value.repeat(24);
const novelty = 'src/META-INF/xsoft/novedades.json';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const repo = 'darioravello89/xgestion2';

test('loads a newly registered XGestion delivery without replacing the active delivery', async t => {
  const root = await mkdtemp(join(tmpdir(), 'xgestion-app-plan-refresh-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'xgestion-deliveries');
  await mkdir(directory);
  const load = (name, cardId, entryActionId) => writeFile(join(directory, name), JSON.stringify({ cardId, entryActionId }));
  const active = [];
  const refresh = createXGestionPlanRefresher({ stateDir: root, prepare: plan => ({ plan, receipt: {} }),
    install: additions => active.push(...additions) });

  await load('first.json', id('a'), id('b'));
  await refresh(['first.json']);
  const running = active[0];
  running.receipt.build = 'running';

  await load('second.json', id('c'), id('d'));
  await load('duplicate.json', id('a'), id('b'));
  await assert.rejects(refresh(['first.json', 'second.json', 'duplicate.json']), /LIVE_XG_SCOPE/);
  await assert.rejects(refresh(['second.json']), /LIVE_XG_SCOPE/);
  assert.deepEqual(active, [running]);

  await refresh(['first.json', 'second.json']);
  await refresh(['first.json', 'second.json']);
  assert.equal(active.length, 2);
  assert.equal(active[0], running);
  assert.equal(active[0].receipt.build, 'running');
  assert.equal(active[1].plan.cardId, id('c'));
});

async function setup(t, { first = true, drift = false, dependency = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'xgestion-app-delivery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const branch = first ? 'release/189-lts' : 'release/189';
  const checkout = join(root, 'checkout');
  await mkdir(join(checkout, dirname(novelty)), { recursive: true });
  const execute = (cwd, args, env = {}) => cmd('git', ['--literal-pathspecs', '-C', cwd, ...args],
    { env: { ...process.env, ...env }, windowsHide: true }).then(out => out.stdout);
  const git = (...args) => execute(checkout, args).then(out => out.trim());
  const name = join(checkout, novelty);
  const write = (...rows) => writeFile(name, JSON.stringify(rows.map(titulo => ({ titulo })), null, 2) + '\n');
  await git('init', '--initial-branch=' + branch);
  await git('config', 'user.name', 'Workflow fixture');
  await git('config', 'user.email', 'fixture@example.invalid');
  await git('remote', 'add', 'origin', 'https://github.com/' + repo + '.git');
  await write('Anterior');
  await git('add', '.');
  await git('commit', '-m', 'Base');
  const baseCommit = await git('rev-parse', 'HEAD');
  const gitCommonDir = await git('rev-parse', '--path-format=absolute', '--git-common-dir');
  let remote = baseCommit;
  if (drift) {
    await git('switch', '-c', 'fixture-upstream');
    await write('Novedad remota', 'Anterior');
    await git('add', '.');
    await git('commit', '-m', 'Trabajo remoto');
    remote = await git('rev-parse', 'HEAD');
    await git('switch', branch);
  }
  const headAtOrigin = remote;
  await write('Novedad de la tarjeta', 'Anterior');
  const device = 'src/logic.java';
  await writeFile(join(checkout, device), 'class Example {}\n');
  const card = { cardId: id('a'), entryActionId: id('b'), branch, source: 'xgestion', ticket: 25850 };
  const prepared = { cardId: card.cardId, entryActionId: card.entryActionId, branch, repository: repo,
    checkout, gitCommonDir, head: baseCommit, pin: 'sealed preparation', pendingQaCommentId: first ? null : id('c') };
  const files = [{ path: novelty, change: ' M', sha256: digest(await readFile(name)) },
    { path: device, change: '??', sha256: digest(await readFile(join(checkout, device))) }];
  const job = { card, prepared, inLane: true, id: card.cardId + ':' + card.entryActionId,
    receipt: { files, pin: prepared.pin, approval: { revision: 1 } } };
  const plan = { cardId: card.cardId, entryActionId: card.entryActionId, branch, ticket: card.ticket, baseCommit,
    qaReturnId: prepared.pendingQaCommentId, title: '[fix] - Corregir la compra',
    body: 'Aclara el saldo antes de guardar el remito.', noveltyTitle: 'Novedad de la tarjeta',
    ...(drift && { publishBase: remote }), ...(dependency && { dependsOn: { branch: 'release/189-lts', cardId: id('e'), entryActionId: id('f') } }),
    qa: { qaListId: id('d') }, release: { directory: join(root, 'delivery'), build: {}, drive: {}, ftps: {}, installer: {},
      allowedEffects: ['jar-seal'], scope: {} } };
  const calls = [];
  const options = { plan, stateDir: root, route: { checkout, branch, repository: repo, remote: 'origin' },
    verifyAuthority: async () => true, isCurrent: async () => true, actionsDisabled: async () => true, lookup: () => null,
    async run(cwd, args, env) {
      if (args[0] === 'ls-remote') return remote + '\t' + args.at(-1);
      if (args[0] === 'fetch') return execute(cwd, ['update-ref', 'FETCH_HEAD', headAtOrigin]);
      if (args[0] === 'push') {
        remote = args.at(-1).split(':')[0];
        calls.push('push');
        throw Error('Reply lost after updating the branch');
      }
      return execute(cwd, args, env);
    },
    adapters: async () => ({}),
    async openDelivery({ plan: preparedDelivery }) {
      calls.push(preparedDelivery.scope.qaCommentId === null ? 'first-plan' : 'correction-plan');
      return { step: async () => ({ phase: 'delivered' }) };
    },
  };
  return { options, job, calls, git, name };
}

test('seals worker files, reconciles a newer LTS commit and resumes after a lost push response', async t => {
  const { options, job, calls, git, name } = await setup(t, { drift: true });
  const result = await createLiveXGestion(options).step(job);
  assert.equal(result.phase, 'delivered', result.reason);
  assert.equal(result.xgestionDelivery.commit, await git('rev-parse', 'HEAD'));
  assert.deepEqual(JSON.parse(await readFile(name, 'utf8')).map(row => row.titulo),
    ['Novedad de la tarjeta', 'Novedad remota', 'Anterior']);
  assert.equal(await git('status', '--porcelain=v1'), '');
  assert.equal((await createLiveXGestion(options).step({ ...job, inLane: false })).phase, 'delivered');
  assert.deepEqual(calls, ['push', 'first-plan', 'first-plan']);
});

test('integrates two LTS preparations and preserves both admissions when repairing their unpublished group', async t => {
  const { options, job, git, calls, name } = await setup(t);
  const checkout = options.route.checkout;
  const timestamp = () => createLtsGroupSelector({ stateDir: options.stateDir });
  options.plan.preparationEvidence = 'e'.repeat(64);
  options.plan.qa.boardId = id('4');
  options.plan.release.scope = { owner: 'group-repair-test', targets: {
    'jar-drive': 'drive-jar', 'jar-ftps': 'ftps-jar', 'installer-drive': 'drive-exe', 'installer-ftps': 'ftps-exe',
  } };
  job.card.pendingQaCommentId = null;
  const create = argument => createLiveXGestion({ ...options, plan: argument, ltsGroups: timestamp() });
  const first = await create(options.plan).step(job);
  assert.equal(first.developmentRelease?.developmentRoot, checkout, first.reason);
  assert.equal(first.stage?.commit, await git('rev-parse', 'HEAD'));
  assert.deepEqual(calls, ['push']);
  job.receipt.ltsStage = first.stage;

  const next = structuredClone(job);
  next.card.cardId = next.prepared.cardId = id('7');
  next.card.entryActionId = next.prepared.entryActionId = id('8');
  next.card.ticket++;
  next.id = next.card.cardId + ':' + next.card.entryActionId;
  next.prepared.pin = next.receipt.pin = 'second verified preparation';
  next.prepared.head = first.stage.commit;
  delete next.receipt.ltsStage;
  const newerTitle = 'Novedad de la segunda tarjeta';
  await writeFile(name, JSON.stringify([{ titulo: newerTitle }, ...JSON.parse(await readFile(name, 'utf8'))]) + '\n');
  await writeFile(join(checkout, 'src/Next.java'), 'class Next {}\n');
  next.receipt.files = [{ path: novelty, change: ' M', sha256: digest(await readFile(name)) },
    { path: 'src/Next.java', change: '??', sha256: digest(await readFile(join(checkout, 'src/Next.java'))) }];
  const plan = { ...options.plan, ...next.card, baseCommit: next.prepared.head, noveltyTitle: newerTitle };
  const second = await create(plan).step(next);
  assert.equal(second.stage?.commit, await git('rev-parse', 'HEAD'), second.reason);
  next.receipt.ltsStage = second.stage;
  const jobs = [job, next];
  const lookup = member => jobs.find(item => item.card.cardId === member.cardId);
  let builds = 0;
  let failedScope;
  options.openDelivery = async ({ plan: groupedPlan }) => {
    builds++;
    assert.equal(groupedPlan.scope.commit, second.stage.commit);
    assert.equal(groupedPlan.scope.ltsMembers[0].cardId, next.card.cardId);
    assert.equal(groupedPlan.qaMembers[0].noveltyTitle, newerTitle);
    failedScope = groupedPlan.scope;
    return { step: async () => ({ phase: 'delivery-building' }) };
  };
  assert.equal((await create(options.plan).step(job, undefined, lookup, () => jobs)).phase, 'delivery-building');
  assert.equal((await create(plan).step(next, undefined, lookup, () => jobs)).phase, 'waiting');
  assert.equal(builds, 1);

  await advanceLiveDelivery({ stateDir: options.stateDir, scope: failedScope, authorize: () => true, provider: {
    async observe() { return { state: 'absent', safeToRetry: true }; },
    async apply() {},
  } });
  const failed = join(options.stateDir, 'builds', job.card.cardId, job.card.entryActionId);
  await mkdir(failed, { recursive: true });
  const ended = spawnSync(process.execPath, ['-e', '']).pid;
  await writeFile(join(failed, 'phase.json'), JSON.stringify({ ...failedScope, pid: ended, phase: 'blocked', validationFailed: true }));
  await writeFile(join(checkout, 'src/logic.java'), 'class Example { int corrected; }\n');
  await git('add', 'src/logic.java');
  await git('commit', '-m', 'Corregir validación de la tanda');
  const repaired = await git('rev-parse', 'HEAD');
  await assert.rejects(options.run(checkout, ['push', 'origin', repaired + ':refs/heads/' + job.card.branch]));

  options.openDelivery = async ({ plan: repairedPlan }) => {
    assert.deepEqual(repairedPlan.scope, { ...failedScope, commit: repaired });
    assert.equal(repairedPlan.qa.commit, repaired);
    assert.equal(repairedPlan.qaMembers[0].commit, repaired);
    return { step: async () => ({ phase: 'delivery-building' }) };
  };
  const retry = { ...options.plan, validationRepairCommit: repaired };
  const resumed = await create(retry).step(job, undefined, lookup, () => jobs);
  assert.equal(resumed.phase, 'delivery-building', resumed.reason);
  assert.equal(resumed.preparedCommit, repaired);
  const archive = JSON.parse(await readFile(join(failed + '.failed-' + failedScope.commit, 'superseded-delivery.json'), 'utf8'));
  assert.equal(archive.scope.commit, failedScope.commit);
  assert.equal(archive.scope.ltsBatchId, failedScope.ltsBatchId);
});

test('the final LTS admission can publish FTPS after its verified handoff leaves Development', async t => {
  const { options, job } = await setup(t);
  options.plan.release.allowedEffects.push('jar-ftps', 'qa-comment');
  const checks = [];
  options.selectLtsBatch = async () => ({ scope: { ltsBatchId: 'd'.repeat(64), ltsBatchMode: 'batch-final' },
    predecessors: [options.plan.baseCommit] });
  options.openDelivery = async ({ plan, authorize }) => {
    assert.equal(plan.scope.ltsBatchMode, 'batch-final');
    return { async step() {
      checks.push([await authorize('jar-ftps'), await authorize('qa-comment')]);
      return { phase: 'delivery-publishing' };
    } };
  };
  const delivery = createLiveXGestion(options);
  assert.equal((await delivery.step(job)).phase, 'delivery-publishing');
  assert.equal((await delivery.step({ ...job, inLane: false })).phase, 'delivery-publishing');
  assert.deepEqual(checks, [[true, true], [true, false]]);
});

test('the final LTS commit must contain each earlier Drive handoff commit', async t => {
  const { options, job, calls } = await setup(t);
  options.selectLtsBatch = async () => ({ scope: { ltsBatchId: 'd'.repeat(64), ltsBatchMode: 'batch-final' },
    predecessors: ['e'.repeat(40)] });
  assert.equal((await createLiveXGestion(options).step(job)).phase, 'delivery-blocked');
  assert.equal(calls.includes('push'), false);
});

test('publishes an initial feature with its exact visual approval and a feature commit', async t => {
  const { options, job, calls, git } = await setup(t);
  options.plan.title = '[feat] [25850] - Agrega exclusiones por medio';
  assert.throws(() => createLiveXGestion(options), /LIVE_XG_SCOPE/);
  const approval = { id: '428d6060-cc12-4226-b1a3-945a0d10c861', revision: 1, hash: 'a'.repeat(64) };
  options.plan.approval = approval;
  assert.throws(() => createLiveXGestion({ ...options, plan: { ...options.plan, qaReturnId: id('c') } }), /LIVE_XG_SCOPE/);

  const delivery = createLiveXGestion(options);
  const altered = { ...job, receipt: { ...job.receipt, approval: { ...approval, revision: 2, decision: 'approve' } } };
  assert.equal((await delivery.step(altered)).phase, 'delivery-blocked');
  assert.deepEqual(calls, []);

  const approved = { ...job, receipt: { ...job.receipt, approval: { ...approval, decision: 'approve' } } };
  assert.equal((await delivery.step(approved)).phase, 'delivered');
  assert.equal(await git('log', '-1', '--format=%s'), options.plan.title);
  assert.deepEqual(calls, ['push', 'first-plan']);
});

test('registers an independent v189 correction without publishing before verified LTS', async t => {
  const { options, job, calls, git } = await setup(t, { first: false, dependency: true });
  const result = await createLiveXGestion(options).step(job);
  assert.equal(result.phase, 'delivery-blocked');
  assert.match(result.reason, /espera la entrega LTS/);
  assert.notEqual(await git('rev-parse', 'HEAD'), job.prepared.head);
  assert.deepEqual(calls, []);
});

test('keeps a new LTS correction parked until the delivery using its current SHA closes', async t => {
  const { options, job, calls, git } = await setup(t);
  const predecessor = { cardId: id('e'), entryActionId: id('f') };
  options.plan.startAfterDelivery = predecessor;
  const delivery = createLiveXGestion(options);
  assert.equal((await delivery.step(job)).phase, 'waiting');
  const unrelated = { phase: 'delivered', card: { ...predecessor, entryActionId: id('d') },
    receipt: { xgestionDelivery: { commit: '4'.repeat(40) } } };
  assert.equal((await delivery.step(job, undefined, () => unrelated)).phase, 'waiting');
  assert.equal(await git('rev-parse', 'HEAD'), job.prepared.head);
  assert.deepEqual(calls, []);
  const verified = { ...unrelated, card: predecessor };
  assert.equal((await delivery.step(job, undefined, () => verified)).phase, 'delivered');
  assert.deepEqual(calls, ['push', 'first-plan']);
});

test('resumes the verified repair from the original commit and waits for the exact prior delivery', async t => {
  const { options, job, calls, git } = await setup(t, { first: false });
  await git('add', '.');
  await git('commit', '-m', 'Correctivo local revisado');
  const commit = await git('rev-parse', 'HEAD');
  const tree = await git('rev-parse', 'HEAD^{tree}');
  job.prepared.readOnly = false;
  delete job.receipt.approval;
  options.plan.localRepairCommit = commit;
  options.plan.startAfterDelivery = { cardId: id('e'), entryActionId: id('f') };
  const prior = { phase: 'delivered', card: options.plan.startAfterDelivery,
    receipt: { xgestionDelivery: { commit: '4'.repeat(40) } } };

  const delivery = createLiveXGestion(options);
  assert.equal((await delivery.step(job)).phase, 'waiting');
  assert.equal((await delivery.step(job, undefined, () => prior)).phase, 'delivery-blocked');
  assert.deepEqual(calls, []);

  job.receipt.localRepair = { commit, tree, planSha256: '3'.repeat(64) };
  const delivered = await delivery.step(job, undefined, () => prior);
  assert.equal(delivered.phase, 'delivered', delivered.reason);
  assert.equal(delivered.xgestionDelivery.commit, commit);
  assert.equal(await git('rev-parse', 'HEAD'), commit);
  assert.equal(await git('log', '-1', '--format=%B'), 'Correctivo local revisado');
  assert.deepEqual(calls, ['push', 'correction-plan']);

  delete job.receipt.localRepair;
  assert.equal((await delivery.step(job, undefined, () => prior)).phase, 'delivery-blocked');
  assert.deepEqual(calls, ['push', 'correction-plan']);
});

test('does not stage different bytes or start a release if the worker seal changed', async t => {
  const { options, job, calls, git, name } = await setup(t);
  await writeFile(name, '[]\n');
  const result = await createLiveXGestion(options).step(job);
  assert.equal(result.phase, 'delivery-blocked');
  assert.equal(await git('rev-parse', 'HEAD'), job.prepared.head);
  assert.equal(await git('diff', '--cached', '--name-only'), '');
  assert.deepEqual(calls, []);
});

test('delivers a verified correction to the sealed candidate without replacing its approval or provenance', async t => {
  const { options, job, calls, git } = await setup(t);
  const testedBytes = 'class Example { boolean normalized; }\n';
  const path = 'src/logic.java';
  await writeFile(join(options.route.checkout, path), testedBytes);
  job.receipt.approval = { id: 'definition', revision: 1, hash: 'original', decision: 'approve' };
  options.plan.approval = { id: 'definition', revision: 1, hash: 'original' };
  const review = { workerPin: job.prepared.pin, initialFilesSha256: digest(JSON.stringify(job.receipt.files)),
    files: job.receipt.files.map(file => file.path === path ? { ...file, sha256: digest(testedBytes) } : file),
    checks: [{ name: 'Focal currency calculation', exitCode: 0 }] };
  options.plan.candidateReview = { ...review, initialFilesSha256: '0'.repeat(64) };
  const invalid = await createLiveXGestion(options).step(job);
  assert.equal(invalid.phase, 'delivery-blocked');
  assert.deepEqual(calls, []);
  assert.equal(await git('rev-parse', 'HEAD'), job.prepared.head);

  options.plan.candidateReview = review;
  const verified = await createLiveXGestion(options).step(job);
  assert.equal(verified.phase, 'delivered', verified.reason);
  assert.equal(verified.xgestionDelivery.candidateReviewSha256, digest(JSON.stringify(review)));
  assert.equal(await git('show', 'HEAD:' + path), testedBytes.trim());
  assert.equal(job.receipt.approval.hash, 'original');
  assert.notEqual(job.receipt.files.find(file => file.path === path).sha256, digest(testedBytes));
  assert.deepEqual(calls, ['push', 'first-plan']);
});

async function integrationConflict(t, { autocrlf = false, cashClose = false, incomingSync = false,
  candidatePath = 'src/ModuloVentas/Vistas/FormCierreCajaCiego.java' } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'xgestion-integration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = join(root, 'checkout');
  const path = cashClose ? 'src/ModuloVentas/Vistas/FormCierreDeCaja.java'
    : 'src/Integraciones/Sincronizador/Sincronizacion/Sincronizacion.java';
  const file = join(checkout, path);
  await mkdir(dirname(file), { recursive: true });
  const run = (cwd, args, env = {}) => cmd('git', ['-C', cwd, ...args],
    { env: { ...process.env, ...env }, windowsHide: true }).then(result => result.stdout);
  const git = (...args) => run(checkout, args).then(out => out.trim());
  await git('init', '-b', 'normal');
  await git('config', 'user.email', 'fixture@example.invalid');
  await git('config', 'user.name', 'Workflow fixture');
  await git('config', 'core.autocrlf', String(autocrlf));
  await writeFile(file, 'base\n');
  await git('add', '--', path);
  await git('commit', '-m', 'Base');
  await git('branch', 'lts');
  await writeFile(file, 'normal\n');
  await git('commit', '-am', 'Normal');
  const normalBase = await git('rev-parse', 'HEAD');
  if (cashClose) {
    const candidate = join(checkout, candidatePath);
    await mkdir(dirname(candidate), { recursive: true });
    await writeFile(candidate, 'reviewed QA changes\n');
    await git('add', '--', candidatePath);
    await git('commit', '-m', 'Candidate after review');
  }
  const localCommit = await git('rev-parse', 'HEAD');
  await git('switch', 'lts');
  await writeFile(file, 'lts\n');
  if (incomingSync) {
    const syncPath = 'src/Integraciones/Sincronizador/Sincronizacion/Sincronizacion.java';
    const syncFile = join(checkout, syncPath);
    await mkdir(dirname(syncFile), { recursive: true });
    await writeFile(syncFile, 'incoming synchronization code\n');
    await git('add', '--', syncPath);
  }
  await git('commit', '-am', 'LTS');
  const predecessor = await git('rev-parse', 'HEAD');
  await git('switch', 'normal');
  const scratch = join(root, 'resolved.java');
  const resolved = 'normal + lts\n';
  const sourceBytes = autocrlf ? resolved.replaceAll('\n', '\r\n') : resolved;
  await writeFile(scratch, sourceBytes);
  await assert.rejects(git('merge', '--no-commit', '--no-ff', predecessor), { code: 1 });
  const stages = (await git('ls-files', '-u')).split('\n').map(line => {
    const [mode, sha, num] = line.split(/\s+/);
    return { mode, sha, stage: Number(num) };
  });
  await writeFile(file, sourceBytes);
  await git('add', '--', path);
  const indexTree = await git('write-tree');
  // The tested proof uses the exact sealed bytes, before Git's checkout filters.
  const proofGit = (...args) => run(checkout, args, { GIT_INDEX_FILE: join(root, 'proof.index') }).then(out => out.trim());
  await proofGit('read-tree', indexTree);
  const blob = await proofGit('hash-object', '-w', '--no-filters', scratch);
  await proofGit('update-index', '--cacheinfo', `100644,${blob},${path}`);
  const tree = await proofGit('write-tree');
  await git('merge', '--abort');
  const proof = { localCommit, predecessor, tree, files: [{ path, action: 'replace', source: scratch,
    sha256: digest(sourceBytes), stages }], verified: true, checks: { v1: 'passed', v2: 'passed', integrity: 'passed' } };
  const request = { checkout, localCommit, predecessor, directory: root, run, baselineCommit: normalBase };
  return { git, path, proof, request, indexTree, resolved, normalBase };
}

test('requires exact tested synchronization merge proof before resolving a conflict', async t => {
  const { git, proof, request } = await integrationConflict(t);
  await assert.rejects(loadVerifiedIntegration({ ...request, readProof: () => ({ ...proof, checks: { ...proof.checks, v1: 'missing' } }) }),
    { message: 'LIVE_XG_MERGE' });
  assert.equal(await git('status', '--porcelain=v1'), '');
  const integration = await loadVerifiedIntegration({ ...request, readProof: () => proof });
  await applyVerifiedIntegration({ ...request, integration });
  assert.equal(await git('write-tree'), proof.tree);
  assert.equal(await git('ls-files', '-u'), '');
});

test('preserves the raw CRLF proof and resumes a conflict already staged with the canonical Git tree', async t => {
  const { git, path, proof, request, indexTree, resolved } = await integrationConflict(t, { autocrlf: true });
  assert.notEqual(proof.tree, indexTree);

  for (let attempt = 0; attempt < 2; attempt++) {
    const integration = await loadVerifiedIntegration({ ...request, readProof: () => proof });
    assert.equal(integration.tree, proof.tree);
    assert.equal(integration.indexTree, indexTree);
    await applyVerifiedIntegration({ ...request, integration });
    assert.equal(await git('rev-parse', 'MERGE_HEAD'), request.predecessor);
    assert.equal(await git('write-tree'), indexTree);
    assert.equal(await request.run(request.checkout, ['show', `:${path}`]), resolved);
    assert.equal(await git('ls-files', '-u'), '');
    assert.equal(await git('diff', '--name-only'), '');
  }
});

function cashCloseProof({ proof, normalBase }) {
  return { predecessor: proof.predecessor, files: proof.files, verified: true,
    reviewedCashClose: { normalBase, tests: [{ name: 'Cierre de caja normal y sucursal', exitCode: 0 }] } };
}

async function sealCashCloseProof(request, proof) {
  const path = join(request.directory, 'verified-integration.json');
  const bytes = JSON.stringify(proof);
  await writeFile(path, bytes);
  return { ...request, reviewedCashCloseProof: { path, sha256: digest(bytes) } };
}

test('uses reviewed cash close conflict bytes for the later scoped QA commit', async t => {
  const fixture = await integrationConflict(t, { cashClose: true, autocrlf: true });
  const { git, path, request, indexTree, resolved, proof } = fixture;
  const reviewed = cashCloseProof(fixture);
  await assert.rejects(loadVerifiedIntegration({ ...request, readProof: () => reviewed }), { message: 'LIVE_XG_MERGE' });
  const tampered = structuredClone(reviewed);
  tampered.files[0].stages[1].sha = '0'.repeat(40);
  const sealed = await sealCashCloseProof(request, reviewed);
  await writeFile(sealed.reviewedCashCloseProof.path, JSON.stringify(tampered));
  await assert.rejects(loadVerifiedIntegration(sealed), { message: 'LIVE_XG_MERGE' });
  await assert.rejects(loadVerifiedIntegration(await sealCashCloseProof(request, tampered)), { message: 'LIVE_XG_MERGE' });
  const integration = await loadVerifiedIntegration(await sealCashCloseProof(request, reviewed));
  assert.equal(integration.tree, proof.tree);
  assert.equal(integration.indexTree, indexTree);
  await applyVerifiedIntegration({ checkout: request.checkout, predecessor: request.predecessor, integration, run: request.run });
  assert.equal(await git('write-tree'), indexTree);
  assert.equal(await git('show', `:${path}`), resolved.trimEnd());
  assert.equal(await git('ls-files', '-u'), '');
});

test('does not accept a cash close review for a wider QA revision or an incoming sync change', async t => {
  for (const options of [{ candidatePath: 'src/ModuloVentas/Entidades/Venta.java' }, { incomingSync: true }]) {
    const fixture = await integrationConflict(t, { cashClose: true, ...options });
    await assert.rejects(loadVerifiedIntegration(await sealCashCloseProof(fixture.request, cashCloseProof(fixture))),
      { message: 'LIVE_XG_MERGE' });
    assert.equal(await fixture.git('status', '--porcelain=v1'), '');
  }
});

test('accepts a documented receiver pass and equivalent producer baseline, and rejects changed behavior', () => {
  const baseline = 'a'.repeat(40);
  const v1 = { releasedCommit: baseline, recipient: 'passed', expectedRows: 3, candidateRows: 6, releasedRows: 6,
    unchangedBackend: true };
  const proof = { checks: { v1: 'baseline-equivalent', v2: 'passed', integrity: 'passed' }, comparison: { v1 } };
  assert.equal(verifiedSyncControls(proof, baseline), true);
  assert.equal(verifiedSyncControls(proof, 'b'.repeat(40)), false);
  assert.equal(verifiedSyncControls({ ...proof, comparison: { v1: { ...v1, candidateRows: 9 } } }, baseline), false);
});

test('binds a technical revision of a QA correction to its recorded return and worker session', async t => {
  const { options, job, calls, git } = await setup(t, { first: false });
  const path = 'src/logic.java';
  const reviewedBytes = 'class Example { boolean reviewed; }\n';
  await writeFile(join(options.route.checkout, path), reviewedBytes);
  const evidenceSha256 = 'd'.repeat(64);
  const sessionId = '01a27fdb-3ef5-7903-bfad-cb84cd064a18';
  Object.assign(job.card, { kind: 'qa-correction', pendingQaCommentId: options.plan.qaReturnId });
  Object.assign(job.prepared, { readOnly: false, evidenceSha256 });
  delete job.receipt.approval;
  job.receipt.sessionId = sessionId;
  options.plan.title = `[fix] [${options.plan.ticket}] - Corregir la compra`;
  const review = { workerPin: job.prepared.pin, initialFilesSha256: digest(JSON.stringify(job.receipt.files)),
    qaReturn: { commentId: options.plan.qaReturnId, evidenceSha256, sessionId },
    files: job.receipt.files.map(file => file.path === path ? { ...file, sha256: digest(reviewedBytes) } : file),
    checks: [{ name: 'Focal del correctivo revisado', exitCode: 0 }] };
  options.plan.candidateReview = { ...review, qaReturn: { ...review.qaReturn, evidenceSha256: '2'.repeat(64) } };
  const refused = await createLiveXGestion(options).step(job);
  assert.equal(refused.phase, 'delivery-blocked');
  assert.equal(await git('rev-parse', 'HEAD'), job.prepared.head);
  assert.deepEqual(calls, []);

  options.plan.candidateReview = review;
  const delivered = await createLiveXGestion(options).step(job);
  assert.equal(delivered.phase, 'delivered', delivered.reason);
  assert.equal(delivered.xgestionDelivery.candidateReviewSha256, digest(JSON.stringify(review)));
  assert.equal(await git('show', 'HEAD:' + path), reviewedBytes.trim());
  assert.equal(await git('log', '-1', '--format=%s'), options.plan.title);
  assert.deepEqual(calls, ['push', 'correction-plan']);
});

test('accepts the exact staged Restobar, sale detail and cash close resolution with its reviewed test', async t => {
  const paths = ['src/ModuloRestobar/Vistas/formTicket.java', 'src/ModuloVentas/Entidades/VentaDetalle.java',
    'src/ModuloVentas/Vistas/FormCierreDeCaja.java', 'src/Utilidades/Pickers/FormProductoOpcionesPicker.java'];
  const regression = 'test/ModuloVentas/Entidades/TicketVentaEnvasePersistenciaTest.java';
  const root = await mkdtemp(join(tmpdir(), 'workflow-restobar-cash-merge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = join(root, 'checkout');
  await mkdir(checkout);
  const run = (cwd, args, env = {}) => cmd('git', ['-C', cwd, ...args], { env: { ...process.env, ...env } }).then(r => r.stdout);
  const git = (...args) => run(checkout, args).then(value => value.trim());
  async function write(pathsToChange, value) {
    for (const path of pathsToChange) {
      const file = join(checkout, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, value);
    }
  }
  await git('init', '-b', 'normal');
  await git('config', 'user.email', 'fixture@example.invalid');
  await git('config', 'user.name', 'Workflow fixture');
  await git('config', 'core.autocrlf', 'false');
  await write([...paths, regression], 'base\n');
  await git('add', '--', ...paths, regression);
  await git('commit', '-m', 'Base');
  await git('branch', 'lts');
  await write(paths, 'normal\n');
  await git('commit', '-am', 'Normal');
  const localCommit = await git('rev-parse', 'HEAD');
  await git('switch', 'lts');
  await write(paths, 'LTS\n');
  await git('commit', '-am', 'LTS');
  const predecessor = await git('rev-parse', 'HEAD');
  await git('switch', 'normal');
  await assert.rejects(git('merge', '--no-commit', '--no-ff', predecessor), { code: 1 });
  const unmerged = (await git('ls-files', '-u')).split('\n');
  const resolved = 'reviewed\n';
  const files = [];
  for (const [i, path] of paths.entries()) {
    const source = join(root, `resolved-${i}.java`);
    await writeFile(source, resolved);
    const stages = unmerged.filter(row => row.endsWith(`\t${path}`)).map(row => {
      const [mode, sha, stage] = row.split(/\s+/);
      return { mode, sha, stage: Number(stage) };
    });
    files.push({ path, source, sha256: digest(resolved), action: 'replace', stages });
  }
  const regressionSource = join(root, 'regression.java');
  await writeFile(regressionSource, resolved);
  await write([...paths, regression], resolved);
  await git('add', '--', ...paths, regression);
  const tree = await git('write-tree');
  const proof = { localCommit, predecessor, tree, files, verified: true, checks: { v1: 'passed', v2: 'passed', integrity: 'passed' },
    reviewedRestobarCashClose: { restobar: 'passed', saleDetail: 'passed', cashClose: 'passed',
      regression: { path: regression, source: regressionSource, sha256: digest(resolved), action: 'replace' } } };
  const request = { checkout, localCommit, predecessor, directory: root, run, baselineCommit: localCommit, readProof: () => proof };
  proof.reviewedRestobarCashClose.cashClose = 'pending';
  await assert.rejects(loadVerifiedIntegration(request), { message: 'LIVE_XG_MERGE' });
  proof.reviewedRestobarCashClose.cashClose = 'passed';
  const integration = await loadVerifiedIntegration(request);
  await applyVerifiedIntegration({ ...request, integration });
  assert.equal(await git('write-tree'), tree);
  assert.equal(await git('rev-parse', 'HEAD'), localCommit);
  await writeFile(join(checkout, regression), 'unexpected\n');
  await assert.rejects(applyVerifiedIntegration({ ...request, integration }), { message: 'LIVE_XG_MERGE' });
});
