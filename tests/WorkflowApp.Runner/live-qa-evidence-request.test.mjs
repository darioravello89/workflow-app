import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createQaEvidenceRequest, qaPlanFingerprint } from '../../src/WorkflowApp.Runner/live-qa.mjs';

const id = digit => digit.repeat(24);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function fixture(t) {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-qa-evidence-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const qa = { id: 106, cardId: id('a'), revision: 2, baseline: {}, currentPlan: {} };
  const report = 'QA9. E3.2 no pudo continuar.';
  const plan = { cardId: qa.cardId, ticket: 25636, entryActionId: id('b'), qaReturnId: id('c'),
    boardId: id('d'), sourceListId: id('e'), qaListId: id('f'), qaListName: 'LISTO PARA QA (TANO/ALEJO)',
    branch: 'release/189', priorityKind: 'internal', workerPin: 'a'.repeat(64), evidenceSha256: digest(report),
    qaId: qa.id, qaRevision: qa.revision, qaPlanHash: qaPlanFingerprint(qa),
    topic: 'receptor-qr', request: 'Por favor adjuntar el archivo saneado o pegar la evidencia técnica.' };
  const job = { phase: 'blocked', resource: null, inLane: true, prepared: { pin: plan.workerPin },
    receipt: { pin: plan.workerPin, files: [], sessionId: 'diagnosis' },
    card: { ...plan, kind: 'qa-correction', pendingQaCommentId: plan.qaReturnId, qaEvidence: report } };
  const comments = [];
  const writes = [];
  const remote = { listId: plan.sourceListId, scopeOk: true, moveOk: true, commentOk: true, authority: true,
    rankRecheck: false, position: 65536 };
  const provider = {
    async inspectCard() {
      return { id: plan.cardId, boardId: plan.boardId, listId: remote.listId, closed: false,
        entryActionId: remote.scopeOk ? plan.entryActionId : id('1'), qaReturnId: plan.qaReturnId,
        comments: [...comments], ...(remote.listId === plan.qaListId && { qaMove: { id: id('8'), date: '2026-12-14T20:00:01Z' } }) };
    },
    async inspectQa() { return { complete: true, qa }; },
    async inspectLane() {
      const cards = remote.rankRecheck ? [{ id: id('7'), pos: 65536, branch: plan.branch, priorityKind: 'bugfix' }] : [];
      if (remote.listId === plan.qaListId) cards.push({ id: plan.cardId, pos: remote.position, branch: plan.branch, priorityKind: plan.priorityKind });
      return { id: plan.qaListId, boardId: plan.boardId, name: plan.qaListName, closed: false, cards };
    },
    async requestEvidence({ cardId, text }) {
      assert.equal(cardId, plan.cardId);
      writes.push('comment');
      if (remote.commentOk) comments.push({ id: id('9'), text, date: '2026-12-14T20:00:00Z' });
      throw new Error('Respuesta de comentario perdida');
    },
    async move({ cardId, listId, moved, position }) {
      assert.equal(cardId, plan.cardId);
      writes.push(moved ? 'position' : 'move');
      if (remote.moveOk) {
        remote.listId = listId;
        remote.position = remote.rankRecheck && !moved ? 32768 : position;
      }
      throw new Error('Respuesta de movimiento perdida');
    },
  };
  return { job, plan, comments, writes, remote,
    create: () => createQaEvidenceRequest({ stateDir, plan, provider, verifyAuthority: async () => remote.authority }) };
}

test('reconcilia la solicitud y el pase a QA con respuestas perdidas sin publicar una entrega', async t => {
  const { job, plan, comments, writes, create } = await fixture(t);
  const request = create();
  assert.equal(request.matches(job), true);
  assert.equal(request.matches({ ...job, card: { ...job.card, qaEvidence: 'otra devolución' } }), false);
  assert.equal((await request.step(job)).phase, 'qa-evidence-requested');
  assert.equal((await create().step({ ...job, inLane: false })).phase, 'qa-evidence-requested');
  assert.deepEqual(writes, ['comment', 'move']);
  assert.match(comments[0].text, /^```text\nSolicitud de evidencia para QA\n/);
  assert.ok(comments[0].text.endsWith(`Referencia WORKFLOW QA-EVIDENCIA:${plan.ticket}:${plan.entryActionId}:${plan.topic}\n\`\`\``));
});

test('bloquea efectos sin la autoridad o el ingreso vigente y espera lectura de un comentario incierto', async t => {
  const { job, writes, remote, create } = await fixture(t);
  remote.authority = false;
  assert.equal((await create().step(job)).phase, 'delivery-blocked');
  remote.authority = true;
  remote.scopeOk = false;
  assert.equal((await create().step(job)).phase, 'delivery-blocked');
  assert.deepEqual(writes, []);

  remote.scopeOk = true;
  remote.commentOk = false;
  assert.equal((await create().step(job)).phase, 'delivery-blocked');
  remote.commentOk = true;
  assert.equal((await create().step(job)).phase, 'delivery-blocked');
  assert.deepEqual(writes, ['comment']);
});

test('reintenta únicamente el movimiento cuando la solicitud ya está verificada', async t => {
  const { job, writes, remote, create } = await fixture(t);
  remote.moveOk = false;
  assert.equal((await create().step(job)).phase, 'delivery-blocked');
  remote.moveOk = true;
  assert.equal((await create().step(job)).phase, 'qa-evidence-requested');
  assert.deepEqual(writes, ['comment', 'move', 'move']);
});

test('verifica la posición y la corrige sin repetir el cambio de lista', async t => {
  const { job, writes, remote, create } = await fixture(t);
  remote.rankRecheck = true;
  assert.equal((await create().step(job)).phase, 'delivery-blocked');
  assert.equal((await create().step({ ...job, inLane: false })).phase, 'qa-evidence-requested');
  assert.deepEqual(writes, ['comment', 'move', 'position']);
});
