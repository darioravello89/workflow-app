import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createTrelloReader } from '../../src/WorkflowApp.Runner/live-trello.mjs';

const id = number => number.toString(16).padStart(24, '0');
const board = id(1), lane = id(2), qa = id(3);
const keys = ['WORKFLOWAPP_TRELLO_KEY', 'WORKFLOWAPP_TRELLO_TOKEN'];
const original = keys.map(key => process.env[key]);
before(() => { [process.env[keys[0]], process.env[keys[1]]] = ['fakeKey', 'fakeToken']; });
after(() => keys.forEach((key, index) => {
  if (original[index] === undefined) delete process.env[key];
  else process.env[key] = original[index];
}));

const card = (cardId, props = {}) => ({ id: cardId, name: '25782 - Factura A', shortLink: 'abc123Ab', desc: '',
  idList: lane, idBoard: board, closed: false, labels: [{ id: id(111), name: '189-LTS', color: 'black' }], ...props });
const action = (cardId, num, type, data = {}, second = num % 60) => ({ id: id(num), type,
  date: `2026-12-11T12:15:${String(second).padStart(2, '0')}.000Z`, data: { card: { id: cardId }, ...data } });
const move = (cardId, n, from, to, second) => action(cardId, n, 'updateCard', {
  old: { idList: from }, listBefore: { id: from }, listAfter: { id: to },
}, second);
const create = (cardId, n, firstList, second) => action(cardId, n, 'createCard', { list: { id: firstList } }, second);
const comment = (cardId, n, text, second) => action(cardId, n, 'commentCard', { text }, second);
const json = (value, init) => Response.json(value, init);

async function mockReader(t, handler, extra = {}, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'workflow-live-trello-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, 'pilot.local.json');
  await writeFile(configPath, '\uFEFF' + JSON.stringify({ boardId: board, laneId: lane, qaLaneIds: [qa], ...extra }));
  return createTrelloReader({ ...options, configPath, fetchImpl: async (url, options) => {
    assert.equal(url.origin, 'https://api.trello.com');
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(new Headers(options.headers).get('authorization'), 'OAuth oauth_consumer_key="fakeKey", oauth_token="fakeToken"');
    assert.equal(url.searchParams.has('key') || url.searchParams.has('token'), false);
    return handler(url);
  } });
}

test('continues only the configured QA diagnosis with the exact current evidence', async t => {
  const cardId = id(10), otherCardId = id(11), ingressId = id(47), returnId = id(46);
  const evidence = '## QA 2\nE4.1 — BLOQUEADO. Continúa sin permitir la edición remota desde PC 2.';
  let feedback = evidence;
  const read = url => {
    if (url.pathname.includes('/lists/')) return json([card(cardId), card(otherCardId)]);
    const current = url.pathname.includes(cardId) ? cardId : otherCardId;
    return json([move(current, 47, qa, lane, 47), comment(current, 46, feedback, 46)]);
  };
  const previous = await mockReader(t, read);
  assert.equal((await previous.scan()).cards[0].kind, 'qa-diagnostic');

  const scope = { cardId, entryActionId: ingressId, qaReturnId: returnId, branch: 'release/189-lts',
    evidenceSha256: createHash('sha256').update(JSON.stringify(evidence)).digest('hex') };
  const approved = await mockReader(t, read, {}, { qaCorrections: [scope] });
  const first = await approved.scan();
  assert.equal(first.cards[0].kind, 'qa-correction');
  assert.equal(first.cards[0].pendingQaCommentId, returnId);
  assert.equal(first.cards[0].qaEvidence, evidence);
  assert.equal(first.cards[1].kind, 'qa-diagnostic');

  const wrongIngress = await mockReader(t, read, {}, { qaCorrections: [{ ...scope, entryActionId: id(49) }] });
  assert.equal((await wrongIngress.scan()).cards[0].kind, 'qa-diagnostic');
  const wrongReturn = await mockReader(t, read, {}, { qaCorrections: [{ ...scope, qaReturnId: id(45) }] });
  assert.equal((await wrongReturn.scan()).cards[0].kind, 'qa-diagnostic');
  const wrongBranch = await mockReader(t, read, {}, { qaCorrections: [{ ...scope, branch: 'release/189' }] });
  assert.equal((await wrongBranch.scan()).cards[0].kind, 'qa-diagnostic');

  feedback += '\nQuedó en revisión con otro JAR.';
  assert.equal((await approved.scan()).cards[0].kind, 'qa-diagnostic');
});

test('classifies a blocked operation with same-case runtime evidence as a QA correction', async t => {
  const cardId = id(10);
  let lines = ['## QA 2', '- **E4.1 – BLOQUEADO.** Continúa sin permitir la edición remota desde PC 2.', '',
    '**Evidencia E4.1**', '', '```', '2026-12-16 14:47:50.500 [Ventas] campo=sin_columna_local', '```'];
  const reader = await mockReader(t, url => url.pathname.includes('/lists/') ? json([card(cardId)]) :
    json([move(cardId, 47, qa, lane, 47), comment(cardId, 46, lines.join('\n'), 46)]));
  assert.equal((await reader.scan()).cards[0].kind, 'qa-correction');
  lines[3] = '**Evidencia E4.2**';
  assert.equal((await reader.scan()).cards[0].kind, 'qa-diagnostic');
  lines[1] = '- **E4.1 – BLOQUEADO.** Sin acceso al equipo de QA.';
  lines[3] = '**Evidencia E4.1**';
  assert.equal((await reader.scan()).cards[0].kind, 'qa-diagnostic');
});

