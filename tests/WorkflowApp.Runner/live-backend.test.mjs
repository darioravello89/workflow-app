import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBackendPdfRecovery, createLiveBackend } from '../../src/WorkflowApp.Runner/live-backend.mjs';

const id = digit => digit.repeat(24);
const hash = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');

test('25849 validates the local PDF fixtures and waits for XGestión Empresa 1 without invoking the provider', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workflow-xgestion-pdf-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, 'live');
  const runDir = join(stateDir, 'runs', '0'.repeat(64));
  const contextDir = join(root, 'qa-local', '25849');
  await mkdir(runDir, { recursive: true });
  await mkdir(join(contextDir, 'prod-smoke'), { recursive: true });
  const original = '%PDF-1.7\noriginal';
  const sample = '%PDF-1.7\nsynthetic';
  const fileSha = content => createHash('sha256').update(content).digest('hex');
  const scope = { cardId: id('a'), entryActionId: id('b'), qaReturnId: id('c'), branch: 'release/189-lts' };
  const evidence = 'Conciliar la cabecera desde Compras.';
  const plan = { ...scope, ticket: 25849, qaCommentId: scope.qaReturnId, attachmentId: id('d'),
    pdfPath: join(runDir, 'qa-evidence.pdf'), pdfSha256: fileSha(original), pdfSizeBytes: original.length,
    backendSha: '1'.repeat(40), evidenceSha256: hash(evidence), workerPin: 'f'.repeat(64) };
  const job = { phase: 'blocked', resource: null, inLane: true,
    prepared: { pin: plan.workerPin }, receipt: { pin: plan.workerPin, files: [], sessionId: 'current' },
    card: { ...scope, kind: 'qa-diagnostic', pendingQaCommentId: scope.qaReturnId, qaEvidence: evidence } };
  let current = true;
  const recovery = createBackendPdfRecovery({ stateDir, plan,
    planPath: join(stateDir, '25849.json'), scriptPath: join(root, 'replay.cjs'),
    verifyAuthority: async () => true, isCurrent: async () => current,
    run: async () => assert.fail('El recuperador de XGestión no debe llamar al proveedor.') });
  const contextPath = join(contextDir, 'contexto-manual-empresa-1.json');
  const context = { schemaVersion: 1, ticket: plan.ticket, qaReturnId: plan.qaReturnId, companyId: 1,
    product: 'XGestión escritorio', status: 'pending-verified-qa-environment',
    fixture: { file: 'prod-smoke/factura-sintetica.pdf', sha256: fileSha(sample), synthetic: true } };
  const step = () => recovery.step(job, () => {});
  assert.equal(recovery.matches(job), true);
  assert.match((await step()).reason, /sello/);
  await writeFile(plan.pdfPath, original);
  assert.match((await step()).reason, /contexto/);
  await writeFile(contextPath, JSON.stringify(context));
  await writeFile(join(contextDir, context.fixture.file), sample);
  const prepared = await step();
  assert.equal(prepared.phase, 'delivery-blocked');
  assert.match(prepared.reason, /Empresa 1/);
  assert.match(prepared.next, /PDF sintético verificado/);
  assert.equal(prepared.responsible, 'Administrador del laboratorio');
  const requestCommentId = id('1'), requestAuthorId = id('2'), memberId = id('3');
  const jarSha256 = '4'.repeat(64), backendSha = '5'.repeat(40);
  const desktopQa = { schemaVersion: 1, requestCommentId, requestAuthorId, jarSha256, backendSha,
    stations: [{ memberId, site: 3, station: 6 }] };
  const deskPath = join(contextDir, 'contexto-recibo-xgestion.json');
  await writeFile(deskPath, JSON.stringify(desktopQa));
  const request = { id: requestCommentId, author: requestAuthorId, at: '2026-12-14T15:30:00.000Z',
    kind: 'request', entryActionId: scope.entryActionId, qaReturnId: scope.qaReturnId };
  job.card.desktopQaEvents = [request];
  const waiting = await step();
  assert.match(waiting.reason, /resultado de XGestión/);
  assert.equal(waiting.next, 'Esperar el resultado del PDF real en Trello desde PC Ale.');
  const reply = { id: id('6'), author: memberId, at: '2026-12-14T15:42:00.000Z',
    kind: 'result', requestCommentId, company: 1, site: 3, station: 6, executedAt: '2026-12-14T15:40:00.000Z',
    pdfSha256: plan.pdfSha256, jarSha256, backendSha, internalTaxes: 22052513, vatWithholding: 5094778,
    total: 232636657, result: 'CONCILIADO', saved: false };
  for (const change of [{ author: id('7') }, { station: 5 }, { requestCommentId: id('7') },
    { executedAt: '2026-12-14T15:29:59.000Z' }, { backendSha: plan.backendSha }, { saved: true },
    { pdfSha256: context.fixture.sha256 }, { internalTaxes: 0 }]) {
    job.card.desktopQaEvents = [request, { ...reply, ...change }];
    assert.match((await step()).reason, /resultado de XGestión/);
  }
  job.card.desktopQaEvents = [{ ...request, author: memberId }, reply];
  assert.match((await step()).reason, /pedido de evidencia/);
  job.card.desktopQaEvents = [request, reply];
  const reconciled = await step();
  assert.equal(reconciled.phase, 'delivery-blocked');
  assert.match(reconciled.reason, /concilió/);
  assert.equal(reconciled.responsible, 'Desarrollo');
  job.card.desktopQaEvents = [request, reply, { ...reply, id: id('8'), at: '2026-12-14T15:45:00.000Z',
    executedAt: '2026-12-14T15:44:00.000Z', result: 'REPRODUCIDO', internalTaxes: 0 }];
  assert.match((await step()).reason, /reprodujo/);

  const pc9 = { memberId: id('9'), site: 4, station: 9 };
  const pc9Reply = { ...reply, id: id('9'), author: pc9.memberId, site: pc9.site, station: pc9.station };
  job.card.desktopQaEvents = [request, pc9Reply];
  assert.equal((await step()).phase, 'waiting');
  await writeFile(deskPath, JSON.stringify({ ...desktopQa, stations: [pc9] }));
  job.card.desktopQaEvents = [request];
  const waitingPc9 = await step();
  assert.equal(waitingPc9.phase, 'waiting');
  assert.match(waitingPc9.next, /PC9/);
  assert.equal(waitingPc9.responsible, 'Desarrollo');
  for (const change of [{ author: requestAuthorId }, { site: 3 }, { station: 6 }, { company: 2 },
    { jarSha256: '0'.repeat(64) }, { backendSha: plan.backendSha }, { saved: true }]) {
    job.card.desktopQaEvents = [request, { ...pc9Reply, ...change }];
    assert.equal((await step()).phase, 'waiting');
  }
  job.card.desktopQaEvents = [request, pc9Reply];
  const verifiedPc9 = await step();
  assert.equal(verifiedPc9.phase, 'delivery-blocked');
  assert.match(verifiedPc9.reason, /concilió .*PC9/);
  assert.equal(verifiedPc9.responsible, 'Desarrollo');
  job.card.desktopQaEvents = [request, { ...pc9Reply, result: 'REPRODUCIDO', internalTaxes: 0 }];
  assert.match((await step()).reason, /reprodujo .*PC9/);
  current = false;
  assert.match((await step()).reason, /Trello/);
  current = true;
  await writeFile(contextPath, JSON.stringify({ ...context, companyId: 2 }));
  assert.match((await step()).reason, /contexto/);
  await writeFile(plan.pdfPath, '%PDF-1.7\ncorrupt!');
  assert.match((await step()).reason, /sello/);
});

