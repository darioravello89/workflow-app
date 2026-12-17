import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBackendQaSteps } from '../../src/WorkflowApp.Runner/live-backend-qa.mjs';
import { qaPlanFingerprint } from '../../src/WorkflowApp.Runner/live-qa.mjs';

const id = char => char.repeat(24);
const commit = 'a'.repeat(40);
const branch = 'release/189';
const known = 'SINCRONIZADO';
const qaListName = 'LISTO PARA QA (TANO/ALEJO)';

function fixture() {
  const qa = { cardId: id('1'), entryActionId: id('2'), qaReturnId: id('3'), boardId: id('4'),
    sourceListId: id('5'), qaListId: id('6'), qaListName, qaId: 106, qaRevision: 4,
    priorIteration: 7, priorCommentId: id('7'), priorityKind: 'internal', branch,
    qaManual: 'QA Manual\n\nRetest del receptor con la misma cuenta.' };
  const plan = { commit, qa, deliveryKey: `xgestionbackend:${commit}:qa-${qa.qaReturnId}` };
  const context = { complete: true, qa: { id: qa.qaId, cardId: qa.cardId, revision: qa.qaRevision,
    linkStatus: 'VINCULADO', labelsStatus: known, baseline: { points: 4 }, currentPlan: { points: 4 } },
  comments: [{ iteration: 7, trelloCommentId: qa.priorCommentId, deliveryKey: 'previous', trelloStatus: known }] };
  qa.qaPlanHash = qaPlanFingerprint(context.qa);
  const card = { id: qa.cardId, boardId: qa.boardId, listId: qa.sourceListId, closed: false,
    entryActionId: qa.entryActionId, qaReturnId: qa.qaReturnId, comments: [{ id: qa.priorCommentId, text: 'Previous' }] };
  const lane = { id: qa.qaListId, name: qa.qaListName, boardId: qa.boardId, closed: false,
    cards: [{ id: id('8'), branch, priorityKind: 'internal', pos: 100 }] };
  const operations = [];
  function storedComment() {
    const hash = createHash('sha256').update(JSON.stringify(plan.deliveryKey)).digest('hex').slice(0, 32);
    const guide = qa.qaManual.replace('QA Manual\n', 'QA Manual — Iteración 8\n');
    const content = '\x60\x60\x60text\n' + guide + `\n\nReferencia: XSOFT-QA:${qa.cardId}:ENTREGA:${hash}\n\x60\x60\x60`;
    return { content, deliveryKey: plan.deliveryKey, iteration: 8, trelloStatus: 'PENDIENTE' };
  }
  function publish(row) {
    row.trelloStatus = known;
    row.trelloCommentId = id('a');
    card.comments.push({ id: row.trelloCommentId, text: row.content });
  }
  const provider = {
    async inspectCard(scope) { assert.equal(scope.product, 'backend'); return structuredClone(card); },
    async inspectQa() { return structuredClone(context); },
    async inspectLane() { return structuredClone(lane); },
    async publish(request) {
      assert.deepEqual(request, { deliveryKey: plan.deliveryKey, qaId: qa.qaId, qaManual: qa.qaManual });
      operations.push('publish');
      const row = storedComment();
      context.comments.push(row);
      publish(row);
      throw Error('lost response after publish');
    },
    async move(request) {
      assert.deepEqual(request, { cardId: qa.cardId, listId: qa.qaListId, position: 65_636, moved: false });
      operations.push('move');
      card.listId = qa.qaListId;
      lane.cards.push({ id: qa.cardId, branch, priorityKind: qa.priorityKind, pos: request.position });
      throw Error('lost response after move');
    },
    async sync(qaId) {
      assert.equal(qaId, qa.qaId);
      operations.push('sync');
      publish(context.comments.at(-1));
      context.complete = true;
    },
  };
  return { plan, provider, operations, card, context, lane, storedComment };
}