test('reads only the configured lane and picks the exact newest ingress and QA response', async t => {
  const initial = id(10), returned = id(11);
  const first = card(initial, { name: '25783 - Primera\u0000 iteración', labels: [] });
  const second = card(returned);
  const history = [
    comment(returned, 48, '## **QA5**\nImpresión 80 mm: **NO OK**.', 48),
    move(returned, 47, qa, lane, 47),
    comment(returned, 46, '## QA 4\nError anterior.', 46),
    move(returned, 45, lane, qa, 45),
    comment(returned, 44, '```text\nQA Manual — Iteración 5\n```', 44),
    create(returned, 43, lane, 43),
  ];
  const reader = await mockReader(t, url => {
    if (url.pathname.includes('/lists/')) return json([first, second]);
    if (url.pathname.includes(initial)) return json([create(initial, 31, lane)]);
    return json(history);
  });
  const snapshot = await reader.scan();
  assert.equal(snapshot.boardId, board);
  assert.equal(snapshot.laneId, lane);
  assert.ok(Date.parse(snapshot.observedAt));
  assert.equal(snapshot.cards[0].name, '25783 - Primera iteración');
  assert.equal(snapshot.cards[0].kind, 'first-iteration');
  assert.equal(snapshot.cards[0].pendingQaCommentId, null);
  assert.deepEqual(snapshot.cards[1], {
    cardId: returned, name: second.name, shortLink: second.shortLink, ticket: 25782, requirement: null,
    labels: [{ id: id(111), name: '189-LTS' }], entryActionId: id(47), entryAt: history[1].date, fromListId: qa,
    kind: 'qa-correction', pendingQaCommentId: id(48), pendingQaCommentAt: history[0].date,
    qaEvidence: history[0].data.text, branch: 'release/189-lts', source: 'xgestion',
  });
});

test('preserves the exact XGestión PDF request and result without replacing QA1.1 as the pending return', async t => {
  const cardId = id(10), requestId = id(49), ingressId = id(47), qaReturnId = id(48);
  const trelloCard = card(cardId, { name: '25849 - Remito con IA' });
  const requestAuthor = id(90), qaAuthor = id(91), pdfSha = 'a'.repeat(64), jarSha = 'b'.repeat(64), backendSha = 'c'.repeat(40);
  const fenced = (...lines) => ['```text', ...lines, '```'].join('\n');
  const receipt = fenced('Resultado XGestión #25849', `Pedido: ${requestId}`, 'Empresa: 1', 'Sucursal: 3', 'Puesto: 6',
    'Fecha-ART: 2026-12-11 09:15:50', `SHA256-PDF: ${pdfSha}`, `SHA256-JAR: ${jarSha}`, `SHA-Backend: ${backendSha}`,
    'Internos-Centavos: 22052513', 'Percepcion-IVA-Centavos: 5094778', 'Total-Centavos: 232636657',
    'Resultado: CONCILIADO', 'Compra-Guardada: NO');
  const history = [
    { ...comment(cardId, 54, receipt.replace('2026-12-11', '2026-02-30')), idMemberCreator: qaAuthor },
    { ...comment(cardId, 53, receipt.replace('Compra-Guardada: NO', 'Compra-Guardada: NO\nNota: contenido ajeno')), idMemberCreator: qaAuthor },
    { ...comment(cardId, 52, `Descripción externa\n${receipt}`), idMemberCreator: qaAuthor },
    { ...comment(cardId, 51, receipt), idMemberCreator: qaAuthor },
    { ...comment(cardId, 49, fenced('Solicitud XGestión #25849', 'Ejecutar sólo en el puesto aprobado.',
      `Referencia WORKFLOW QA-XGESTION:25849:${ingressId}:${qaReturnId}`)), idMemberCreator: requestAuthor },
    { ...comment(cardId, 48, 'QA1\nEl original no concilia.'), idMemberCreator: qaAuthor },
    move(cardId, 47, qa, lane),
    move(cardId, 45, lane, qa),
    create(cardId, 43, lane),
  ];
  const reader = await mockReader(t, url => url.pathname.includes('/lists/') ? json([trelloCard]) : json(history));
  const [found] = (await reader.scan()).cards;
  assert.equal(found.pendingQaCommentId, qaReturnId);
  assert.deepEqual(found.desktopQaEvents, [
    { id: requestId, at: history[4].date, author: requestAuthor, kind: 'request', entryActionId: ingressId, qaReturnId },
    { id: id(51), at: history[3].date, author: qaAuthor, kind: 'result', requestCommentId: requestId, company: 1,
      site: 3, station: 6, executedAt: '2026-12-11T12:15:50.000Z', pdfSha256: pdfSha, jarSha256: jarSha, backendSha,
      internalTaxes: 22052513, vatWithholding: 5094778, total: 232636657, result: 'CONCILIADO', saved: false },
  ]);
});

