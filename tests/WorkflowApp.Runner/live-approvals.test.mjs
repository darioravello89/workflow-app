import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createLiveApprovals } from '../../src/WorkflowApp.Runner/live-approvals.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sessionId = '01a266ae-a5d7-7fb1-9667-b996f50146f2';
const remoteId = '324c67e8-9c75-4cc3-acaa-f35389f876ec';
const source = 'https://backend.xsoft-sistemas.com/api/internal/workflow/questions';
const missing = () => Response.json({ success: false, error: { code: 'WORKFLOW_NOT_FOUND' } }, { status: 404 });

function definition() {
  const card = { cardId: '6b1c5209fa54b0cea00c06d1', entryActionId: '6b1c5209fa54b0cea00c072d',
    ticket: 25850, shortLink: 'r9Gub8VP', kind: 'first-iteration', name: '25850 - Aviso por saldo', branch: 'release/189-lts',
    requirement: { description: 'Aclarar el origen del pago.' } };
  const identity = { cardId: card.cardId, entryActionId: card.entryActionId,
    readOnly: true, evidenceSha256: digest(card.requirement), branch: card.branch };
  const pin = digest(identity);
  return { card, prepared: { ...identity, pin }, reason: ' Revisar el texto del aviso. ',
    receipt: { pin, sessionId, files: [], proposal: { flow: ' Mostrar el aviso. ',
      dataChanges: ' Se reutilizan las tablas vigentes. ', requiresVisualApproval: false } } };
}

function decision(kind = 'first-iteration') {
  const job = definition();
  job.phase = 'blocked';
  delete job.receipt.proposal;
  if (kind === 'qa-correction') {
    const { pin, ...prior } = job.prepared;
    job.card.kind = kind;
    job.card.pendingQaCommentId = '6b1c56f180dc952187904801';
    job.card.qaEvidence = { comment: 'Corregir la advertencia del informe.' };
    const identity = { ...prior, readOnly: false, pendingQaCommentId: job.card.pendingQaCommentId,
      evidenceSha256: digest(job.card.qaEvidence) };
    job.prepared = { ...identity, pin: digest(identity) };
    job.receipt.pin = job.prepared.pin;
  }
  const { cardId, entryActionId, pin: workerPin } = job.prepared;
  return { job, plan: { cardId, entryActionId, workerPin, title: ' 25850 · Alcance de la decisión ',
    summary: ' Mantener los valores explícitos. ', flow: ' Usar el nuevo valor si está ausente. ',
    dataChanges: ' Conservar las preferencias guardadas. ', images: [] } };
}

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'workflow-live-approval-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const envPath = join(directory, 'qa.env');
  await writeFile(envPath, options.env ?? 'XSOFT_QA_API_BASE_URL=https://backend.xsoft-sistemas.com/api\nTICKETS_QA_MCP_SERVICE_TOKEN=test-secret\n');
  const calls = [];
  const remote = new Map();
  const adapter = createLiveApprovals({ envPath, verifyAuthority: options.verifyAuthority ?? (async () => true),
    decisionPlans: options.decisionPlans, loadDecisionPlans: options.loadDecisionPlans,
    async fetchImpl(input, request) {
      const url = new URL(input);
      assert.equal(url.origin, 'https://backend.xsoft-sistemas.com');
      assert.equal(request.redirect, 'error');
      assert.equal(new Headers(request.headers).get('authorization'), 'Bearer test-secret');
      const key = url.searchParams.get('key');
      calls.push({ method: request.method, key });
      if (options.fetchImpl) return options.fetchImpl({ url, request, key, remote });
      if (request.method === 'GET') return remote.has(key) ? Response.json({ success: true, data: remote.get(key) }) : missing();
      assert.equal(url.href, source);
      const q = JSON.parse(request.body);
      const row = { ...q, hash: digest(q), id: remoteId, currentRevision: q.revision, state: 'pending',
        answer: null, answeredAt: null };
      remote.set(q.key, row);
      // The backend committed, but the first POST reply was lost.
      throw new Error('simulated timeout');
    } });
  return { adapter, calls, remote };
}

