import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createManagedQaProvider, createQaSteps, lanePlacement, prepareQaDelivery, qaPlanFingerprint } from '../../src/WorkflowApp.Runner/live-qa.mjs';

const id = char => char.repeat(24);
const branch = 'release/189-lts';
const commit = 'a'.repeat(40);
const sha256 = 'd'.repeat(64);

function fixture({ qaRevision = 1, priorIteration = 5 } = {}) {
  const context = { qa: { id: 146, revision: qaRevision, baseline: { points: 2 }, currentPlan: { points: 2 } },
    complete: true, comments: [{ id: 20, iteration: priorIteration, trelloCommentId: id('9'), deliveryKey: 'earlier' }] };
  const plan = { cardId: id('a'), boardId: id('b'), sourceListId: id('c'), qaListId: id('d'),
    qaListName: 'LISTO PARA QA (TANO/ALEJO)', entryActionId: id('e'), qaReturnId: id('f'), qaId: 146,
    qaRevision, qaPlanHash: qaPlanFingerprint(context.qa), priorCommentId: id('9'), priorIteration,
    branch, commit, priorityKind: 'bugfix', guide: 'Retest del resumen fiscal. Conservar QA5.',
    noveltyTitle: 'Alinear importes largos' };
  const artifacts = {
    jar: { name: '2.02.189.jar', branch, commit, sha256, sizeBytes: 2900, noveltyTitle: plan.noveltyTitle,
      noveltyVerified: true },
    drive: { branch, commit, sha256, sizeBytes: 2900, downloadVerified: true, revision: 'reply-id',
      url: 'https://drive.google.com/file/d/ficticio/view' },
    ftps: { branch, commit, sha256, sizeBytes: 2900, downloadVerified: true, path: '/qa/2.02.189.jar' },
  };
  const scope = { cardId: plan.cardId, entryActionId: plan.entryActionId, commit, sha256 };
  const card = { id: plan.cardId, boardId: plan.boardId, listId: plan.sourceListId, closed: false, comments: [],
    entryActionId: plan.entryActionId, qaReturnId: plan.qaReturnId };
  const lane = [{ id: id('1'), priorityKind: 'client', branch, pos: 100 }, { id: id('2'), priorityKind: 'bugfix', branch, pos: 200 },
    { id: id('3'), priorityKind: 'internal', branch, pos: 300 }];
  const calls = [];
  const provider = {
    inspectCard: async () => structuredClone(card),
    inspectQa: async () => structuredClone(context),
    inspectLane: async () => ({ id: plan.qaListId, name: plan.qaListName, boardId: plan.boardId, closed: false, cards: structuredClone(lane) }),
    publish: async ({ deliveryKey, qaManual }) => {
      calls.push('publish');
      const iteration = priorIteration + 1;
      const marker = 'XSOFT-QA:' + card.id + ':ENTREGA:' + createHash('sha256')
        .update(JSON.stringify(deliveryKey)).digest('hex').slice(0, 32);
      const content = '\x60\x60\x60text\n' + qaManual.replace(/^QA Manual\n/, `QA Manual — Iteración ${iteration}\n`) +
        '\n\nReferencia: ' + marker + '\n\x60\x60\x60';
      card.comments.push({ id: id('1'), text: content });
      context.comments.push({ id: 21, iteration, deliveryKey, trelloCommentId: id('1'),
        trelloStatus: 'SINCRONIZADO', content });
      throw Error('lost response after application');
    },
    move: async ({ listId, position }) => {
      calls.push('move');
      card.listId = listId;
      lane.push({ id: card.id, priorityKind: plan.priorityKind, branch, pos: position });
      lane.sort((a, b) => a.pos - b.pos);
      throw Error('lost response after application');
    },
  };
  return { plan, artifacts, scope, card, context, lane, calls, provider };
}