test('reads scoped Backend evidence without replacing QA10 or exposing unsafe comments', async t => {
  const cardId = id(10), requestId = id(49), ingressId = id(47), qaReturnId = id(48);
  const requestAuthor = id(90), operator = id(91);
  const fenced = (...lines) => ['```text', ...lines, '```'].join('\n');
  const report = '## QA 10\nPC 5 todavía falla.';
  const request = fenced('25636 · Pedido al operador autorizado del Backend · QA10 / E3.2',
    'Revisá los registros existentes.',
    'Referencia WORKFLOW BACKEND-EVIDENCIA:25636:' + ingressId + ':' + qaReturnId);
  const evidence = '10:54:10.798 ART PUT /api/pedido-qr-mesa-erp/receiver. Backend renovó la presencia.';
  const response = (summary, ticket = '25636', http = '200') => fenced(`Resultado Backend #${ticket}`,
    `Pedido: ${requestId}`, 'Presencia: RENOVADA', `HTTP: ${http}`, `Evidencia: ${summary}`);
  const history = [
    { ...comment(cardId, 58, response(evidence, '25849')), idMemberCreator: operator },
    { ...comment(cardId, 57, response('https://www.example.com/credencial')), idMemberCreator: operator },
    { ...comment(cardId, 56, response('Authorization: Bearer private-value')), idMemberCreator: operator },
    { ...comment(cardId, 55, response('Contiene\u0008 control')), idMemberCreator: operator },
    { ...comment(cardId, 54, response(evidence, '25636', '700')), idMemberCreator: operator },
    { ...comment(cardId, 53, response(evidence + '\nEvidencia: segundo resultado')), idMemberCreator: operator },
    { ...comment(cardId, 52, response(evidence)), idMemberCreator: 'nombre-en-vez-de-id' },
    { ...comment(cardId, 51, 'Texto exterior\n' + response(evidence)), idMemberCreator: operator },
    { ...comment(cardId, 50, response(evidence)), idMemberCreator: operator },
    { ...comment(cardId, 49, request), idMemberCreator: requestAuthor },
    { ...comment(cardId, 48, report), idMemberCreator: operator },
    move(cardId, 47, qa, lane),
    { ...comment(cardId, 46, response(evidence)), idMemberCreator: operator },
    move(cardId, 45, lane, qa),
    create(cardId, 43, lane),
  ];
  const trelloCard = card(cardId, { name: '25636 - Presencia QR' });
  const reader = await mockReader(t, url => url.pathname.includes('/lists/') ? json([trelloCard]) : json(history));
  const [found] = (await reader.scan()).cards;
  assert.equal(found.pendingQaCommentId, qaReturnId);
  assert.equal(found.qaEvidence, report);
  assert.deepEqual(found.backendEvidenceRequests, [{ id: requestId, at: history[9].date, author: requestAuthor,
    ticket: '25636', entryActionId: ingressId, qaReturnId }]);
  assert.deepEqual(found.backendEvidenceEvents, [{ id: id(50), at: history[8].date, author: operator,
    ticket: '25636', requestId, presence: 'RENOVADA', http: '200', evidence }]);
});

test('pages a particular card backward and accepts explicit label routing while preserving ambiguous input', async t => {
  const cardId = id(10), noProof = id(12), cursors = [];
  const reader = await mockReader(t, url => {
    if (url.pathname.includes('/lists/')) return json([
      card(cardId, { labels: [{ id: id(321), name: 'XPORTAL' }, { id: id(324), name: '189-LTS' }] }),
      card(noProof, { labels: [{ id: id(322), name: 'v189' }, { id: id(323), name: 'v190' }] }),
    ]);
    if (url.pathname.includes(noProof)) return json([]);
    const beforeCursor = url.searchParams.get('before');
    const limit = Number(url.searchParams.get('limit'));
    cursors.push(beforeCursor);
    if (beforeCursor) return json([create(cardId, 99, lane, 0)]);
    return json(Array.from({ length: limit }, (_, index) => comment(cardId, 1000 - index, 'Comentario', 20)));
  }, { routes: [{ labelId: id(321), branch: 'master', source: 'portal' }] });
  const [found, unknown] = (await reader.scan()).cards;
  assert.equal(cursors.length, 2);
  assert.ok(cursors[1]);
  assert.equal(found.kind, 'first-iteration');
  assert.equal(found.entryActionId, id(99));
  assert.equal(found.branch, 'master');
  assert.equal(found.source, 'portal');
  assert.equal(unknown.kind, 'needs-review');
  assert.equal(unknown.branch, null);
  assert.equal(unknown.entryActionId, null);
});

test('selects an ambiguous desktop version only for the configured Trello ingress', async t => {
  const selected = id(10), other = id(11), explicit = id(12);
  const versions = [{ id: id(111), name: '189-LTS' }, { id: id(112), name: 'v189' }];
  const pendingValidation = { reason: 'Falta el segundo puesto de QA.', next: 'Probar desde PC9 y el segundo puesto.' };
  let ingressDate = 30;
  const reader = await mockReader(t, url => {
    if (url.pathname.includes('/lists/')) return json([
      card(selected, { labels: versions }),
      card(other, { labels: versions }),
      card(explicit, { labels: [...versions, { id: id(321), name: 'XPORTAL' }] }),
    ]);
    const cardId = url.pathname.split('/')[3];
    return json([create(cardId, 20, id(4), 20), move(cardId, ingressDate, id(4), lane, ingressDate)]);
  }, {
    routes: [{ labelId: id(321), branch: 'master', source: 'portal' }],
    branchSelections: [
      { cardId: selected, entryActionId: id(30), branch: 'release/189-lts', pendingValidation },
      { cardId: other, entryActionId: id(30), branch: 'release/190', pendingValidation },
      { cardId: explicit, entryActionId: id(30), branch: 'release/189-lts', pendingValidation },
    ],
  });

  const [selectedCard, unrelatedCard, portalCard] = (await reader.scan()).cards;
  assert.equal(selectedCard.branch, 'release/189-lts');
  assert.equal(selectedCard.source, 'xgestion');
  assert.deepEqual(selectedCard.labels, versions);
  assert.deepEqual(selectedCard.pendingValidation, pendingValidation);
  assert.equal(unrelatedCard.branch, null);
  assert.equal(unrelatedCard.pendingValidation, undefined);
  assert.equal(portalCard.branch, 'master');
  assert.equal(portalCard.pendingValidation, undefined);

  ingressDate = 31;
  const [readmitted] = (await reader.scan()).cards;
  assert.equal(readmitted.entryActionId, id(31));
  assert.equal(readmitted.branch, null);
  assert.equal(readmitted.pendingValidation, undefined);
});