test('publishes one managed Backend guide and proves the prioritized move after lost responses', async () => {
  const f = fixture();
  const authorized = [];
  const steps = createBackendQaSteps({ ...f, authorize: async (effect, scope) => {
    authorized.push(effect);
    assert.deepEqual(scope, { cardId: f.plan.qa.cardId, entryActionId: f.plan.qa.entryActionId,
      commit, listId: f.plan.qa.sourceListId });
    return true;
  } });
  assert.equal((await steps.observeQaComment()).state, 'absent');
  assert.equal((await steps.applyQaMove()).state, 'unknown');
  const first = await steps.applyQaComment();
  assert.equal(first.state, 'applied');
  assert.equal(first.receipt.commit, commit);
  assert.equal(first.receipt.iteration, 8);
  const handoff = await steps.applyQaMove();
  assert.equal(handoff.state, 'applied');
  assert.equal(handoff.receipt.position, 1);
  assert.equal(handoff.receipt.commentId, first.receipt.commentId);
  assert.deepEqual(await steps.applyQaComment(), first);
  assert.deepEqual(await steps.applyQaMove(), handoff);
  assert.deepEqual(authorized, ['qa-comment', 'qa-move']);
  assert.deepEqual(f.operations, ['publish', 'move']);
});

test('resumes a known pending iteration without publishing a second guide', async () => {
  const f = fixture();
  f.context.complete = false;
  f.context.comments.push(f.storedComment());
  const steps = createBackendQaSteps({ ...f, authorize: async () => true });
  assert.equal((await steps.observeQaComment()).syncOnly, true);
  assert.equal((await steps.applyQaComment()).state, 'applied');
  assert.deepEqual(f.operations, ['sync']);
});

test('keeps an unclassified incumbent ahead and reconciles a verified movement after reordering', async () => {
  const f = fixture();
  const steps = createBackendQaSteps({ ...f, authorize: async () => true });
  await steps.applyQaComment();
  f.card.comments.at(-1).date = '2026-12-14T18:00:00.000Z';
  f.lane.cards[0].priorityKind = null;
  assert.equal((await steps.observeQaMove()).position, 65_636);
  await steps.applyQaMove();
  f.card.qaMove = { id: id('c'), date: '2026-12-14T18:01:00.000Z' };
  f.lane.cards[0].pos = 70_000;
  const verified = await steps.applyQaMove();
  assert.equal(verified.receipt.moveId, id('c'));
  assert.equal(verified.receipt.position, 0);
  assert.deepEqual(f.operations, ['publish', 'move']);
});

test('keeps the previous matrix, exact scope, and ambiguous QA writes protected', async () => {
  const f = fixture();
  const denied = createBackendQaSteps({ ...f, authorize: async () => false });
  assert.equal((await denied.applyQaComment()).state, 'unknown');
  const steps = createBackendQaSteps({ ...f, authorize: async () => true });
  f.context.qa.currentPlan = { points: 8 };
  assert.equal((await steps.applyQaComment()).state, 'unknown');
  f.context.qa.currentPlan = f.context.qa.baseline;
  f.card.qaReturnId = id('b');
  assert.equal((await steps.applyQaComment()).state, 'unknown');
  f.card.qaReturnId = f.plan.qa.qaReturnId;
  f.context.comments.push({ iteration: 8, deliveryKey: f.plan.deliveryKey, trelloStatus: 'INCIERTO' });
  assert.equal((await steps.applyQaComment()).state, 'unknown');
  assert.equal((await steps.applyQaMove()).state, 'unknown');
  assert.deepEqual(f.operations, []);
});

function legacyFixture() {
  const f = fixture();
  const { qa } = f.plan;
  delete qa.qaId;
  delete qa.qaRevision;
  delete qa.qaPlanHash;
  delete qa.priorCommentId;
  delete qa.priorIteration;
  qa.ticketId = 25849;
  qa.retestEffortMinutes = 300;
  qa.qaManual = [
    'QA Manual', '', `Devolución: ${qa.qaReturnId}`, '',
    'Preparación — 6 min', '1. Abrir XGestión en Empresa 1.', '',
    'E1 — PDF real, 9 min', '1. Cargar el PDF de QA.', '2. Esperado: el importe concilia.', '',
    'E2 — Captura, 9 min', '1. Cargar la captura de la factura.', '2. Esperado: el importe concilia.', '',
    'Novedades para verificar', 'Recuperar impuestos internos',
  ].join('\n');
  f.card.comments = [{ id: qa.qaReturnId, text: 'QA1 - Fallaron los casos E1 y E2.' }];
  Object.assign(f.context, { qa: null, complete: false, cardId: qa.cardId, comments: [],
    candidates: [{ ID_Ticket: qa.ticketId, ID_Trello: qa.cardId }] });
  f.provider.publishBaseline = async ({ cardId, baseline }) => {
    f.operations.push('baseline');
    assert.equal(cardId, qa.cardId);
    assert.deepEqual(baseline.scenarios.map(row => row.id), ['E1', 'E2']);
    assert.equal(baseline.preparationHours, '0.10');
    assert.equal(baseline.estimatedHours, '0.40');
    assert.equal(baseline.points, 2);
    f.context.qa = { id: 154, cardId, ticketId: qa.ticketId, revision: 0, linkStatus: 'VINCULADO',
      labelsStatus: known, baseline, currentPlan: baseline };
    const content = '\x60\x60\x60text\nMatriz\n\nReferencia: XSOFT-QA:' + cardId + ':BASE\n\x60\x60\x60';
    f.context.comments.push({ iteration: 0, deliveryKey: 'baseline', content, trelloStatus: known, trelloCommentId: id('d') });
    f.card.comments.push({ id: id('d'), text: content });
    f.context.complete = true;
    throw Error('lost response after baseline');
  };
  f.provider.publish = async request => {
    f.operations.push('publish');
    assert.equal(request.qaId, 154);
    assert.equal(request.qaManual, qa.qaManual);
    const row = f.storedComment();
    const content = row.content.replace('Iteración 8', 'Iteración 1');
    f.context.comments.push({ ...row, iteration: 1, content, trelloStatus: known, trelloCommentId: id('a') });
    f.card.comments.push({ id: id('a'), text: content });
  };
  return f;
}