test('a historical retest links only the independently verified copy of the exact JAR', () => {
  const { plan, artifacts } = fixture();
  const oldRelease = { ...plan, historicalRetest: true };
  const archive = { ...artifacts.drive, url: 'https://drive.google.com/file/d/archivo-qa/view' };
  for (const invalid of [undefined, artifacts.drive, { ...archive, url: artifacts.drive.url.replace('/view', '/preview') },
    { ...archive, sha256: '0'.repeat(64) },
    { ...archive, downloadVerified: false }]) {
    assert.throws(() => prepareQaDelivery(oldRelease, { ...artifacts, archive: invalid }), /copia histórica/);
  }
  const guide = prepareQaDelivery(oldRelease, { ...artifacts, archive }).qaManual;
  assert.ok(guide.includes(archive.url));
  assert.ok(guide.includes(archive.sha256));
  assert.ok(!guide.includes(artifacts.drive.url));
  assert.ok(!guide.includes(artifacts.ftps.path));
});

test('LTS batch QA requires exact Drive evidence and does not present FTPS as published', () => {
  const { plan, artifacts } = fixture();
  const { ftps, ...candidate } = artifacts;
  for (const ltsBatchMode of ['drive-qa', 'batch-final']) {
    const release = { ...plan, ltsBatchMode };
    const { qaManual } = prepareQaDelivery(release, candidate);
    assert.ok(qaManual.includes('Revisión de Drive: reply-id'));
    assert.ok(qaManual.includes('FTPS se actualiza con el JAR final al cerrar la tanda.'));
    assert.ok(!qaManual.includes(ftps.path));
    assert.throws(() => prepareQaDelivery(release, { ...candidate, drive: { ...candidate.drive, sha256: '0'.repeat(64) } }),
      /Drive/);
  }
  assert.throws(() => prepareQaDelivery(plan, candidate), /FTPS/);
});

test('uses the managed heading when an existing XGestión guide already has a title', () => {
  const { plan, artifacts } = fixture();
  const { qaManual } = prepareQaDelivery({ ...plan, guide: 'QA manual — Ticket 26025 — Primera iteración\r\n\r\n' + plan.guide }, artifacts);
  assert.equal((qaManual.match(/^QA Manual\b/gim) ?? []).length, 1);
  assert.ok(qaManual.includes(plan.guide));
  assert.throws(() => prepareQaDelivery({ ...plan, guide: 'QA Manual\nQA Manual\n' + plan.guide }, artifacts), /texto plano/);
});

test('places an LTS client improvement above generic features with a later or missing branch', async () => {
  const f = fixture();
  const plan = { ...f.plan, priorityKind: 'client' };
  const lane = await f.provider.inspectLane();
  for (const genericBranch of ['release/190', undefined]) {
    lane.cards = [
      { id: id('3'), feature: true, branch: genericBranch, pos: 300 },
      { id: id('2'), priorityKind: 'client', branch, pos: 200 },
      { id: id('1'), priorityKind: 'bugfix', branch: 'release/190', pos: 100 },
    ];
    const snapshot = structuredClone(lane);
    assert.deepEqual(lanePlacement(lane, plan), {
      state: 'absent', position: 250, listId: plan.qaListId, index: 2, moved: false,
    });
    assert.deepEqual(lane, snapshot);
  }
});

test('blocks an LTS client improvement when a generic LTS feature or unknown label has ambiguous priority', async () => {
  const f = fixture();
  const plan = { ...f.plan, priorityKind: 'client' };
  const lane = await f.provider.inspectLane();
  for (const candidate of [{ feature: true, branch }, { feature: false, branch: 'release/190' }]) {
    lane.cards = [{ id: id('1'), pos: 100, ...candidate }];
    assert.deepEqual(lanePlacement(lane, plan), { state: 'unknown', reason: 'prioridad-qa-no-verificada' });
  }
});