test('does not emit an empty or partial snapshot on HTTP failure or changed scope', async t => {
  const cardId = id(10);
  let fail = null;
  const reader = await mockReader(t, url => {
    if (url.pathname.includes('/lists/')) return json([card(cardId)]);
    if (fail === 'rate') return json({ secret: 'fakeToken' }, { status: 429 });
    if (fail === 'foreign') return json([create(id(900), 44, lane)]);
    return json([create(cardId, 44, lane)]);
  });
  const snapshot = await reader.scan();
  fail = 'rate';
  await assert.rejects(reader.scan(), error => /429/.test(error.message) && !/fakeToken/.test(error.message));
  fail = 'foreign';
  await assert.rejects(reader.scan(), /Trello/);
  assert.equal(snapshot.cards.length, 1);
  assert.equal(snapshot.cards[0].entryActionId, id(44));
});

test('rejects stuck pagination and a card that left the observed lane during the scan', async t => {
  const cardId = id(10);
  let stuck = true;
  const reader = await mockReader(t, url => {
    if (url.pathname.includes('/lists/')) return json([card(cardId)]);
    if (!stuck) return json([move(cardId, 31, lane, qa), create(cardId, 30, lane)]);
    const limit = Number(url.searchParams.get('limit'));
    return json(Array.from({ length: limit }, (_, index) => comment(cardId, 1000 - index, 'Comentario')));
  });
  await assert.rejects(reader.scan(), /paginación/i);
  stuck = false;
  await assert.rejects(reader.scan(), /columna/i);
});

test('only returns an empty observation after verifying the open lane and board', async t => {
  let idBoard = board;
  const reader = await mockReader(t, url => url.pathname.endsWith('/cards') ? json([])
    : json({ id: lane, idBoard, closed: false }));
  assert.deepEqual((await reader.scan()).cards, []);
  idBoard = id(900);
  await assert.rejects(reader.scan(), /Trello/);
});

test('keeps QA feedback through internal QA moves and clears it after a later guide', async t => {
  const cardId = id(10), secondQaList = id(50);
  let deliveredGuide = false;
  const reader = await mockReader(t, url => url.pathname.includes('/lists/') ? json([card(cardId)]) : json([
    ...(deliveredGuide ? [comment(cardId, 46, '```text\nQA Manual — Iteración 2\n```')] : []),
    move(cardId, 45, secondQaList, lane),
    move(cardId, 44, qa, secondQaList),
    comment(cardId, 43, 'QA1\nSe reproduce al reabrir.'),
    move(cardId, 42, lane, qa),
    comment(cardId, 41, '```text\nQA Manual — Iteración 1\n```'),
    create(cardId, 40, lane),
  ]), { qaLaneIds: [qa, secondQaList] });
  assert.equal((await reader.scan()).cards[0].pendingQaCommentId, id(43));
  deliveredGuide = true;
  const [returned] = (await reader.scan()).cards;
  assert.equal(returned.kind, 'qa-correction');
  assert.equal(returned.pendingQaCommentId, null);
  assert.equal(returned.qaEvidence, null);
});

test('keeps exact pending QA evidence and description as bounded, plain source data', async t => {
  const cardId = id(10);
  const exact = '## QA5\r\nFalla en los importes.\u0000\nDetalle 80 mm.\u202E';
  const description = 'Requisito de ejemplo\r\nAlcance actual.\u0007\n' + '💫'.repeat(6_000);
  const reader = await mockReader(t, url => {
    if (url.pathname.includes('/lists/')) {
      assert.ok(url.searchParams.get('fields').split(',').includes('desc'));
      return json([card(cardId, { desc: description })]);
    }
    return json([
      comment(cardId, 49, 'Nota interna ajena a QA que no debe quedar en la evidencia.'),
      comment(cardId, 48, exact),
      move(cardId, 47, qa, lane),
      comment(cardId, 46, '## QA4\nFalla anterior que no vale para el worker.'),
      move(cardId, 45, lane, qa),
      create(cardId, 44, lane),
    ]);
  });
  const [observation] = (await reader.scan()).cards;
  assert.equal(observation.pendingQaCommentId, id(48));
  assert.equal(observation.qaEvidence, '## QA5\nFalla en los importes.\nDetalle 80 mm.');
  assert.match(observation.requirement, /^Requisito de ejemplo\nAlcance actual\.\n/u);
  assert.doesNotMatch(observation.requirement, /[\u0007\uFFFD]/u);
  assert.ok(Buffer.byteLength(observation.requirement) <= 16_384);
  assert.ok(Buffer.byteLength(observation.requirement) >= 16_380);
  assert.doesNotMatch(JSON.stringify(observation), /Nota interna|Falla anterior/u);
});

const processingQa = id(4);

