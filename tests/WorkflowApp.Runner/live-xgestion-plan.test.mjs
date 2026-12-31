import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createPlanFallback, effectivePreparation, matchesPlanEvidence } from '../../src/WorkflowApp.Runner/live-xgestion-plan.mjs';

const digest = s => createHash('sha256').update(s).digest('hex');
const cardId = 'a'.repeat(24), entryActionId = 'b'.repeat(24), branch = 'release/189-lts';
const title = 'Guardar los cambios desde el origen';
const novelty = 'src/META-INF/xsoft/novedades.json';
const approval = { id: 'eb99ce08-3514-47b3-b811-b03a4bbe8056', decision: 'approve', revision: 1, hash: digest('aprobado') };
const qa = { boardId: 'c'.repeat(24), sourceListId: 'd'.repeat(24), qaListId: 'e'.repeat(24), qaListName: 'QA' };
const delivery = { qaManual: 'Novedades para verificar\n' + title + '\n1. Abrir y guardar. Debe conservar los cambios.',
  qaBaseline: { points: 2, preparationHours: 0.05, estimatedHours: 0.15, scenarios: [
    { id: 'E1.1', group: { id: 'E1', title: 'Guardar' }, title: 'Editar', requirement: 'Guardar',
      preconditions: 'Dos PCs', data: 'Un presupuesto', actions: 'Guardar', expected: 'Sin diferencias', hours: 0.1 }] } };

async function fixture(t) {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-plan-'));
  t.after(() => rm(stateDir, { force: true, recursive: true }));
  const checkout = join(stateDir, 'dev');
  await mkdir(join(checkout, 'src/META-INF/xsoft'), { recursive: true });
  const record = { referencia: '901', titulo: title, detalle: 'Recuperar los renglones al editar el presupuesto.', tipo: 'Fix' };
  const text = JSON.stringify([record]);
  await writeFile(join(checkout, novelty), text);
  const card = { cardId, entryActionId, branch, ticket: 901, labels: [{ name: 'BUG' }, { name: '189-LTS' }],
    source: 'xgestion', kind: 'first-iteration', pendingQaCommentId: null, requirement: 'Corregir el presupuesto' };
  const prepared = { cardId, entryActionId, branch, head: 'a'.repeat(40), pin: digest('pin'), checkout, readOnly: false,
    approvedDefinition: { approval }, repository: 'darioravello89/xgestion2', pendingQaCommentId: null };
  prepared.evidenceSha256 = digest(JSON.stringify(card.requirement));
  const files = [{ path: novelty, change: ' M', sha256: digest(text) }, { path: 'src/A.java', change: ' M', sha256: digest('x') }];
  const job = { id: cardId + ':' + entryActionId, card, phase: 'prepared', resource: checkout, inLane: true,
    prepared, receipt: { pin: prepared.pin, files, tests: ['focal OK'], approval, xgestion: delivery } };
  const profile = { branch, qa, release: { scope: { targets: {} }, build: {}, drive: {}, ftps: {}, installer: {}, allowedEffects: ['jar-seal'] } };
  await mkdir(join(stateDir, 'xgestion-profiles'));
  await writeFile(join(stateDir, 'xgestion-profiles', '189-lts.json'), JSON.stringify(profile));
  const provider = { inspectQa: async () => ({ cardId, qa: null, comments: [], candidates: [{ ID_Ticket: 901 }] }),
    inspectCard: async () => ({ id: cardId, entryActionId, boardId: qa.boardId, listId: qa.sourceListId,
      closed: false, qaReturnId: null, comments: [] }) };
  const plans = [];
  const make = () => createPlanFallback({ stateDir, provider, prepare(plan) {
    plans.push(plan);
    return { release: { step: async effective => ({ phase: 'building', base: effective.prepared.head }) } };
  } });
  return { job, stateDir, plans, make, provider, text, record };
}

test('preparación aprobada sin plan genera uno solo, conservado tras reiniciar y liberar el checkout', async t => {
  const { job, stateDir, plans, make } = await fixture(t);
  job.receipt.xgestion = { ...delivery, qaManual: 'QA Manual — Ticket 901 — Primera iteración\n\n' + delivery.qaManual };
  const first = make();
  assert.equal((await first.step(job)).phase, 'building');
  assert.equal((await first.step(job)).phase, 'building');
  assert.equal(plans.length, 1);
  assert.equal(plans[0].baseCommit, job.prepared.head);
  assert.equal(plans[0].noveltyTitle, title);
  assert.equal(plans[0].qa.baseline.estimatedHours, '0.15');
  assert.equal(plans[0].qa.guide, delivery.qaManual);
  assert.deepEqual(plans[0].release.allowedEffects, ['jar-seal']);
  const path = join(stateDir, 'xgestion-operations', digest(job.id), 'delivery-plan.json');
  const saved = await readFile(path, 'utf8');
  job.resource = null;
  await writeFile(join(job.prepared.checkout, novelty), '[]');
  assert.equal((await make().step(job)).phase, 'building');
  assert.deepEqual(plans[0], plans[1]);
  assert.equal(await readFile(path, 'utf8'), saved);
  job.prepared.pin = job.receipt.pin = digest('otra');
  assert.equal((await make().step(job)).phase, 'delivery-blocked');
});