test('Backend release reconciles a lost push response and verifies the hosted commit before sending QA', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-backend-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const checkout = join(stateDir, 'checkout');
  const tools = { git: join(stateDir, 'git'), github: join(stateDir, 'gh') };
  const evidence = 'El receptor vuelve para la misma cuenta.';
  const scope = { cardId: id('a'), entryActionId: id('b'), qaReturnId: id('c'), branch: 'release/189' };
  const plan = { ...scope, checkout, evidenceSha256: hash(evidence), workerPin: 'f'.repeat(64),
    parent: '0'.repeat(40), commit: '1'.repeat(40), files: ['src/qr.ts'], noveltyTitle: 'Estado QR',
    qa: scope, allowedEffects: ['push', 'qa-comment', 'qa-move'] };
  plan.deliveryKey = `backend:${plan.commit}:qa-${plan.qaReturnId}`;
  const job = { phase: 'blocked', resource: null, inLane: true,
    prepared: { pin: plan.workerPin, pendingQaCommentId: scope.qaReturnId },
    receipt: { pin: plan.workerPin, files: [], sessionId: 'existing-session' },
    card: { ...scope, kind: 'qa-correction', pendingQaCommentId: scope.qaReturnId, qaEvidence: evidence } };
  let remote = plan.parent;
  let active = plan.parent;
  let comment = false;
  let moved = false;
  let queueAvailable = false;
  let matchesCurrent = false;
  const writes = [];
  const observed = () => ({ state: 'applied', receipt: { commit: plan.commit } });
  const none = () => ({ state: 'absent' });
  const options = { stateDir, plan, tools, verifyAuthority: async () => true, isCurrent: async () => matchesCurrent,
    qa: () => ({ observeQaComment: async () => comment ? observed() : none(),
      applyQaComment: async () => { writes.push('comment'); comment = true; return observed(); },
      observeQaMove: async () => moved ? observed() : none(),
      applyQaMove: async () => {
        if (!queueAvailable) return { state: 'unknown' };
        writes.push('move'); moved = true; return observed();
      } }),
    fetchImpl: async url => {
      assert.equal(url, 'https://backend.xsoft-sistemas.com/api/utils/ping');
      return new Response('true', { headers: { 'x-xsoft-release-sha': active } });
    },
    async run(executable, args) {
      if (executable === tools.github) {
        if (args[1].includes('/workflows/')) return JSON.stringify({ workflow_runs: [{ id: 1, head_sha: plan.commit,
          head_branch: 'master', event: 'push', status: 'completed', conclusion: 'success' }] });
        return JSON.stringify({ jobs: [{ conclusion: 'success', steps: [{ name: 'Deploy to current VPS via SSH', conclusion: 'success' }] }] });
      }
      const command = args[2];
      switch (command) {
      case 'rev-parse': return args[3] === '--show-toplevel' ? checkout : join(checkout, '.git');
      case 'symbolic-ref': return 'master';
      case 'remote': return 'https://github.com/darioravello89/xgestionbackend.git';
      case 'show': return args[4] === '--format=%P' ? plan.parent : plan.noveltyTitle;
      case 'diff-tree': return plan.files[0];
      case 'merge-base': return '';
      case 'ls-remote': return `${remote}\trefs/heads/master`;
      case 'push':
        assert.deepEqual(args.slice(3), ['--porcelain', '--no-follow-tags', 'origin', `${plan.commit}:refs/heads/master`]);
        writes.push('push'); remote = plan.commit; throw new Error('reply lost');
      default: assert.fail(command);
      }
    },
  };
  const first = createLiveBackend(options);
  assert.equal(first.matches(job), true);
  assert.equal(first.matches({ ...job, receipt: { ...job.receipt, files: ['other'] } }), false);
  assert.equal(first.matches({ ...job, card: { ...job.card, qaEvidence: 'another return' } }), false);
  assert.equal((await first.step(job, () => {})).phase, 'delivery-blocked');
  assert.deepEqual(writes, []);
  matchesCurrent = true;
  assert.equal((await first.step(job, () => {})).phase, 'delivery-publishing');
  assert.deepEqual(writes, ['push']);
  active = plan.commit;
  const restarted = createLiveBackend(options);
  assert.equal((await restarted.step(job, () => {})).phase, 'delivery-blocked');
  assert.deepEqual(writes, ['push', 'comment']);
  queueAvailable = true;
  // Once its own guide is present, the lane scan no longer exposes a pending report.
  const published = { ...job, card: { ...job.card, pendingQaCommentId: null, qaEvidence: null } };
  assert.equal(restarted.matches(published), true);
  assert.equal((await restarted.step(published, () => {})).phase, 'delivered');
  assert.deepEqual(writes, ['push', 'comment', 'move']);
  await restarted.step(job, () => {});
  assert.deepEqual(writes, ['push', 'comment', 'move']);
  const receipt = JSON.parse(await readFile(join(stateDir, 'backend-deliveries', `${plan.entryActionId}-${plan.commit}.json`), 'utf8'));
  assert.equal(receipt.deploy.sha, plan.commit);
});