test('binds the current QA report and its supporting captures to uploads on the same card', async t => {
  const cardId = id(10), reporter = id(19), other = id(20);
  const first = id(61), supporting = id(62), previous = id(63), foreignUpload = id(64), deleted = id(65);
  const by = (row, member = reporter) => ({ ...row, idMemberCreator: member });
  const capture = (attachmentId, host = 'trello.com', originCard = cardId) =>
    `![captura](https://${host}/1/cards/${originCard}/attachments/${attachmentId}/previews/${id(70)}/download/image.webp)`;
  const animation = `![secuencia](https://trello.com/1/cards/${cardId}/attachments/${supporting}/download/qa.gif)`;
  const name = attachmentId => attachmentId === supporting ? 'qa.gif' : 'captura.png';
  const attach = (at, attachmentId, member = reporter) => by(action(cardId, at, 'addAttachmentToCard', { attachment: {
    id: attachmentId, name: name(attachmentId), url: `https://trello.com/1/cards/${cardId}/attachments/${attachmentId}/download/${name(attachmentId)}`,
  } }), member);
  const feedback = by(comment(cardId, 30, `QA2 - NO OK\n${capture(first)}\n${capture(previous)}\n${capture(deleted)}\n${capture(foreignUpload, 'slack.com')}`));
  const followup = by(comment(cardId, 39, animation));
  const history = [
    by(comment(cardId, 44, capture(id(66))), other),
    attach(43, id(66), other),
    move(cardId, 42, qa, lane),
    followup,
    attach(38, supporting),
    by(comment(cardId, 37, `Captura de otra tarjeta:\n${capture(foreignUpload, 'trello.com', id(90))}`)),
    attach(36, foreignUpload),
    action(cardId, 35, 'deleteAttachmentFromCard', { attachment: { id: deleted } }),
    attach(34, deleted),
    attach(32, first),
    feedback,
    move(cardId, 22, lane, qa),
    attach(20, previous),
    create(cardId, 11, lane),
  ];
  const reader = await mockReader(t, url => url.pathname.endsWith('/cards') ? json([card(cardId)]) : json(history));
  const [observation] = (await reader.scan()).cards;
  assert.equal(observation.kind, 'qa-correction');
  assert.equal(observation.pendingQaCommentId, feedback.id);
  assert.deepEqual(observation.qaImageAttachments, [
    { id: first, commentId: feedback.id }, { id: supporting, commentId: followup.id },
  ]);
});

test('bounds QA captures and drops them after a new guide', async t => {
  const cardId = id(10), reporter = id(19), ids = [id(61), id(62), id(63)];
  let delivered = false;
  const feedback = { ...comment(cardId, 36, 'QA2 - NO OK\n' + ids.map(file =>
    `![captura](https://trello.com/1/cards/${cardId}/attachments/${file}/download/captura.png)`).join('\n')), idMemberCreator: reporter };
  const reader = await mockReader(t, url => url.pathname.endsWith('/cards') ? json([card(cardId)]) : json([
    ...(delivered ? [comment(cardId, 50, '```text\nQA Manual — Iteración 2\n```')] : []),
    move(cardId, 40, qa, lane), feedback,
    ...ids.map((file, at) => ({ ...action(cardId, 31 + at, 'addAttachmentToCard', { attachment: {
      id: file, name: 'captura.png', url: `https://trello.com/1/cards/${cardId}/attachments/${file}/download/captura.png`,
    } }), idMemberCreator: reporter })),
    move(cardId, 22, lane, qa), create(cardId, 11, lane),
  ]));
  const [observation] = (await reader.scan()).cards;
  assert.deepEqual(observation.qaImageAttachments?.map(file => file.id), ids.slice(0, 2));
  delivered = true;
  assert.equal((await reader.scan()).cards[0].qaImageAttachments, undefined);
});

function pdfEvidenceHistory(cardId, { from = processingQa, evidence = true, addHeading = false } = {}) {
  const responder = id(19), requester = id(20), pdfId = id(51), imageId = id(52);
  const by = (row, member) => ({ ...row, idMemberCreator: member });
  const attachment = (number, attachmentId, name, member) => by(action(cardId, number,
    'addAttachmentToCard', { attachment: { id: attachmentId, name,
      url: `https://trello.com/1/cards/${cardId}/attachments/${attachmentId}/download/${name}` } }), member);
  const proof = by(comment(cardId, 45, (addHeading ? 'QA1 - ' : '') + 'Se adjuntó PDF del comprobante y al cargar el Remito/Factura sale lo siguiente:\n\n' +
    `![image.webp](https://trello.com/1/cards/${cardId}/attachments/${imageId}/previews/${id(53)}/download/image.webp)`), responder);
  const request = by(comment(cardId, 37, '```text\nAdjuntar el PDF anonimizado del comprobante para reproducir el caso.\n\n' +
    'Referencia WORKFLOW QA-EVIDENCIA:25849:' + id(32) + '\n```'), requester);
  return { proof, request, pdfId, imageId, history: [
    by(comment(cardId, 46, 'En consola no sale nada sobre este inconveniente'), responder),
    proof,
    move(cardId, 42, from, lane),
    ...(evidence ? [attachment(41, imageId, 'captura.png', responder),
      attachment(40, pdfId, 'comprobante-qa.pdf', responder)] : []),
    ...(from === processingQa ? [move(cardId, 39, qa, processingQa)] : []),
    move(cardId, 38, lane, from === processingQa ? qa : from),
    request,
    attachment(36, id(54), 'pdf-anterior.pdf', responder),
    create(cardId, 33, lane),
  ] };
}