test('preserves the place of an existing unversioned Portal improvement without blocking a desktop client delivery', async () => {
  const { plan } = fixture();
  const items = [
    { id: id('1'), name: '25726 - App Android - 1 Xsoft sistemas QA', pos: 100,
      labels: [{ name: 'NEW FEATURE' }, { name: 'APP' }] },
    { id: id('2'), name: '25340 - Impresión por Bluetooth - 3286 El Baratito', pos: 200,
      labels: [{ name: 'NEW FEATURE' }, { name: 'XPORTAL' }, { name: 'XGESTION WEB' }] },
    { id: id('3'), name: 'Integración con Pedidos Ya', pos: 300,
      labels: [{ name: 'NEW FEATURE' }, { name: 'XPORTAL' }] },
    { id: id('4'), name: '22729 - Prueba de controlador - 277 Pañalera', pos: 400,
      labels: [{ name: 'NEW FEATURE' }, { name: 'v190' }] },
  ];
  const provider = createManagedQaProvider({ getTrelloAuthorization: async () => 'test', async fetchImpl(input) {
    return Response.json(new URL(input).pathname.endsWith('/cards') ? items.map(item =>
      ({ ...item, idBoard: plan.boardId, idList: plan.qaListId, closed: false })) :
      { id: plan.qaListId, idBoard: plan.boardId, name: plan.qaListName, closed: false });
  } });
  const incoming = { ...plan, branch: 'release/189', priorityKind: 'client' };
  const lane = await provider.inspectLane(incoming);
  assert.deepEqual(lane.cards.map(card => card.priorityKind), ['internal', 'client', null, 'client']);
  assert.deepEqual(lanePlacement(lane, incoming), { state: 'absent', position: 350,
    listId: plan.qaListId, index: 3, moved: false });
});

test('keeps a previously verified QA priority when the card only has an analysis label', async () => {
  const { plan } = fixture();
  const other = id('1');
  const prior = { qaCommentId: id('2'), branch: 'release/189', priorityKind: 'bugfix' };
  let latest = prior.qaCommentId;
  const receipts = [prior];
  const provider = createManagedQaProvider({
    getTrelloAuthorization: async () => 'test',
    previousQueuePriorities: async cardIds => {
      assert.deepEqual(cardIds, [other]);
      return new Map([[other, receipts]]);
    },
    async fetchImpl(input) {
      const path = new URL(input).pathname;
      if (path.endsWith('/cards')) return Response.json([
        { id: other, idBoard: plan.boardId, idList: plan.qaListId, pos: 10, closed: false,
          labels: [{ name: 'ANÁLISIS' }, { name: 'v189' }] },
      ]);
      if (path.endsWith('/actions')) return Response.json([
        { id: latest, type: 'commentCard', date: '2026-12-18T22:00:00.000Z',
          data: { text: '\x60\x60\x60text\nQA Manual — Iteración 8\n\nGuía vigente\n\x60\x60\x60' } },
      ]);
      return Response.json({ id: plan.qaListId, idBoard: plan.boardId, name: plan.qaListName, closed: false });
    },
  });
  const bugfix = { ...plan, branch: 'release/189' };
  const verified = await provider.inspectLane(bugfix);
  assert.equal(verified.cards[0].priorityKind, 'bugfix');
  assert.equal(lanePlacement(verified, bugfix).state, 'absent');
  receipts.push({ ...prior, priorityKind: 'internal' });
  assert.equal(lanePlacement(await provider.inspectLane(bugfix), bugfix).reason, 'prioridad-qa-no-verificada');
  receipts.pop();
  latest = id('3');
  assert.equal(lanePlacement(await provider.inspectLane(bugfix), bugfix).reason, 'prioridad-qa-no-verificada');
});