test('reconciles a missing Backend matrix and delivers the same legacy return with a single guide and move', async () => {
  const f = legacyFixture();
  const authorized = [];
  const open = () => createBackendQaSteps({ ...f, authorize: async effect => { authorized.push(effect); return true; } });
  assert.equal((await open().observeQaComment()).state, 'absent');
  assert.equal((await open().applyQaMove()).state, 'unknown');
  const guide = await open().applyQaComment();
  assert.equal(guide.state, 'applied');
  assert.equal(guide.receipt.iteration, 1);
  assert.deepEqual(await open().observeQaComment(), guide);
  const move = await open().applyQaMove();
  assert.equal(move.state, 'applied');
  assert.deepEqual(await open().applyQaMove(), move);
  assert.deepEqual(authorized, ['qa-baseline', 'qa-comment', 'qa-move']);
  assert.deepEqual(f.operations, ['baseline', 'publish', 'move']);
});

test('keeps ambiguous links, other matrices and earlier managed guides out of recovery', async () => {
  const f = legacyFixture();
  const open = () => createBackendQaSteps({ ...f, authorize: async () => true });
  f.context.candidates.push({ ...f.context.candidates[0], ID_Ticket: 12345 });
  assert.equal((await open().applyQaComment()).state, 'unknown');
  f.context.candidates.pop();
  f.card.comments.push({ id: id('b'), text: 'QA Manual\nGuía anterior.' });
  assert.equal((await open().applyQaComment()).state, 'unknown');
  assert.deepEqual(f.operations, []);
});

test('after restarting, observes an uncertain matrix write before sending another request', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-qa-baseline-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const f = legacyFixture();
  const persist = f.provider.publishBaseline;
  let sent;
  f.provider.publishBaseline = async request => { sent = request; throw new Error('response unavailable'); };
  const open = () => createBackendQaSteps({ ...f, stateDir, authorize: async () => true });
  assert.equal((await open().applyQaComment()).reason, 'creacion-matriz-enviada-sin-confirmacion');
  f.provider.publishBaseline = () => assert.fail('No se debe publicar otra matriz');
  assert.equal((await open().applyQaComment()).reason, 'creacion-matriz-enviada-sin-confirmacion');
  await assert.rejects(persist(sent), /lost response/);
  assert.equal((await open().applyQaComment()).state, 'applied');
  assert.deepEqual(f.operations, ['baseline', 'publish']);
});

test('retries the identical matrix after absence is verified and the retry interval has elapsed', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-qa-retry-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const f = legacyFixture();
  const persist = f.provider.publishBaseline;
  let now = 500_000;
  let original;
  f.provider.publishBaseline = async request => { original = request; throw Error('no response'); };
  const open = () => createBackendQaSteps({ ...f, stateDir, clock: () => now, authorize: async () => true });
  assert.equal((await open().applyQaComment()).reason, 'creacion-matriz-enviada-sin-confirmacion');
  now += 60_001;
  f.provider.publishBaseline = async request => {
    assert.deepEqual(request, original);
    return persist(request);
  };
  assert.equal((await open().applyQaComment()).state, 'applied');
  assert.deepEqual(f.operations, ['baseline', 'publish']);
});