test('el plan automático de v189 usa su propio perfil y programa FTPS después de QA', async t => {
  const { job, stateDir, plans, make } = await fixture(t);
  const branch = 'release/189';
  job.card.branch = job.prepared.branch = branch;
  job.card.labels[1].name = 'v189';
  const profiles = join(stateDir, 'xgestion-profiles');
  const config = JSON.parse(await readFile(join(profiles, '189-lts.json'), 'utf8'));
  config.branch = branch;
  delete config.release.installer;
  await writeFile(join(profiles, '189.json'), JSON.stringify(config));
  const outcome = await make().step(job);
  assert.equal(outcome.phase, 'building', outcome.reason);
  assert.equal(plans[0].branch, branch);
  assert.equal(plans[0].release.scope.qaFirst, true);
});

test('el recibo restituido conserva el pin y usa la nueva base y la huella del catálogo recompuesto', async t => {
  const { job } = await fixture(t);
  const original = structuredClone(job);
  const base = 'b'.repeat(40), noveltySha256 = digest('restaurado');
  job.receipt.parkedPreparation = { originalCommit: job.prepared.head, archive: 'guardado' };
  job.receipt.restoredPreparation = { copiedFrom: job.prepared.head, base, branch, archive: 'guardado',
    files: job.receipt.files.map(f => f.path), noveltySha256 };
  const effective = effectivePreparation(job);
  assert.equal(effective.prepared.head, base);
  assert.equal(effective.prepared.pin, original.prepared.pin);
  assert.equal(effective.receipt.files[0].sha256, noveltySha256);
  assert.deepEqual(job.receipt.files, original.receipt.files);
  assert.deepEqual(job.prepared, original.prepared);
  job.receipt.restoredPreparation.files.pop();
  assert.throws(() => effectivePreparation(job));
});

test('no inicia efectos sin aprobación, con datos de QA incompatibles o con Sync sin revisión independiente', async t => {
  const { job, plans, make, provider } = await fixture(t);
  for (const change of [j => j.receipt.approval.decision = 'reject', j => j.receipt.files[1].path = 'DATABASE_SCHEMA.sql',
      j => j.receipt.xgestion.qaBaseline.estimatedHours = 7, j => j.receipt.pin = digest('cambio'),
      j => j.receipt.files[0].sha256 = digest('otro'), j => j.receipt.xgestion.qaManual = 'incompleta',
      j => j.card.requirement = 'Alcance distinto', j => j.card.labels.pop(), j => j.receipt.tests = []]) {
    const copy = structuredClone(job);
    change(copy);
    assert.equal((await make().step(copy)).phase, 'delivery-blocked');
  }
  provider.inspectQa = async () => ({ cardId, qa: { id: 3 }, comments: [] });
  assert.equal((await make().step(job)).phase, 'delivery-blocked');
  assert.equal(plans.length, 0);
});

test('una devolución usa el comentario y la revisión vigentes sin recalcular la base', async t => {
  const { job, make, provider, plans } = await fixture(t);
  const qaReturnId = 'f'.repeat(24), prior = '1'.repeat(24);
  Object.assign(job.card, { kind: 'qa-correction', pendingQaCommentId: qaReturnId, qaEvidence: 'Revisar el renglón' });
  Object.assign(job.prepared, { pendingQaCommentId: qaReturnId, evidenceSha256: digest(JSON.stringify(job.card.qaEvidence)) });
  delete job.prepared.approvedDefinition;
  delete job.receipt.approval;
  const current = await provider.inspectCard();
  provider.inspectCard = async () => ({ ...current, qaReturnId, comments: [{ id: prior }, { id: qaReturnId }] });
  provider.inspectQa = async () => ({ complete: true, qa: { cardId, ticketId: 901, id: 22, revision: 3, baseline: {}, currentPlan: {} },
    comments: [{ iteration: 2, trelloStatus: 'SINCRONIZADO', trelloCommentId: prior }] });
  assert.equal((await make().step(job)).phase, 'building');
  assert.equal(plans[0].qa.priorIteration, 2);
  assert.equal(plans[0].qa.priorCommentId, prior);
  assert.equal(plans[0].qa.qaRevision, 3);
  assert.equal(plans[0].qa.baseline, undefined);
  // The board scan clears the pending feedback after publishing the managed guide.
  Object.assign(job.card, { pendingQaCommentId: null, qaEvidence: null });
  job.resource = null;
  assert.equal((await make().step(job)).phase, 'building');
  assert.deepEqual(plans[1], plans[0]);
  const matches = (stage, card = job.card) => matchesPlanEvidence(plans[0], job.prepared, card, stage);
  assert.equal(matches('qa-move'), true);
  assert.equal(matches('qa-comment'), false);
  assert.equal(matches('push'), false);
  assert.equal(matches('qa-move', { ...job.card, pendingQaCommentId: '2'.repeat(24) }), false);
  assert.equal(matches('qa-move', { ...job.card, pendingQaCommentId: qaReturnId, qaEvidence: 'editada' }), false);
  job.card.pendingQaCommentId = '2'.repeat(24);
  assert.equal((await make().step(job)).phase, 'delivery-blocked');
});