test('reconciles separately after uncertain POST and PUT and preserves the existing higher tie', async () => {
  const f = fixture();
  const steps = createQaSteps({ ...f, authorize: async scope => assert.deepEqual(scope, f.scope) ?? true });
  assert.equal((await steps.observeQaComment()).state, 'absent');
  await assert.rejects(steps.applyQaMove(), /guía/);
  assert.equal((await steps.applyQaComment()).state, 'verified');
  assert.equal((await steps.applyQaComment()).state, 'verified');
  assert.equal((await steps.observeQaMove()).state, 'absent');
  assert.equal((await steps.applyQaMove()).state, 'verified');
  assert.equal((await steps.applyQaMove()).state, 'verified');
  assert.deepEqual(f.calls, ['publish', 'move']);
  assert.deepEqual(f.lane.map(item => item.id), [id('1'), id('2'), f.plan.cardId, id('3')]);
});

test('retries a desktop QA move only after checking that the guided card is still at the same admission', async () => {
  const f = fixture();
  const move = f.provider.move;
  let attempts = 0;
  f.provider.move = async options => {
    if (++attempts === 1) throw new Error('lost response before application');
    return move(options);
  };
  const steps = createQaSteps({ ...f, authorize: async () => true });
  await steps.applyQaComment();
  assert.equal((await steps.applyQaMove()).reason, 'movimiento-enviado-sin-confirmacion');
  assert.equal((await steps.observeQaMove()).safeToRetry, true);

  f.card.entryActionId = id('7');
  assert.equal((await steps.observeQaMove()).state, 'unknown');
  await assert.rejects(steps.applyQaMove(), /guía o el destino/);
  assert.equal(attempts, 1);

  f.card.entryActionId = f.plan.entryActionId;
  assert.equal((await steps.applyQaMove()).state, 'verified');
  assert.equal((await steps.applyQaMove()).state, 'verified');
  assert.equal(attempts, 2);
  assert.deepEqual(f.calls, ['publish', 'move']);
});

test('reuses a QA baseline at revision zero and adds the next managed iteration for its verified return', async () => {
  const f = fixture({ qaRevision: 0, priorIteration: 1 });
  f.context.qa.currentPlan.cases = [{ id: 'E1.1', outcome: 'passed' }];
  f.plan.qaPlanHash = qaPlanFingerprint(f.context.qa);
  const originalQa = structuredClone(f.context.qa);
  const originalComment = structuredClone(f.context.comments[0]);
  const authorize = async scope => assert.deepEqual(scope, f.scope) ?? true;
  const steps = createQaSteps({ ...f, authorize });
  assert.throws(() => createQaSteps({ ...f, plan: { ...f.plan, priorIteration: 0 }, authorize }), /alcance/);
  assert.throws(() => createQaSteps({ ...f, plan: { ...f.plan, qaRevision: -1 }, authorize }), /alcance/);

  f.card.qaReturnId = id('7');
  assert.equal((await steps.observeQaComment()).reason, 'alcance-qa-no-verificado');
  f.card.qaReturnId = f.plan.qaReturnId;
  f.context.comments[0].trelloCommentId = id('8');
  assert.equal((await steps.observeQaComment()).reason, 'historial-qa-cambio');
  assert.deepEqual(f.calls, []);
  f.context.comments[0].trelloCommentId = originalComment.trelloCommentId;

  assert.equal((await steps.observeQaComment()).state, 'absent');
  const result = await steps.applyQaComment();
  assert.equal(result.state, 'verified');
  assert.equal(result.iteration, 2);
  assert.match(steps.qaManual, new RegExp(`Devolución: ${f.plan.qaReturnId}`));
  assert.deepEqual(await steps.applyQaComment(), result);
  assert.deepEqual(f.context.comments[0], originalComment);
  assert.deepEqual(f.context.qa, originalQa);
  assert.deepEqual(f.calls, ['publish']);
});

