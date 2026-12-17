import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { createPortalPublisher } from '../../src/WorkflowApp.Runner/live-portal-publish.mjs';
import { lanePlacement } from '../../src/WorkflowApp.Runner/live-qa.mjs';

const id = char => char.repeat(24);
const baseCommit = 'a'.repeat(40);
const commit = 'b'.repeat(40);
const noveltyTitle = 'Ajuste del informe';
const remote = 'https://github.com/darioravello89/xportal.git';
const url = 'https://github.com/darioravello89/xportal/actions/runs/42';
const sourceListId = id('3');
const qaListId = id('4');
const qaListName = 'LISTO PARA QA (TANO/ALEJO)';

function fixture(stateDir) {
  const checkout = resolve('portal-fixture');
  const card = { cardId: id('1'), ticket: 25824, entryActionId: id('5'), pendingQaCommentId: id('6'),
    branch: 'master', source: 'portal', kind: 'qa-correction', labels: [{ name: 'BUG' }, { name: '189-LTS' }] };
  const guide = 'QA Manual\n\nRepetir el caso fallido.\n\nNovedades para verificar\n' + noveltyTitle;
  const scope = { checkout, branch: 'master', baseCommit, commit, noveltyTitle, qaManual: guide, card };
  const config = { checkout, repository: 'darioravello89/xportal', remote, boardId: id('2'), sourceListId, qaListId,
    qaListName, ghExecutable: resolve('test-gh'), observerRoot: resolve('test-observer'),
    publicUrl: 'https://xgestion.xsoft-sistemas.com/', stateDir };
  const baseline = { points: 2, preparationHours: '0.10', estimatedHours: '0.30', scenarios: [{
    id: 'E1.1', requirement: 'Generar informe', preconditions: 'Empresa de prueba',
    data: 'Venta de prueba', actions: 'Exportar', expected: 'Total correcto', hours: '0.20',
  }] };
  const state = { allowed: true, pushRemote: baseCommit, clean: true, remoteCard: {
    id: card.cardId, boardId: config.boardId, listId: config.sourceListId, closed: false,
    entryActionId: card.entryActionId, qaReturnId: card.pendingQaCommentId, comments: [{ id: id('7'), text: 'Anterior' }],
  }, context: { qa: { id: 148, ticketId: 25824, cardId: card.cardId, revision: 0, baseline, currentPlan: baseline },
    complete: true, comments: [{ iteration: 1, deliveryKey: 'older', trelloStatus: 'SINCRONIZADO', trelloCommentId: id('7') }] },
  lane: [{ id: id('8'), branch: 'release/189-lts', priorityKind: 'bugfix', pos: 100 },
    { id: id('9'), branch: 'release/190', priorityKind: 'bugfix', pos: 300 }], writes: [],
  run: { databaseId: 42, headSha: commit, headBranch: 'master', event: 'push', status: 'completed',
    conclusion: 'success', url }, active: { sha: commit, version: '1.0.2290', entries: [
    { titulo: noveltyTitle, version: '1.0.2290', fecha: '2026-12-11' },
  ] } };
  const provider = {
    inspectCard: async () => structuredClone(state.remoteCard),
    inspectQa: async () => structuredClone(state.context),
    inspectLane: async () => ({ id: qaListId, name: qaListName, boardId: config.boardId, closed: false,
      cards: structuredClone(state.lane) }),
    async publish({ deliveryKey, qaManual }) {
      state.writes.push('guide');
      const iteration = state.context.comments.reduce((latest, row) => Math.max(row.iteration, latest), 0) + 1;
      const digest = createHash('sha256').update(JSON.stringify(deliveryKey)).digest('hex').slice(0, 32);
      const content = '\x60\x60\x60text\n' + qaManual.replace(/^QA Manual\n/, `QA Manual — Iteración ${iteration}\n`) +
        `\n\nReferencia: XSOFT-QA:${card.cardId}:ENTREGA:${digest}\n\x60\x60\x60`;
      state.context.comments.push({ iteration, trelloCommentId: id('d'), deliveryKey, content, trelloStatus: 'SINCRONIZADO' });
      state.remoteCard.comments.push({ id: id('d'), text: content, date: '2026-12-11T21:00:00Z' });
      throw Error('Lost POST response after application');
    },
    async move({ cardId, listId, position, moved }) {
      state.writes.push(moved ? 'order' : 'move');
      assert.equal(listId, config.qaListId);
      state.remoteCard.listId = listId;
      state.remoteCard.qaMove = { id: id('f'), date: '2026-12-11T21:00:02Z' };
      state.lane = state.lane.filter(row => row.id !== cardId).concat(
        { id: cardId, branch: 'release/189-lts', priorityKind: 'bugfix', pos: position });
      throw Error('Lost PUT response after application');
    },
    async publishBaseline({ cardId, baseline }) {
      state.writes.push('baseline');
      const content = '\x60\x60\x60text\nMatriz\n\nReferencia: XSOFT-QA:' + cardId + ':BASE\n\x60\x60\x60';
      state.context = { qa: { id: 149, ticketId: card.ticket, cardId, revision: 0, baseline, currentPlan: baseline },
        comments: [{ iteration: 0, deliveryKey: 'baseline', content, trelloStatus: 'SINCRONIZADO',
          trelloCommentId: id('c') }], complete: true };
      state.remoteCard.comments.push({ id: id('c'), text: content });
      throw Error('Lost baseline response after application');
    },
  };
  const git = async (root, args) => {
    assert.equal(root, checkout);
    switch (args[0]) {
      case 'remote': return remote;
      case 'ls-remote': return state.pushRemote + '\trefs/heads/master';
      case 'rev-parse': return args[1] === '--show-toplevel' ? checkout : '.git';
      case 'branch': return 'master';
      case 'rev-list': return commit + ' ' + baseCommit;
      case 'status': return state.clean ? '' : ' M ajeno.php';
      case 'push':
        assert.deepEqual(args, ['push', '--no-follow-tags', 'origin', commit + ':refs/heads/master']);
        state.writes.push('push');
        state.pushRemote = commit;
        throw Error('Lost push response after application');
      default: throw Error(args.join(' '));
    }
  };
  const publisher = createPortalPublisher({ ...config, verifyAuthority: () => state.allowed }, {
    provider, git, runs: () => state.run ? [state.run] : [], observeActive: () => state.active, healthy: () => true,
  });
  return { publisher, provider, scope, state, baseline };
}