test('publishes a QA business decision as a pending approval without a prototype', async t => {
  const { adapter, calls, remote } = await fixture(t);
  const { job } = decision('qa-correction');
  job.phase = 'approval_wait';
  job.receipt.proposal = { qaDecision: true, flow: 'Descontar lo ya ajustado por venta.',
    dataChanges: 'Reutilizar los movimientos registrados.', requiresVisualApproval: false };
  const response = await adapter.check(job);
  assert.equal(response.phase, 'approval_pending');
  const key = `workflow-app:decision:${job.card.cardId}:${job.card.entryActionId}`;
  assert.equal(response.approval.key, key);
  assert.equal(remote.get(key).flow, job.receipt.proposal.flow);
  assert.deepEqual(remote.get(key).images, []);
  assert.deepEqual(calls.map(call => call.method), ['GET', 'POST', 'GET']);
});

test('checks both keys, sends one proposal and reconciles a lost reply', async t => {
  const { adapter, calls, remote } = await fixture(t);
  const job = definition();
  const first = await adapter.check(job);
  assert.equal(first.phase, 'approval_pending');
  assert.equal(first.approval.id, remoteId);
  const key = first.approval.key;
  assert.deepEqual(calls, [{ method: 'GET', key }, { method: 'GET', key: 'trello:25850:initial-definition' },
    { method: 'POST', key: null }, { method: 'GET', key }]);
  const row = remote.get(key);
  assert.equal(row.threadId, sessionId);
  assert.equal(row.summary, 'Revisar el texto del aviso.');
  assert.equal(row.cardUrl, 'https://trello.com/c/r9Gub8VP');
  assert.deepEqual(row.images, []);

  job.receipt.approval = first.approval;
  job.receipt.approvalSummary = job.reason;
  job.reason = 'Estado de la bandeja.';
  row.state = 'answered';
  row.answer = { decision: 'request_changes', comment: 'Aclarar el texto.' };
  row.answeredAt = '2026-12-11T19:07:00.000Z';
  const changes = await adapter.check(job);
  assert.equal(changes.phase, 'approval_changes');
  assert.equal(changes.approval.decision, 'request_changes');
  assert.equal(changes.approvedDefinition, undefined);
  row.answer = { decision: 'approve', comment: '' };
  const approved = await adapter.check(job);
  assert.equal(approved.phase, 'approval_approved');
  assert.equal(approved.approval.decision, 'approve');
  assert.equal(approved.approvedDefinition.evidenceSha256, job.prepared.evidenceSha256);
  assert.equal(approved.approvedDefinition.branch, job.card.branch);
  assert.equal(digest(approved.approvedDefinition.question), approved.approval.hash);
  assert.deepEqual(approved.approvedDefinition.approval, approved.approval);
  job.receipt.approval = approved.approval;
  remote.clear();
  const absent = await adapter.check(job);
  assert.equal(absent.phase, 'approval_blocked');
  assert.equal(absent.approvedDefinition, undefined);
  assert.equal(calls.filter(x => x.method === 'POST').length, 1);
});

test('publishes and rechecks a pinned decision for a blocked first iteration', async t => {
  const { job, plan } = decision();
  const { adapter, calls, remote } = await fixture(t, { decisionPlans: [plan] });
  assert.equal(adapter.hasDecision(job), true);
  assert.equal(adapter.hasDecision({ ...job, prepared: { ...job.prepared, pin: '0'.repeat(64) } }), false);
  const created = await adapter.check(job);
  assert.equal(created.phase, 'approval_pending');
  const key = 'workflow-app:decision:' + job.card.cardId + ':' + job.card.entryActionId;
  assert.equal(created.approval.key, key);
  assert.deepEqual(calls, [{ method: 'GET', key }, { method: 'POST', key: null }, { method: 'GET', key }]);
  assert.equal(remote.get(key).title, '25850 · Alcance de la decisión');
  assert.equal(remote.get(key).kind, 'decision');

  job.receipt.approval = created.approval;
  job.phase = 'approval_pending';
  const row = remote.get(key);
  row.state = 'answered';
  row.answer = { decision: 'approve', comment: '' };
  row.answeredAt = '2026-12-11T20:07:00.000Z';
  const approved = await adapter.check(job);
  assert.equal(approved.phase, 'approval_approved');
  assert.equal(approved.approvedDefinition.question.kind, 'decision');
  assert.equal(approved.approvedDefinition.approval.decision, 'approve');
  assert.equal(approved.approvedDefinition.evidenceSha256, job.prepared.evidenceSha256);
  assert.equal(calls.filter(x => x.method === 'POST').length, 1);
});