test('never writes before same artifact readback, inherited plan and scoped authorization', async () => {
  const f = fixture();
  assert.throws(() => createQaSteps({ ...f, artifacts: { ...f.artifacts, ftps: { ...f.artifacts.ftps, sha256: 'a'.repeat(64) } } }), /SHA|artefact/);
  const denied = createQaSteps({ ...f, authorize: async () => false });
  await assert.rejects(denied.applyQaComment(), /autoriz/);
  f.context.qa.currentPlan = { points: 3 };
  const steps = createQaSteps({ ...f, authorize: async () => true });
  assert.equal((await steps.observeQaComment()).state, 'unknown');
  await assert.rejects(steps.applyQaComment(), /verific/);
  assert.deepEqual(f.calls, []);
});

test('a pending managed comment is never repeated and a foreign lane cannot be overwritten', async () => {
  const f = fixture();
  const steps = createQaSteps({ ...f, authorize: async () => true });
  f.context.comments.push({ id: 21, iteration: 6, deliveryKey: steps.deliveryKey, trelloStatus: 'PENDIENTE' });
  assert.equal((await steps.observeQaComment()).state, 'unknown');
  await assert.rejects(steps.applyQaComment(), /verific/);
  f.card.listId = id('8');
  assert.equal((await steps.observeQaMove()).state, 'unknown');
  assert.deepEqual(f.calls, []);
});

test('does not advance from a stale admission or a POST with unconfirmed readback', async () => {
  const f = fixture();
  f.provider.publish = async () => { throw Error('timed out before closing'); };
  const steps = createQaSteps({ ...f, authorize: async () => true });
  assert.equal((await steps.applyQaComment()).reason, 'publicacion-enviada-sin-confirmacion');
  f.card.entryActionId = id('0');
  assert.equal((await steps.observeQaComment()).state, 'unknown');
});

test('uses Backend iteration endpoint and independently reads Trello history before moving', async () => {
  const f = fixture();
  const { plan } = f;
  const calls = [];
  const get = (json) => new Response(JSON.stringify(json), { status: 200 });
  const provider = createManagedQaProvider({
    getTrelloAuthorization: async () => 'OAuth omitted',
    getQaEnvironment: async () => ({ base: 'https://example.test/api', token: 'unit-test-only' }),
    async fetchImpl(target, options) {
      const url = new URL(target);
      calls.push({ url: url.href, method: options.method, body: options.body });
      if (url.host === 'example.test') return get({ success: true, data: f.context });
      if (url.pathname.endsWith('/actions')) return get([
        { date: '2026-12-11T14:01:00.000Z', id: plan.entryActionId, type: 'updateCard', data: {
          listBefore: { id: plan.qaListId }, listAfter: { id: plan.sourceListId },
        } },
        { date: '2026-12-11T14:00:00.000Z', id: plan.qaReturnId, type: 'commentCard',
          data: { text: 'Relevo de información - Alejo (1.25 hs)\n\n## QA5\nLos importes largos se cortan.' } },
      ]);
      return get({ id: plan.cardId, idBoard: plan.boardId, idList: plan.sourceListId, pos: 20, closed: false });
    },
  });
  const source = await provider.inspectCard(plan);
  assert.equal(source.entryActionId, plan.entryActionId);
  assert.equal(source.qaReturnId, plan.qaReturnId);
  assert.equal((await provider.inspectQa(plan)).qa.id, plan.qaId);
  await provider.publish({ qaId: plan.qaId, deliveryKey: 'xgestion:stable', qaManual: 'QA Manual\nRetest' });
  await provider.move({ cardId: plan.cardId, listId: plan.qaListId, position: 40, moved: false });
  assert.deepEqual(calls.filter(call => call.method !== 'GET'), [
    { url: 'https://example.test/api/internal/tickets/qa/146/iterations', method: 'POST',
      body: JSON.stringify({ deliveryKey: 'xgestion:stable', qaManual: 'QA Manual\nRetest' }) },
    { url: `https://api.trello.com/1/cards/${plan.cardId}?idList=${plan.qaListId}&pos=40`, method: 'PUT', body: undefined },
  ]);
  assert.ok(calls.every(call => !call.url.includes('unit-test-only')));
});