test('push exact master reconciles a lost response and rejects stale checkout or admission', async () => {
  const { publisher, state, scope } = fixture();
  assert.equal((await publisher.observePush(scope)).state, 'absent');
  state.clean = false;
  assert.equal((await publisher.applyPush(scope)).reason, 'checkout-portal-cambio');
  state.clean = true;
  state.remoteCard.entryActionId = id('e');
  assert.equal((await publisher.applyPush(scope)).reason, 'autoridad-portal-no-verificada');
  state.remoteCard.entryActionId = scope.card.entryActionId;
  assert.equal((await publisher.applyPush(scope)).state, 'applied');
  assert.equal((await publisher.applyPush(scope)).state, 'applied');
  assert.deepEqual(state.writes, ['push']);
});

test('requires successful automatic push workflow and exact active SHA with novelty before QA', async () => {
  const { publisher, state, scope } = fixture();
  state.run.status = 'in_progress';
  assert.equal((await publisher.observeDeploy(scope)).reason, 'deploy-portal-pendiente');
  state.run.status = 'completed';
  state.active.sha = scope.baseCommit;
  assert.equal((await publisher.observeDeploy(scope)).reason, 'release-activo-portal-no-verificado');
  state.active.sha = scope.commit;
  state.run.event = 'workflow_dispatch';
  assert.equal((await publisher.observeDeploy(scope)).reason, 'deploy-portal-no-verificado');
  state.run.event = 'push';
  assert.equal((await publisher.observeDeploy(scope)).receipt.version, '1.0.2290');
  assert.deepEqual(state.writes, []);
});

test('retains the base, verifies exact fenced guide, and reconciles priority movement', async () => {
  const { publisher, state, scope } = fixture();
  const deploy = (await publisher.observeDeploy(scope)).receipt;
  assert.equal((await publisher.observeQaMove(scope, deploy)).reason, 'guia-portal-no-verificada');
  const guide = await publisher.applyQaComment(scope, deploy);
  assert.equal(guide.receipt.iteration, 2);
  assert.equal((await publisher.applyQaComment(scope, deploy)).receipt.commentId, guide.receipt.commentId);
  assert.equal((await publisher.applyQaMove(scope, deploy)).receipt.listId, qaListId);
  assert.equal((await publisher.applyQaMove(scope, deploy)).receipt.position, 1);
  assert.equal(state.lane.find(row => row.id === scope.card.cardId).pos, 200);
  assert.deepEqual(state.writes, ['guide', 'move']);
});

test('verifies the original move after another card has entered QA', async () => {
  const { publisher, state, scope } = fixture();
  const deploy = (await publisher.observeDeploy(scope)).receipt;
  await publisher.applyQaComment(scope, deploy);
  await publisher.applyQaMove(scope, deploy);
  state.lane.push({ id: id('c'), branch: 'release/189-lts', priorityKind: 'bugfix', pos: 250 });
  assert.equal((await publisher.observeQaMove(scope, deploy)).receipt.moveId, id('f'));
  assert.deepEqual(state.writes, ['guide', 'move']);
});

test('an existing QA card without a priority leaves room for an XPortal improvement', async () => {
  const lane = { id: qaListId, name: qaListName, boardId: id('2'), closed: false, cards: [
    { id: id('8'), branch: 'release/189-lts', priorityKind: null, pos: 100 },
    { id: id('9'), branch: 'release/190', priorityKind: 'internal', pos: 300 },
  ] };
  const result = lanePlacement(lane, { product: 'portal', boardId: lane.boardId, qaListName, qaListId,
    cardId: id('1'), priorityBranch: 'release/189', priorityKind: 'client' });
  assert.equal(result.state, 'absent');
  assert.equal(result.position, 200);
});