test('picks up a visual approval plan added while the runner is active', async t => {
  const { job, plan } = decision();
  job.receipt.proposal = { requiresVisualApproval: true };
  let configured = [];
  const { adapter, calls, remote } = await fixture(t, { loadDecisionPlans: async () => configured });
  assert.equal((await adapter.check(job)).phase, 'approval_blocked');
  assert.equal(calls.length, 0);

  configured = [plan];
  await adapter.refreshDecisionPlans();
  assert.equal(adapter.hasDecision(job), true);
  const pending = await adapter.check(job);
  assert.equal(pending.phase, 'approval_pending');
  assert.equal(calls.filter(call => call.method === 'POST').length, 1);

  const row = remote.get(pending.approval.key);
  row.state = 'answered';
  row.answeredAt = '2026-12-18T21:00:00.000Z';
  row.answer = { decision: 'approve', comment: '' };
  job.receipt.approval = pending.approval;
  await adapter.refreshDecisionPlans();
  assert.equal((await adapter.check(job)).phase, 'approval_approved');
  assert.equal(calls.filter(call => call.method === 'POST').length, 1);
});

test('holds prepared reviews while updated visual approval plans cannot be verified', async t => {
  const { job, plan } = decision('qa-correction');
  const { adapter, calls } = await fixture(t, { decisionPlans: [plan],
    loadDecisionPlans: async () => { throw new Error('partial config write'); } });
  await adapter.refreshDecisionPlans();
  assert.equal(adapter.hasPreparedDecision(job), true);
  assert.equal(adapter.hasVerifiedPreparedApproval(job), false);
  assert.equal((await adapter.check(job)).phase, 'approval_blocked');
  assert.equal(calls.length, 0);
});

test('uses the latest QA receipt and normalized images for a decision', async t => {
  const { job, plan } = decision('qa-correction');
  const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/jtsAAAAASUVORK5CYII=';
  const sha256 = createHash('sha256').update(Buffer.from(base64, 'base64')).digest('hex');
  plan.images = [{ sha256, base64, mimeType: 'image/png', name: 'prototipo.png' }];
  const { adapter, remote, calls } = await fixture(t, { decisionPlans: [plan] });
  assert.equal(adapter.hasDecision(job), true);
  const invalid = { ...job, card: { ...job.card, pendingQaCommentId: '0'.repeat(24) } };
  assert.equal((await adapter.check(invalid)).phase, 'approval_blocked');
  assert.equal(calls.length, 0);
  const valid = await adapter.check(job);
  assert.equal(valid.phase, 'approval_pending');
  const { kind, images } = remote.get(valid.approval.key);
  assert.equal(kind, 'decision');
  assert.deepEqual(Object.keys(images[0]), ['name', 'mimeType', 'sha256', 'base64']);
  assert.deepEqual(images[0], { name: 'prototipo.png', mimeType: 'image/png', sha256, base64 });
});