test('binds the plain QA return to its substantive reply and exact PDF after the evidence request', async t => {
  const cardId = id(10);
  const { history, proof, request, pdfId, imageId } = pdfEvidenceHistory(cardId);
  const actionQueries = [];
  const reader = await mockReader(t, url => {
    if (url.pathname.includes('/lists/')) return json([card(cardId, { name: '25849 - Evidencia de carga de remito' })]);
    assert.equal(url.pathname, `/1/cards/${cardId}/actions`);
    actionQueries.push(url.searchParams);
    return json(history);
  }, { qaLaneIds: [qa, processingQa] });
  const [observation] = (await reader.scan()).cards;
  assert.equal(observation.kind, 'qa-correction');
  assert.equal(observation.entryActionId, id(42));
  assert.equal(observation.fromListId, processingQa);
  assert.equal(observation.pendingQaCommentId, proof.id);
  assert.equal(observation.pendingQaCommentAt, proof.date);
  assert.equal(observation.qaEvidenceRequestId, request.id);
  assert.equal(observation.qaPdfAttachmentId, pdfId);
  assert.notEqual(observation.qaPdfAttachmentId, imageId);
  assert.match(observation.qaEvidence, /Se adjuntó PDF del comprobante/);
  assert.doesNotMatch(observation.qaEvidence, /https?:\/\//);
  assert.equal(actionQueries.length, 1);
  assert.ok(actionQueries[0].get('filter').split(',').includes('addAttachmentToCard'));
  assert.ok(actionQueries[0].get('fields').split(',').includes('idMemberCreator'));
});

test('cannot establish a plain QA correction without an active PDF and a verified QA origin', async t => {
  const noEvidence = id(10), outsideQa = id(11), removedPdf = id(12);
  const removed = pdfEvidenceHistory(removedPdf);
  const history = new Map([
    [noEvidence, pdfEvidenceHistory(noEvidence, { evidence: false }).history],
    [outsideQa, pdfEvidenceHistory(outsideQa, { from: id(90) }).history],
    [removedPdf, [
      action(removedPdf, 47, 'deleteAttachmentFromCard', { attachment: { id: removed.pdfId } }),
      ...removed.history,
    ]],
  ]);
  const reader = await mockReader(t, url => url.pathname.includes('/lists/')
    ? json([...history.keys()].map(cardId => card(cardId, { name: '25849 - Evidencia de carga de remito' })))
    : json(history.get(url.pathname.split('/')[3])), { qaLaneIds: [qa, processingQa] });

  const observations = (await reader.scan()).cards;
  for (const observation of observations) {
    assert.equal(observation.pendingQaCommentId, null);
    assert.equal(observation.qaEvidence, null);
    assert.equal(observation.qaPdfAttachmentId ?? null, null);
  }
  assert.equal(observations[0].kind, 'qa-diagnostic');
  assert.equal(observations[1].kind, 'first-iteration');
  assert.equal(observations[2].kind, 'qa-diagnostic');
});

test('a heading edit keeps the PDF association without replacing a newer unrelated QA correction', async t => {
  const edited = id(10), redirected = id(11);
  const original = pdfEvidenceHistory(edited, { addHeading: true });
  const subsequent = pdfEvidenceHistory(redirected, { addHeading: true });
  const newer = comment(redirected, 47, 'QA2\nFalla el control de percepciones en otro comprobante.');
  const histories = new Map([
    [edited, original.history], [redirected, [newer, ...subsequent.history]],
  ]);
  const reader = await mockReader(t, url => url.pathname.includes('/lists/')
    ? json([...histories.keys()].map(cardId => card(cardId, { name: '25849 - Evidencia de carga de remito' })))
    : json(histories.get(url.pathname.split('/')[3])), { qaLaneIds: [qa, processingQa] });

  const [first, second] = (await reader.scan()).cards;
  assert.equal(first.kind, 'qa-correction');
  assert.equal(first.pendingQaCommentId, original.proof.id);
  assert.equal(first.qaPdfAttachmentId, original.pdfId);
  assert.equal(first.qaEvidenceRequestId, original.request.id);
  assert.match(first.qaEvidence, /^QA1 - Se adjuntó PDF/);
  assert.equal(second.kind, 'qa-correction');
  assert.equal(second.pendingQaCommentId, newer.id);
  assert.equal(second.qaPdfAttachmentId, undefined);
  assert.equal(second.qaEvidenceRequestId, undefined);
});

test('reads an attributed QA report and isolates an unanswered extraction request to the same QA cycle', async t => {
  const diagnostic = id(10), correction = id(11), quote = id(12);
  const report = 'Relevo de información - Alejo (1.25 hs)\n\n# QA1.1 - Relevo de información\n\n' +
    '**Resultado: NO OK**. La lectura omite Impuestos Internos.\n\n' +
    '1. **Respuesta original de extracción de IA (JSON)**\n\n' +
    '- **Estado QA:** no pude obtenerla. No aparece en el log habitual.\n' +
    '- **Consulta:** ¿Desde dónde puedo capturar o consultar esta respuesta?\n\n' +
    '_Autor portal: Alejo |_ @alejo _| portal:78_';
  const history = (cardId, value, requestAdmission = 32) => [
    move(cardId, 37, qa, lane),
    { ...comment(cardId, 36, value), idMemberCreator: id(20) },
    move(cardId, 35, lane, qa),
    { ...comment(cardId, 34, '```text\nAdjuntar los campos anonimizados de la extracción del comprobante.\n' +
      `Referencia WORKFLOW QA-EVIDENCIA:25849:${id(requestAdmission)}:extraccion\n\`\`\``), idMemberCreator: id(19) },
    move(cardId, 32, qa, lane),
    move(cardId, 31, lane, qa),
    create(cardId, 30, lane),
  ];
  const histories = new Map([[diagnostic, history(diagnostic, report)], [correction, history(correction, report, 29)],
    [quote, history(quote, report.replace('# QA1.1', '> # QA1.1'))]]);
  const reader = await mockReader(t, url => url.pathname.includes('/lists/')
    ? json([...histories.keys()].map(cardId => card(cardId, { name: '25849 - Carga de remito IA' })))
    : json(histories.get(url.pathname.split('/')[3])));

  const [awaitingExtraction, rejected, quoted] = (await reader.scan()).cards;
  assert.equal(awaitingExtraction.kind, 'qa-diagnostic');
  assert.equal(awaitingExtraction.pendingQaCommentId, id(36));
  assert.equal(awaitingExtraction.qaEvidence, report);
  assert.match(awaitingExtraction.qaDiagnosticReason, /extracci[oó]n original/u);
  assert.equal(awaitingExtraction.qaPdfAttachmentId, undefined);
  assert.equal(rejected.kind, 'qa-correction');
  assert.equal(rejected.pendingQaCommentId, id(36));
  assert.equal(rejected.qaDiagnosticReason, undefined);
  assert.equal(quoted.pendingQaCommentId, null);
});

test('retoma el informe de la PC receptora como una nueva entrada después de pedir evidencia', async t => {
  const cardId = id(10);
  const report = 'QA 9 — Evidencia E3.2\nEl receptor no funciona después de abrir el turno.\nPC 5, apertura 15:51:47 ART.';
  const request = '```text\nAdjuntar el archivo de log saneado.\n' +
    `Referencia WORKFLOW QA-EVIDENCIA:25636:${id(44)}:receptor-qr\n\`\`\``;
  const history = [move(cardId, 50, qa, lane), comment(cardId, 49, report), move(cardId, 47, lane, qa),
    comment(cardId, 46, request), move(cardId, 44, qa, lane), comment(cardId, 43, 'QA 9\nReintento pendiente.'),
    move(cardId, 42, lane, qa), create(cardId, 41, lane)];
  const reader = await mockReader(t, url => url.pathname.includes('/lists/')
    ? json([card(cardId, { name: '25636 - Pedidos QR', labels: [{ id: id(111), name: 'v189' }] })]) : json(history));
  const [result] = (await reader.scan()).cards;
  assert.equal(result.kind, 'qa-correction');
  assert.equal(result.entryActionId, id(50));
  assert.equal(result.pendingQaCommentId, id(49));
  assert.equal(result.qaEvidence, report);
  assert.equal(result.branch, 'release/189');
});

test('atribuye un informe QA con encabezado Iteración y descarta la guía de entrega', async t => {
  const cardId = id(10);
  const report = '## **QA – Iteración 8**\n\nSHA-256 OK.\n**E2.1.3 NO OK:** la vista previa rechaza el rollo largo.';
  const guide = '```text\nQA Manual — Iteración 8\nVerificar la observación anterior.\n```';
  const reader = await mockReader(t, url => url.pathname.includes('/lists/')
    ? json([card(cardId, { name: '25404 - Etiquetas', labels: [{ id: id(111), name: 'v189' }] })])
    : json([move(cardId, 50, qa, lane), comment(cardId, 49, report), move(cardId, 47, lane, qa),
      comment(cardId, 46, guide), create(cardId, 41, lane)]));
  const [result] = (await reader.scan()).cards;
  assert.equal(result.kind, 'qa-correction');
  assert.equal(result.entryActionId, id(50));
  assert.equal(result.pendingQaCommentId, id(49));
  assert.equal(result.qaEvidence, report);
});

test('keeps the latest inconclusive QA result active without calling it a verified failure', async t => {
  const cardId = id(10);
  const retest = 'QA7.1 - Proveedor sync v2 - Alejo (0.5 hs)\n\n' +
    'Reintento de pruebas de reparación de integridad. Sin resultados completos\n\n_Autor portal: Alejo_';
  const reader = await mockReader(t, url => url.pathname.includes('/lists/')
    ? json([card(cardId, { name: '25694 - Proveedor sync v2' })])
    : json([move(cardId, 44, qa, lane), comment(cardId, 43, retest),
      comment(cardId, 42, 'QA7 - El envío falla.'), move(cardId, 41, lane, qa), create(cardId, 40, lane)]));
  const [result] = (await reader.scan()).cards;
  assert.equal(result.kind, 'qa-diagnostic');
  assert.equal(result.pendingQaCommentId, id(43));
  assert.equal(result.qaEvidence, retest);
  assert.match(result.qaDiagnosticReason, /sin resultados completos/u);
});

test('keeps at most two earlier substantive reports for diagnosis without private URLs or bearer values', async t => {
  const diagnostic = id(10), correction = id(11);
  const selected = 'QA7.1 - Reintento\n\nNo hubo resultados. Sin resultados completos.';
  const prior = 'QA7 - Reparación\n\nSe ejecutaron los casos de integridad con el mismo JAR.';
  const older = 'QA6 - Integridad\n\nRevisión de conflictos de compras.\n' +
    '[detalle](https://example.invalid/v?access=synthetic-private)\n' +
    'Authorization: Bearer abc.placeholder-456\nTexto ' + 'á'.repeat(8_000);
  const history = new Map([
    [diagnostic, [move(diagnostic, 57, qa, lane), comment(diagnostic, 56, selected),
      comment(diagnostic, 55, '```text\nQA Manual — Iteración 3\nGuía para retest.\n```'),
      comment(diagnostic, 54, 'QA8\n\nReferencia WORKFLOW QA-EVIDENCIA:25694:' + id(40)),
      comment(diagnostic, 53, 'QA7.1\n\n_Autor portal: Alejo_'), comment(diagnostic, 52, prior),
      comment(diagnostic, 51, prior), comment(diagnostic, 50, older),
      comment(diagnostic, 49, 'QA5\n\nPasaron los casos de configuración.'),
      move(diagnostic, 48, lane, qa), create(diagnostic, 47, lane)]],
    [correction, [move(correction, 57, qa, lane), comment(correction, 56, 'QA2\nEl envío falla.'),
      comment(correction, 50, 'QA1\nLa reparación alcanzó el 100%.'),
      move(correction, 48, lane, qa), create(correction, 47, lane)]],
  ]);
  const reader = await mockReader(t, url => url.pathname.includes('/lists/')
    ? json([...history.keys()].map(cardId => card(cardId, { name: '25694 - Proveedor sync v2' })))
    : json(history.get(url.pathname.split('/')[3])));
  const [investigate, fix] = (await reader.scan()).cards;

  assert.equal(investigate.pendingQaCommentId, id(56));
  assert.deepEqual(investigate.qaHistory.map(({ id }) => id), [id(50), id(52)]);
  assert.deepEqual(investigate.qaHistory.map(({ at }) => at), history.get(diagnostic)
    .filter(action => [id(50), id(52)].includes(action.id)).reverse().map(action => action.date));
  assert.equal(investigate.qaHistory[1].evidence, prior);
  assert.match(investigate.qaHistory[0].evidence, /conflictos de compras/);
  assert.doesNotMatch(JSON.stringify(investigate.qaHistory), /https?:\/\/|synthetic-private|abc\.placeholder-456|\uFFFD/u);
  assert.ok(investigate.qaHistory.every(({ evidence }) => Buffer.byteLength(evidence) <= 6144));
  assert.equal(fix.kind, 'qa-correction');
  assert.equal(fix.qaHistory, undefined);
});

test('observes concrete comments without headings only from the author of the verified QA return', async t => {
  const verified = id(10), outside = id(11), otherAuthor = id(12), unverifiedOrigin = id(13), formal = id(14);
  const resultWithEnvironment = id(15);
  const author = id(20), other = id(21), sha = 'd'.repeat(64);
  const concrete = `PC6: el JAR que ejecuté tiene SHA-256 ${sha}. Quedaron cinco diferencias después de reparar.`;
  const measured = 'PC6: después del retest quedaron cinco diferencias sin aplicar.';
  const owned = (row, member = author) => ({ ...row, idMemberCreator: member });
  const history = (cardId, { outsideCycle, differentAuthor, noSource, withFormal, result = concrete } = {}) => [
    owned(comment(cardId, 49, concrete)),
    owned(move(cardId, 48, qa, lane)),
    owned(comment(cardId, 47, '[PC6: quedaron diferencias](https://example.invalid/resultado)')),
    owned(comment(cardId, 46, `Confirmar datos actualizados. ${concrete}\nReferencia WORKFLOW: QA-EVIDENCIA:25694:${id(33)}`)),
    owned(comment(cardId, 45, 'PC6. Sin novedades.')),
    owned(comment(cardId, 44, `> ${concrete}`)),
    ...(!outsideCycle ? [owned(comment(cardId, 43, result), differentAuthor ? other : author)] : []),
    ...(withFormal ? [owned(comment(cardId, 42, 'QA8.1\nLa reparación falló.'))] : []),
    noSource ? create(cardId, 41, qa) : owned(move(cardId, 41, lane, qa), other),
    ...(!noSource ? [owned(comment(cardId, 40, concrete)), create(cardId, 39, lane)] : []),
  ];
  const histories = new Map([[verified, history(verified)], [outside, history(outside, { outsideCycle: true })],
    [otherAuthor, history(otherAuthor, { differentAuthor: true })], [unverifiedOrigin, history(unverifiedOrigin, { noSource: true })],
    [formal, history(formal, { withFormal: true })], [resultWithEnvironment, history(resultWithEnvironment, { result: measured })]]);
  const reader = await mockReader(t, url => url.pathname.includes('/lists/')
    ? json([...histories.keys()].map(cardId => card(cardId, { name: '25694 - Proveedor sync v2' })))
    : json(histories.get(url.pathname.split('/')[3])));
  const [located, ...others] = (await reader.scan()).cards;
  assert.equal(located.kind, 'qa-diagnostic');
  assert.equal(located.pendingQaCommentId, id(43));
  assert.equal(located.pendingQaCommentAt, '2026-12-11T12:15:43.000Z');
  assert.equal(located.qaEvidence, concrete);
  assert.match(located.qaDiagnosticReason, /evidencia de QA/i);
  assert.equal(located.qaPdfAttachmentId, undefined);
  for (const observation of others.slice(0, 3)) {
    assert.equal(observation.kind, 'qa-diagnostic');
    assert.equal(observation.pendingQaCommentId, null);
    assert.equal(observation.qaEvidence, null);
  }
  assert.equal(others[3].kind, 'qa-correction');
  assert.equal(others[3].pendingQaCommentId, id(42));
  assert.equal(others[4].kind, 'qa-diagnostic');
  assert.equal(others[4].qaEvidence, measured);
});