test('a later first-iteration call creates the approved matrix only once, then publishes the release guide', async () => {
  const { publisher, state, scope, baseline } = fixture();
  scope.card.kind = 'first-iteration';
  scope.card.pendingQaCommentId = null;
  scope.qaBaseline = { ...baseline, preparationHours: 0.1, estimatedHours: 0.3,
    scenarios: [{ ...baseline.scenarios[0], group: { id: 'E1', title: '  Informe  ' }, hours: 0.2 }] };
  state.context = { qa: null, cardId: scope.card.cardId, comments: [], complete: false };
  state.remoteCard.qaReturnId = null;
  const deploy = (await publisher.observeDeploy(scope)).receipt;
  assert.equal((await publisher.applyQaComment(scope, deploy)).receipt.iteration, 1);
  assert.deepEqual(state.context.qa.baseline.scenarios[0].group, { id: 'E1', title: 'Informe' });
  assert.equal(state.context.qa.baseline.estimatedHours, '0.30');
  assert.equal((await publisher.applyQaComment(scope, deploy)).receipt.iteration, 1);
  assert.deepEqual(state.writes, ['baseline', 'guide']);
});

test('resolves the first managed matrix for a legacy XPortal return without changing the return identity', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-portal-qa-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const { publisher, state, scope, baseline } = fixture(stateDir);
  scope.qaBaseline = baseline;
  state.remoteCard.comments = [{ id: scope.card.pendingQaCommentId, text: 'QA1 — Caso E1 fallido' }];
  state.context = { qa:null, cardId:scope.card.cardId, complete:false, comments:[],
    candidates: [{ ID_Ticket: scope.card.ticket, ID_Trello: scope.card.cardId }] };
  assert.equal((await publisher.applyPush(scope)).state, 'applied');
  const deployment = (await publisher.observeDeploy(scope)).receipt;
  assert.equal((await publisher.applyQaMove(scope, deployment)).state, 'unknown');
  const guide = await publisher.applyQaComment(scope, deployment);
  assert.equal(guide.state, 'applied');
  assert.equal(guide.receipt.iteration, 1);
  assert.ok(guide.receipt.deliveryKey.endsWith('qa-' + scope.card.pendingQaCommentId));
  assert.equal((await publisher.applyQaMove(scope, deployment)).state, 'applied');
  assert.deepEqual(state.writes, ['push', 'baseline', 'guide', 'move']);
});

test('rejects inconsistent identifiers, group titles and an oversized QA matrix before push', async () => {
  const { publisher, state, scope, baseline } = fixture();
  scope.card.kind = 'first-iteration';
  scope.card.pendingQaCommentId = null;
  state.context = { qa: null, cardId: scope.card.cardId, comments: [], complete: false };
  state.remoteCard.qaReturnId = null;
  const row = baseline.scenarios[0];
  const big = Object.fromEntries(['requirement', 'preconditions', 'data', 'actions', 'expected']
    .map(field => [field, 'a'.repeat(2_000)]));
  const variants = [
    [{ ...row, group: { id: 'R1', title: 'Informe' } }],
    [{ ...row, group: { id: 'E2', title: 'Informe' } }],
    [{ ...row, title: 'a'.repeat(201) }],
    [{ ...row, group: { id: 'E1', title: 'Informe' } }, { ...row, id: 'E1', group: undefined }],
    [{ ...row, group: { id: 'E1', title: 'Informe' } },
      { ...row, id: 'E1.2', group: { id: 'E1', title: 'Otra sección' } }],
    [{ ...row, ...big }, { ...row, ...big, id: 'E1.2' }],
  ];
  for (const scenarios of variants) {
    scope.qaBaseline = { ...baseline, scenarios, estimatedHours: scenarios.length === 2 ? '0.50' : '0.30' };
    assert.equal((await publisher.applyPush(scope)).reason, 'definicion-qa-portal-no-verificada');
  }
  assert.deepEqual(state.writes, []);
});

test('reconciles an uncertain stored guide by managed sync without another POST', async () => {
  const { publisher, provider, state, scope } = fixture();
  const deploy = (await publisher.observeDeploy(scope)).receipt;
  await publisher.applyQaComment(scope, deploy);
  state.context.complete = false;
  const published = state.context.comments.at(-1);
  published.trelloStatus = 'INCIERTO';
  provider.sync = async qaId => {
    assert.equal(qaId, 148);
    state.writes.push('sync');
    published.trelloStatus = 'SINCRONIZADO';
    state.context.complete = true;
  };
  assert.equal((await publisher.applyQaComment(scope, deploy)).receipt.iteration, 2);
  assert.deepEqual(state.writes, ['guide', 'sync']);
});