test('binds a prepared QA decision to the exact files, pin and mobile answer', async t => {
  const { job, plan } = decision('qa-correction');
  const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/jtsAAAAASUVORK5CYII=';
  const sha256 = createHash('sha256').update(Buffer.from(base64, 'base64')).digest('hex');
  job.phase = 'prepared';
  job.receipt.files = [{ path: 'Informe.jrxml', sha256 }];
  plan.preparedFilesSha256 = digest(job.receipt.files);
  plan.images = [{ name: 'prototipo.png', mimeType: 'image/png', sha256, base64 }];
  const { adapter, remote, calls } = await fixture(t, { decisionPlans: [plan] });

  const stalePin = { ...job, prepared: { ...job.prepared, pin: '0'.repeat(64) } };
  const staleFiles = { ...job, receipt: { ...job.receipt, files: [{ path: 'otro.jrxml', sha256 }] } };
  const emptyFiles = { ...job, receipt: { ...job.receipt, files: [] } };
  assert.equal(adapter.hasDecision(job), false);
  assert.equal(adapter.hasPreparedDecision(job), true);
  assert.equal(adapter.hasPreparedDecision(stalePin), true);
  assert.equal(adapter.hasPreparedDecision({ ...job, card: { ...job.card, entryActionId: '0'.repeat(24) } }), false);
  assert.equal(adapter.hasVerifiedPreparedApproval(job), false);
  for (const stale of [stalePin, staleFiles, emptyFiles]) assert.equal((await adapter.check(stale)).phase, 'approval_blocked');
  assert.deepEqual(calls, []);

  const pending = await adapter.check(job);
  assert.equal(pending.phase, 'approval_pending');
  job.receipt.approval = pending.approval;
  assert.equal(adapter.hasVerifiedPreparedApproval(job), false);
  const row = remote.get(pending.approval.key);
  assert.match(row.dataChanges, new RegExp(plan.preparedFilesSha256));
  row.state = 'answered';
  row.answer = { decision: 'request_changes', comment: 'Revisar alineación.' };
  row.answeredAt = '2026-12-11T20:07:00.000Z';
  const changes = await adapter.check(job);
  assert.equal(changes.phase, 'approval_changes');
  job.receipt.approval = changes.approval;
  assert.equal(adapter.hasVerifiedPreparedApproval(job), false);
  row.answer = { decision: 'approve', comment: '' };
  const approved = await adapter.check(job);
  assert.equal(approved.phase, 'approval_approved');
  job.receipt.approval = approved.approval;
  assert.equal(adapter.hasVerifiedPreparedApproval(job), true);
  assert.equal(adapter.hasVerifiedPreparedApproval(stalePin), false);
  assert.equal(adapter.hasVerifiedPreparedApproval({ ...staleFiles, receipt: { ...staleFiles.receipt, approval: approved.approval } }), false);
  assert.equal(adapter.hasVerifiedPreparedApproval({ ...job, receipt: { ...job.receipt,
    approval: { ...approved.approval, hash: '0'.repeat(64) } } }), false);
  assert.equal(calls.filter(call => call.method === 'POST').length, 1);
});

test('keeps a recorded definition conflict and uses a separate decision key', async t => {
  const initial = definition();
  const { job, plan } = decision();
  // A separate intake can already have a definition key in the backend.
  const { adapter, calls, remote } = await fixture(t, { decisionPlans: [plan] });
  const earlier = await fixture(t);
  const definitionReceipt = (await earlier.adapter.check(initial)).approval;
  remote.set(definitionReceipt.key, earlier.remote.get(definitionReceipt.key));

  job.receipt.approval = definitionReceipt;
  const blocked = await adapter.check(job);
  assert.equal(blocked.phase, 'approval_blocked');
  assert.match(blocked.reason, /consulta registrada/i);
  assert.deepEqual(calls, []);
  delete job.receipt.approval;
  const created = await adapter.check(job);
  assert.equal(created.phase, 'approval_pending');
  assert.notEqual(created.approval.key, definitionReceipt.key);
  assert.ok(remote.has(definitionReceipt.key));
});

test('publica la revisión siguiente sólo si la anterior tiene un pedido de cambios verificado', async t => {
  const { job, plan } = decision('qa-correction');
  job.phase = 'approval_changes';
  const key = `workflow-app:decision:${job.card.cardId}:${job.card.entryActionId}`;
  const previous = { key, revision: 1, currentRevision: 1, threadId: sessionId, hash: 'a'.repeat(64),
    id: remoteId, kind: 'decision', cardUrl: `https://trello.com/c/${job.card.shortLink}`,
    state: 'answered', answeredAt: '2026-12-30T16:00:00Z', answer: { decision: 'approve', comment: '' } };
  job.receipt.approval = { id: previous.id, key, revision: 1, hash: previous.hash, threadId: sessionId, state: 'answered' };
  const { adapter, calls } = await fixture(t, {
    decisionPlans: [{ ...plan, revision: 2, summary: 'Observaciones en todo el ancho.' }],
    fetchImpl({ url, request, remote }) {
      if (request.method === 'GET') {
        return url.searchParams.get('revision') === '1'
          ? Response.json({ success: true, data: previous })
          : remote.has(key) ? Response.json({ success: true, data: remote.get(key) }) : missing();
      }
      const q = JSON.parse(request.body);
      assert.equal(q.revision, 2);
      assert.equal(q.summary, 'Observaciones en todo el ancho.');
      previous.currentRevision = 2;
      remote.set(key, { ...q, id: '997a45f2-6cc8-43ba-95b6-e9f02fa26ad5', currentRevision: 2, hash: digest(q),
        state: 'pending', answeredAt: null, answer: null });
      throw new Error('Se perdió sólo la respuesta al alta');
    },
  });
  assert.equal((await adapter.check(job)).phase, 'approval_blocked');
  assert.equal(calls.filter(c => c.method === 'POST').length, 0);
  previous.answer = { decision: 'request_changes', comment: 'Usar el ancho completo.' };
  const updated = await adapter.check(job);
  assert.equal(updated.phase, 'approval_pending');
  assert.equal(updated.approval.revision, 2);
  assert.equal((await adapter.check(job)).approval.id, updated.approval.id);
  assert.equal(calls.filter(c => c.method === 'POST').length, 1);
  job.receipt.approval = updated.approval;
  assert.equal((await adapter.check(job)).phase, 'approval_pending');
});

test('blocks a changed proposal or missing prototype before network access', async t => {
  const { adapter, calls } = await fixture(t);
  const visual = definition();
  visual.receipt.proposal.requiresVisualApproval = true;
  assert.match((await adapter.check(visual)).reason, /prototipo/i);
  const stale = definition();
  stale.card.requirement.description = 'Nuevo requisito de Trello.';
  assert.equal((await adapter.check(stale)).phase, 'approval_blocked');
  const rerouted = definition();
  rerouted.card.branch = 'release/189';
  assert.equal((await adapter.check(rerouted)).phase, 'approval_blocked');
  const long = definition();
  long.receipt.proposal.flow = 'x'.repeat(2001);
  assert.match((await adapter.check(long)).reason, /límite/i);
  const dirty = definition();
  dirty.receipt.files.push({ path: 'unexpected.java' });
  assert.equal((await adapter.check(dirty)).phase, 'approval_blocked');
  assert.deepEqual(calls, []);
});

test('refuses uncertain 404s, another origin, lost authority and historical conflicts', async t => {
  const wrongOrigin = await fixture(t, { env: 'XSOFT_QA_API_BASE_URL=https://malicious.example/api\nTICKETS_QA_MCP_SERVICE_TOKEN=test-secret\n' });
  assert.equal((await wrongOrigin.adapter.check(definition())).phase, 'approval_blocked');
  assert.deepEqual(wrongOrigin.calls, []);
  const wrong404 = await fixture(t, { fetchImpl: () => Response.json({ success: false }, { status: 404 }) });
  assert.equal((await wrong404.adapter.check(definition())).phase, 'approval_blocked');
  assert.deepEqual(wrong404.calls.map(c => c.method), ['GET']);
  const denied = await fixture(t, { verifyAuthority: async () => false });
  assert.equal((await denied.adapter.check(definition())).phase, 'approval_blocked');
  assert.ok(denied.calls.every(c => c.method === 'GET'));
  const historic = await fixture(t, { fetchImpl: ({ key }) => key.startsWith('trello:')
    ? Response.json({ success: true, data: { key, hash: 'a'.repeat(64), id: remoteId, revision: 1 } }) : missing() });
  assert.equal((await historic.adapter.check(definition())).phase, 'approval_blocked');
  assert.deepEqual(historic.calls.map(c => c.method), ['GET', 'GET']);
});
