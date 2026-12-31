import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { withLiveExecutor } from '../../src/WorkflowApp.Runner/live-executor.mjs';
import { openLiveJournal, workerId } from '../../src/WorkflowApp.Runner/live-journal.mjs';
import { createReceiptProvider } from '../../src/WorkflowApp.Runner/live-release.mjs';
import { advanceLiveDelivery } from '../../src/WorkflowApp.Runner/live-delivery.mjs';

const card = (digit, branch = 'lts') => ({ cardId: digit.repeat(24), entryActionId: ('0' + digit).repeat(12),
  entryAt: '2026-12-11T12:00:00Z', kind: 'qa-correction', branch });
const scan = (...cards) => ({ cards, observedAt: '2026-12-11T12:01:00Z' });
const result = { phase: 'prepared', reason: null, next: 'Verificar la entrega.', receipt: { id: 'fixture' } };
const jobKey = card => `${card.cardId}:${card.entryActionId}`;
const criticalLabelId = 'a'.repeat(24);
const pauseLabelId = 'b'.repeat(24);
const pauseLabel = { id: pauseLabelId, name: 'Pausa Workflow' };

test('reconoce una reserva escrita con otra forma de la misma ruta sin frenar otro worktree', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-resource-path-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const owner = { ...card('1'), ticket: 26023 };
  const waiting = card('2');
  const independent = card('3', 'latest');
  const checkout = join(stateDir, 'lts');
  const alias = process.platform === 'win32' ? checkout.replaceAll('\\', '/') : checkout + sep + '.';
  const journal = openLiveJournal(join(stateDir, 'jobs.sqlite'));
  journal.observe(scan(owner));
  journal.transitions(jobKey(owner), { phase: 'prepared', resource: alias }, owner.entryAt);
  journal.close();
  const launched = [];

  await withLiveExecutor({
    stateDir, routes: { lts: { checkout }, latest: { checkout: join(stateDir, 'latest') } },
    trello: { scan: async () => scan(owner, waiting, independent) }, verifyAuthority: async () => true,
    worker: { async prepare({ card, route }) { launched.push(card.cardId); return { checkout: route.checkout }; },
      async run() { return result; } },
    async action({ tick, read }) {
      await tick();
      await tick();
      const record = read().find(job => job.id === jobKey(waiting));
      assert.equal(record.phase, 'waiting');
      assert.match(record.reason, /reservado por la tarjeta #26023/);
    },
  });

  assert.deepEqual(launched, [independent.cardId]);
});

test('muestra la rama elegida pendiente de validación y permite que otra tarjeta avance', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-manual-validation-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const branch = 'release/189-lts';
  const checkout = join(stateDir, 'development');
  const pendingValidation = { reason: 'Falta el segundo puesto de QA.', next: 'Probar desde PC9 y el segundo puesto.' };
  const awaiting = { ...card('1', branch), kind: 'first-iteration', source: 'xgestion', pendingValidation };
  const independent = { ...card('2', branch), kind: 'first-iteration', source: 'xgestion' };
  const started = [];
  let publications = 0;

  await withLiveExecutor({
    stateDir, routes: { [branch]: { checkout } }, trello: { scan: async () => scan(awaiting, independent) },
    verifyAuthority: async () => true,
    releases: [{ matches: job => job.id === jobKey(awaiting), async step() { publications++; return result; } }],
    worker: { async prepare({ card: selected }) { started.push(selected.cardId); return { checkout }; },
      async run() { return result; } },
    async action({ tick, read }) {
      await tick();
      await tick();
      assert.equal(read().find(job => job.id === jobKey(awaiting)).card.branch, branch);
    },
  });

  const { cards } = JSON.parse(await readFile(join(stateDir, 'status.json'), 'utf8'));
  const shown = cards.find(value => value.cardId === awaiting.cardId);
  assert.equal(shown.phase, 'waiting');
  assert.equal(shown.reason, pendingValidation.reason);
  assert.equal(shown.next, pendingValidation.next);
  assert.deepEqual(started, [independent.cardId]);
  assert.equal(publications, 0);
});

for (const unsealed of [false, true]) test(unsealed
  ? 'una entrega cerrada libera el intento incierto sólo cuando se verifica que terminó sin archivos'
  : 'una entrega cerrada por el operador libera la reserva histórica tras cotejar el checkout', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-completed-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const branch = 'release/189';
  const qaCommentId = 'e'.repeat(24);
  const owner = { ...card('1', branch), source: 'xgestion', pendingQaCommentId: qaCommentId, name: '25694 - Integridad' };
  const next = { ...card('2', branch), source: 'xgestion' };
  const checkout = join(stateDir, 'development');
  const commit = 'a'.repeat(40);
  const scope = { cardId: owner.cardId, entryActionId: owner.entryActionId, branch, commit, qaCommentId,
    owner: 'manual-qa', qaListId: 'd'.repeat(24), targets: { 'jar-drive': 'drive', 'jar-ftps': 'ftps' } };
  const published = { commit, sha256: 'a'.repeat(64), sizeBytes: 200, branch };
  let qaVerified = false;
  const provider = {
    async observe(step) {
      const checked = { ...published };
      if (step.endsWith('-drive') || step.endsWith('-ftps')) {
        checked.destination = scope.targets[step];
        checked.readBackVerified = true;
      }
      if (step.startsWith('qa-')) {
        if (!qaVerified) return { state: 'unknown' };
        Object.assign(checked, { cardId: owner.cardId, entryActionId: owner.entryActionId,
          commentId: qaCommentId, listId: scope.qaListId, position: 1 });
      }
      return { state: 'applied', receipt: checked };
    },
  };
  const register = () => advanceLiveDelivery({ stateDir, scope, provider });
  const journal = openLiveJournal(join(stateDir, 'jobs.sqlite'));
  journal.observe(scan(unsealed ? { ...owner, pendingQaCommentId: null } : owner));
  const prepared = { cardId: owner.cardId, entryActionId: owner.entryActionId, pendingQaCommentId: qaCommentId,
    branch, checkout, jobId: workerId(jobKey(owner), 0), head: unsealed ? commit : 'b'.repeat(40), pin: 'c'.repeat(64) };
  journal.transitions(jobKey(owner), { phase: unsealed ? 'uncertain' : 'prepared', resource: checkout, prepared,
    receipt: unsealed ? null : { pin: prepared.pin, files: [{ path: 'fix.java', change: ' M', sha256: 'd'.repeat(64) }] } }, owner.entryAt);
  journal.close();

  let canReconcile = false;
  const archivedPreparation = { archive: join(stateDir, 'archived-work'), deliveredCommit: commit };
  let checks = 0;
  const launched = [];
  await withLiveExecutor({
    stateDir, routes: { [branch]: { checkout } }, trello: { scan: async () => scan(next) },
    verifyAuthority: async () => true,
    worker: {
      async verifyCompletedDelivery(job, proof) {
        assert.equal(job.id, jobKey(owner));
        assert.equal(proof.commit, commit);
        assert.equal(proof.commentId, qaCommentId);
        checks++;
        return canReconcile ? (unsealed ? true : archivedPreparation) : false;
      },
      async prepare({ card: value }) { launched.push(value.cardId); return { checkout }; },
      async run() { return result; },
    },
    async action({ tick, read }) {
      await register();
      await tick();
      assert.equal(checks, 0);
      assert.equal(read().find(job => job.id === jobKey(owner)).resource, checkout);
      qaVerified = true;
      assert.equal((await register()).complete, true);
      await tick();
      assert.equal(checks, 1);
      assert.equal(read().find(job => job.id === jobKey(owner)).resource, checkout);
      assert.deepEqual(launched, []);
      canReconcile = true;
      await tick();
      await tick();
      const prior = read().find(job => job.id === jobKey(owner));
      assert.equal(prior.phase, 'delivered');
      assert.equal(prior.resource, null);
      assert.equal(prior.receipt.xgestionDelivery.commit, commit);
      assert.deepEqual(prior.receipt.archivedPreparation, unsealed ? undefined : archivedPreparation);
      assert.deepEqual(launched, [next.cardId]);
    },
  });
});

test('archiva la guía de un retest ya fuera de Desarrollo y libera el checkout siguiente', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-exited-guide-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const branch = 'release/189';
  const previous = { ...card('1', branch), source: 'xgestion', pendingQaCommentId: null };
  const next = { ...card('2', branch), source: 'xgestion' };
  const checkout = join(stateDir, 'development');
  const prepared = { cardId: previous.cardId, entryActionId: previous.entryActionId,
    pendingQaCommentId: 'e'.repeat(24), branch, checkout, pin: 'c'.repeat(64), head: 'b'.repeat(40) };
  const receipt = { pin: prepared.pin, files: [{ path: 'docs/qa-25694-qa11.md', change: '??', sha256: 'd'.repeat(64) }] };
  const journal = openLiveJournal(join(stateDir, 'jobs.sqlite'));
  journal.observe(scan(previous));
  journal.transitions(jobKey(previous), { phase: 'prepared', resource: checkout, prepared, receipt }, previous.entryAt);
  journal.close();
  const proof = { pin: prepared.pin, path: join(stateDir, 'archived.md') };
  const launched = [];
  let canArchive = false;
  await withLiveExecutor({
    stateDir, routes: { [branch]: { checkout } }, trello: { scan: async () => scan(next) },
    verifyAuthority: async () => true,
    async archiveExitedGuide({ job, authorize }) {
      assert.equal(job.id, jobKey(previous));
      assert.equal(await authorize(), true);
      return canArchive ? proof : null;
    },
    worker: { async prepare({ card }) { launched.push(card.cardId); return { checkout }; },
      async run() { return result; } },
    async action({ tick, read }) {
      await tick();
      assert.equal(read().find(job => job.id === jobKey(previous)).resource, checkout);
      assert.deepEqual(launched, []);
      canArchive = true;
      await tick();
      await tick();
      const old = read().find(job => job.id === jobKey(previous));
      assert.equal(old.resource, null);
      assert.deepEqual(old.receipt.archivedPreparation, proof);
      assert.deepEqual(old.receipt.files, receipt.files);
      assert.deepEqual(launched, [next.cardId]);
    },
  });
});

test('libera el checkout de un correctivo parcial que salió de Desarrollo sólo después de resguardarlo', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-exited-partial-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const branch = 'release/189-lts';
  const qaReturnId = 'e'.repeat(24);
  const previous = { ...card('1', branch), source: 'xgestion', pendingQaCommentId: qaReturnId };
  const next = { ...card('2', branch), source: 'xgestion' };
  const checkout = join(stateDir, 'development');
  const prepared = { cardId: previous.cardId, entryActionId: previous.entryActionId,
    pendingQaCommentId: qaReturnId, checkout, branch, readOnly: false,
    repository: 'darioravello89/xgestion2', pin: 'a'.repeat(64), head: 'b'.repeat(40) };
  const receipt = { pin: prepared.pin, partial: true,
    files: [{ path: 'test/ImportesTest.java', change: ' M', sha256: 'c'.repeat(64) }] };
  const journal = openLiveJournal(join(stateDir, 'jobs.sqlite'));
  journal.observe(scan(previous));
  journal.transitions(jobKey(previous), { phase: 'blocked', resource: checkout, prepared, receipt }, previous.entryAt);
  journal.close();

  let archived = false;
  const launched = [];
  const proof = { archive: join(stateDir, 'archive'), pin: prepared.pin };
  await withLiveExecutor({
    stateDir, routes: { [branch]: { checkout } }, trello: { scan: async () => scan(next) },
    verifyAuthority: async () => true,
    worker: {
      async archiveExitedPartial(job, authorize) {
        assert.equal(job.id, jobKey(previous));
        assert.equal(await authorize(), true);
        return archived ? proof : null;
      },
      async prepare({ card }) { launched.push(card.cardId); return { checkout }; },
      async run() { return result; },
    },
    async action({ tick, read }) {
      await tick();
      assert.equal(read().find(job => job.id === jobKey(previous)).resource, checkout);
      assert.deepEqual(launched, []);
      archived = true;
      await tick();
      await tick();
      const old = read().find(job => job.id === jobKey(previous));
      assert.equal(old.resource, null);
      assert.equal(old.phase, 'blocked');
      assert.deepEqual(old.receipt.archivedPreparation, proof);
      assert.deepEqual(launched, [next.cardId]);
    },
  });
});

test('un retest bloqueado sólo por evidencia conserva su motivo y libera el checkout si quedó una guía', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-blocked-guide-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const branch = 'release/189';
  const previous = { ...card('1', branch), source: 'xgestion', pendingQaCommentId: 'e'.repeat(24), qaEvidence: 'original' };
  const next = { ...card('2', branch), source: 'xgestion' };
  const checkout = join(stateDir, 'development');
  const prepared = { cardId: previous.cardId, entryActionId: previous.entryActionId,
    pendingQaCommentId: previous.pendingQaCommentId, branch, checkout, pin: 'c'.repeat(64), head: 'b'.repeat(40),
    evidenceSha256: createHash('sha256').update(JSON.stringify(previous.qaEvidence)).digest('hex') };
  const receipt = { pin: prepared.pin, partial: true,
    files: [{ path: 'docs/qa/25694-qa12-laboratorio.md', change: '??', sha256: 'd'.repeat(64) }] };
  const reason = 'Falta repetir el caso en el ERP.';
  const journal = openLiveJournal(join(stateDir, 'jobs.sqlite'));
  journal.observe(scan(previous));
  journal.transitions(jobKey(previous), { phase: 'blocked', reason, resource: checkout, prepared, receipt }, previous.entryAt);
  journal.close();
  const proof = { pin: prepared.pin, files: receipt.files, archive: join(stateDir, 'archived'),
    cardId: previous.cardId, entryActionId: previous.entryActionId, qaReturnId: previous.pendingQaCommentId };
  const launched = [];
  let evidence = previous.qaEvidence;
  await withLiveExecutor({
    stateDir, routes: { [branch]: { checkout } }, trello: { scan: async () => scan({ ...previous, qaEvidence: evidence }, next) },
    verifyAuthority: async () => true,
    async archiveBlockedGuide({ job, authorize }) {
      assert.equal(job.phase, 'blocked');
      assert.equal(await authorize(), true);
      return proof;
    },
    worker: { async prepare({ card }) { launched.push(card.cardId); return { checkout }; },
      async run() { return result; } },
    async action({ tick, read }) {
      await tick();
      await tick();
      const old = read().find(job => job.id === jobKey(previous));
      assert.equal(old.phase, 'blocked');
      assert.equal(old.reason, reason);
      assert.equal(old.resource, null);
      assert.deepEqual(old.receipt.archivedPreparation, proof);
      assert.deepEqual(launched, [next.cardId]);
      evidence = 'repetición funcional adjunta';
      await tick();
      const reopened = read().find(job => job.id === jobKey(previous));
      assert.ok(['queued', 'waiting'].includes(reopened.phase));
      assert.equal(reopened.prepared, null);
      assert.deepEqual(launched, [next.cardId]);
    },
  });
});

test('un ingreso con una entrega en curso conserva su avance mientras otro checkout despacha', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-existing-delivery-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const owner = { ...card('1', 'release/189'), source: 'xgestion', pendingQaCommentId: 'e'.repeat(24) };
  const independent = { ...card('2', 'release/190'), source: 'xgestion' };
  const scope = { cardId: owner.cardId, entryActionId: owner.entryActionId, branch: owner.branch,
    commit: 'a'.repeat(40), qaCommentId: owner.pendingQaCommentId, owner: 'manual-qa', qaListId: 'd'.repeat(24),
    targets: { 'jar-drive': 'drive', 'jar-ftps': 'ftps' } };
  await advanceLiveDelivery({ stateDir, scope, provider: { observe: async () => ({ state: 'unknown' }) } });
  const launched = [];
  await withLiveExecutor({ stateDir, verifyAuthority: async () => true,
    routes: { [owner.branch]: { checkout: join(stateDir, '189') }, [independent.branch]: { checkout: join(stateDir, '190') } },
    trello: { scan: async () => scan(owner, independent) },
    worker: { prepare: async ({ route }) => route, async run({ card }) { launched.push(card.cardId); return result; } },
    async action({ tick, read }) {
      await tick();
      assert.match(read().find(job => job.id === jobKey(owner)).reason, /entrega registrada/);
    },
  });
  assert.deepEqual(launched, [independent.cardId]);
});

test('muestra la espera de un correctivo resguardado aunque antes faltara su plan de entrega', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-parked-progress-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const parked = { ...card('1', 'release/189-lts'), source: 'xgestion' };
  const path = join(stateDir, 'jobs.sqlite');
  const journal = openLiveJournal(path);
  journal.observe(scan(parked));
  journal.transitions(jobKey(parked), { phase: 'prepared', receipt: { files: [{}] } }, parked.entryAt);
  journal.close();
  await withLiveExecutor({ stateDir, routes: {}, verifyAuthority: async () => true,
    trello: { scan: async () => scan(parked) }, worker: {},
    async action({ tick }) {
      await tick();
      const blocked = JSON.parse(await readFile(join(stateDir, 'status.json'), 'utf8')).cards[0];
      assert.equal(blocked.phase, 'delivery-blocked');
      const recovery = openLiveJournal(path);
      recovery.transitions(jobKey(parked), { phase: 'delivery-checking', resource: null, reason: null,
        next: 'Esperar el cierre de la publicación previa.', receipt: { parkedCandidate: { patchSha256: 'a'.repeat(64) } } }, parked.entryAt);
      recovery.close();
      await tick();
      const status = JSON.parse(await readFile(join(stateDir, 'status.json'), 'utf8')).cards[0];
      assert.equal(status.phase, 'delivery-checking');
      assert.equal(status.reason, null);
      assert.equal(status.next, 'Esperar el cierre de la publicación previa.');

      const compiling = openLiveJournal(path);
      compiling.transitions(jobKey(parked), { phase: 'delivery-building', next: 'Generar el FAT JAR compartido.' }, parked.entryAt);
      compiling.close();
      await tick();
      const current = JSON.parse(await readFile(join(stateDir, 'status.json'), 'utf8')).cards[0];
      assert.equal(current.phase, 'delivery-building');
      assert.equal(current.reason, null);
      assert.equal(current.next, 'Generar el FAT JAR compartido.');
    },
  });
});

for (const operation of ['preparación', 'conciliación']) {
  test(`un worktree avanza mientras otro demora su ${operation}`, async t => {
    const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-independent-'));
    t.after(() => rm(stateDir, { recursive: true, force: true }));
    const owner = card('1'), sameBranch = card('2'), otherBranch = card('3', 'latest');
    const checkout = join(stateDir, 'lts');
    const gate = Promise.withResolvers();
    const independentStarted = Promise.withResolvers();
    let lane = scan(owner, sameBranch, otherBranch);
    let slowChecks = 0;
    const launched = [];
    if (operation === 'conciliación') {
      const journal = openLiveJournal(join(stateDir, 'jobs.sqlite'));
      journal.observe(scan(owner));
      journal.transitions(jobKey(owner), { phase: 'uncertain', resource: checkout, attempts: 1 }, owner.entryAt);
      journal.close();
    }

    await withLiveExecutor({
      stateDir, routes: { lts: { checkout }, latest: { checkout: join(stateDir, 'latest') } },
      trello: { scan: async () => lane }, verifyAuthority: async () => true,
      worker: {
        async inspect() { slowChecks++; await gate.promise; return { state: 'running' }; },
        async prepare({ card, route }) {
          if (card.cardId === owner.cardId) { slowChecks++; await gate.promise; }
          return { checkout: route.checkout };
        },
        async run({ card }) {
          launched.push(card.cardId);
          if (card.cardId === otherBranch.cardId) independentStarted.resolve();
          return result;
        },
      },
      async action({ tick, read }) {
        const pass = tick();
        try {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Otro worktree quedó detenido antes del despacho o del heartbeat.')), 2_000);
            Promise.all([independentStarted.promise, pass]).then(resolve, reject).finally(() => clearTimeout(timer));
          });
          assert.equal(read().find(job => job.id === jobKey(sameBranch)).phase, 'waiting');
          const status = JSON.parse(await readFile(join(stateDir, 'status.json'), 'utf8'));
          assert.match(status.cards.find(card => card.cardId === sameBranch.cardId).reason, /reservado/);
          lane = scan(sameBranch, otherBranch);
          await tick();
          assert.equal(slowChecks, 1);
          assert.equal(read().find(job => job.id === jobKey(sameBranch)).phase, 'waiting');
        } finally {
          gate.resolve();
          await pass;
        }
      },
    });
    assert.deepEqual(launched, [otherBranch.cardId]);
  });
}

test('registra una entrega sin plan en el diario sin duplicar el bloqueo al reiniciar', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-missing-delivery-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const owner = { ...card('1'), source: 'xgestion', name: '25694 - Integridad' };
  const checkout = join(stateDir, 'lts');
  const journalPath = join(stateDir, 'jobs.sqlite');
  const journal = openLiveJournal(journalPath);
  journal.observe(scan(owner));
  journal.transitions(jobKey(owner), { phase: 'prepared', resource: checkout, reason: 'Pruebas focales aprobadas.',
    receipt: { files: [{ path: 'fix.java' }] } }, owner.entryAt);
  journal.close();
  const options = { stateDir, routes: { lts: { checkout } }, worker: {}, verifyAuthority: async () => true,
    trello: { scan: async () => scan(owner) }, action: async ({ tick }) => { await tick(); await tick(); } };
  await withLiveExecutor(options);
  await withLiveExecutor(options);
  const db = new DatabaseSync(journalPath, { readOnly: true });
  try {
    const events = db.prepare("SELECT reason FROM transitions WHERE job_id=? AND phase='delivery-blocked'").all(jobKey(owner));
    assert.equal(events.length, 1);
    assert.match(events[0].reason, /plan de entrega/);
    const saved = db.prepare('SELECT phase, resource, reason FROM jobs WHERE id=?').get(jobKey(owner));
    assert.deepEqual([saved.phase, saved.resource, saved.reason], ['prepared', checkout, 'Pruebas focales aprobadas.']);
  } finally { db.close(); }
});

test('releases a closed read-only proposal reservation without resubmitting or re-running the proposal', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-closed-proposal-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const checkout = join(stateDir, 'lts');
  const first = { ...card('1'), kind: 'first-iteration', requirement: 'Agrupación de opciones.' };
  const second = card('2');
  const prepared = { cardId: first.cardId, entryActionId: first.entryActionId, checkout,
    branch: first.branch, readOnly: true, pendingQaCommentId: null,
    evidenceSha256: createHash('sha256').update(JSON.stringify(first.requirement)).digest('hex') };
  const journal = openLiveJournal(join(stateDir, 'jobs.sqlite'));
  journal.observe(scan(first, second));
  journal.transitions(jobKey(first), { phase: 'uncertain', resource: checkout, prepared, attempts: 1 }, first.entryAt);
  journal.close();

  const runs = [];
  let inspections = 0;
  await withLiveExecutor({
    stateDir, routes: { lts: { checkout } }, verifyAuthority: async () => true,
    trello: { scan: async () => scan(first, second) },
    worker: { async inspect() { return { state: ++inspections === 1 ? 'closed-read-only' : 'unknown' }; },
      async prepare() { return { checkout }; },
      async run({ card }) { runs.push(card.cardId); return result; } },
    approvals: { async check() { assert.fail('An uncertain proposal must not send an approval.'); } },
    async action({ tick, read }) {
      await tick();
      const parked = read().find(job => job.id === jobKey(first));
      assert.deepEqual([parked.phase, parked.resource, parked.receipt, parked.attempts], ['uncertain', null, null, 1]);
      assert.match(parked.reason, /liberó el checkout/);
      await tick();
      const later = read().find(job => job.id === jobKey(first));
      assert.deepEqual([later.phase, later.resource, later.receipt, later.attempts], ['uncertain', null, null, 1]);
      assert.deepEqual(runs, [second.cardId]);
    },
  });
});

test('dispatches urgent admissions first, then exact BUG labels and then the usual FIFO', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-priority-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const checkout = join(stateDir, 'lts');
  const oldest = { ...card('1'), labels: [{ id: 'c'.repeat(24), name: 'BUG' }] };
  const bugA = { ...card('2'), labels: [{ id: criticalLabelId, name: 'Defect' }] };
  const bugB = { ...card('3'), labels: [{ id: criticalLabelId, name: 'BUG' }] };
  const urgent = { ...card('4'), entryAt: '2026-12-11T12:00:30Z' };
  const ordinary = { ...card('5'), entryAt: '2026-12-11T12:00:15Z' };
  const starts = [];
  await withLiveExecutor({
    stateDir, routes: { lts: { checkout } }, verifyAuthority: async () => true,
    trello: { scan: async () => scan(ordinary, urgent, bugB, bugA, oldest) },
    queuePolicy: { criticalLabelId, pauseLabelId, urgentEntries: new Set([jobKey(urgent)]) },
    worker: { prepare: async () => ({ checkout }),
      async run({ card }) { starts.push(card.cardId); return { phase: 'approval_wait' }; } },
    action: async ({ tick }) => { for (let pass = 0; pass < 5; pass++) await tick(); },
  });
  assert.deepEqual(starts, [urgent, bugA, bugB, oldest, ordinary].map(card => card.cardId));
});

test('pauses only the exact Trello label, preserves underlying queue state and resumes on removal', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-pause-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const checkout = join(stateDir, 'lts');
  const first = { ...card('1'), labels: [pauseLabel] };
  const separate = { ...card('2'), labels: [{ id: 'c'.repeat(24), name: pauseLabel.name }] };
  let lane = scan(first, separate);
  const starts = [];
  const options = {
    stateDir, routes: { lts: { checkout } }, trello: { scan: async () => lane }, verifyAuthority: async () => true,
    queuePolicy: { pauseLabelId },
    worker: { prepare: async () => ({ checkout }),
      async run({ card }) { starts.push(card.cardId); return { phase: 'approval_wait' }; } },
  };
  await withLiveExecutor({ ...options, action: async ({ tick, read }) => {
    await tick();
    const paused = read().find(job => job.id === jobKey(first));
    assert.deepEqual([paused.phase, paused.resource, paused.receipt, paused.attempts], ['queued', null, null, 0]);
  } });
  const displayed = JSON.parse(await readFile(join(stateDir, 'status.json'), 'utf8')).cards[0];
  assert.equal(displayed.phase, 'paused');
  assert.equal(displayed.responsible, 'Operador');
  assert.deepEqual(starts, [separate.cardId]);
  lane = scan({ ...first, labels: [] }, separate);
  await withLiveExecutor({ ...options, action: ({ tick }) => tick() });
  assert.deepEqual(starts, [separate.cardId, first.cardId]);
});

test('does not start an approved write if the exact pause label appeared during its preparation', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-approved-paused-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const first = { ...card('1'), kind: 'first-iteration' };
  const checkout = join(stateDir, 'lts');
  const approval = { id: 'approved', decision: 'approve' };
  const finishedPreparation = Promise.withResolvers();
  const preparing = Promise.withResolvers();
  const journal = openLiveJournal(join(stateDir, 'jobs.sqlite'));
  journal.observe(scan(first));
  journal.transitions(jobKey(first), { phase: 'approval_approved', receipt: { approval },
    prepared: { branch: first.branch, pin: 'approved-proposal' } }, first.entryAt);
  journal.close();
  let lane = scan(first);
  let queries = 0;
  let runs = 0;
  await withLiveExecutor({
    stateDir, queuePolicy: { pauseLabelId },
    trello: { scan: async () => lane }, verifyAuthority: async () => true,
    routes: { lts: { checkout, branch: first.branch } },
    approvals: { async check() {
      queries++;
      return { phase: 'approval_approved', approval, approvedDefinition: { branch: first.branch } };
    } },
    worker: {
      async prepare() { preparing.resolve(); await finishedPreparation.promise; return { checkout }; },
      async run() { runs++; return result; },
    },
    action: async ({ tick }) => {
      try {
        await tick();
        await preparing.promise;
        lane = scan({ ...first, labels: [pauseLabel] });
        await tick();
      } finally { finishedPreparation.resolve(); }
      await tick();
    },
  });
  assert.deepEqual([queries, runs], [1, 0]);
  const db = openLiveJournal(join(stateDir, 'jobs.sqlite'));
  try {
    const job = db.get(jobKey(first));
    assert.deepEqual([job.phase, job.resource, job.attempts, job.receipt.approval],
      ['approval_approved', null, 0, approval]);
  } finally { db.close(); }
});

test('preserves an active release and its reservation while paused, then resumes the same receipt', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-release-paused-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const first = { ...card('1'), name: '25872 - Reserva vigente' };
  const second = { ...card('2'), labels: [{ id: criticalLabelId, name: 'BUG' }] };
  const checkout = join(stateDir, 'lts');
  const receipt = { pin: 'prepared', files: ['fix.java'] };
  const pausedFirst = { ...first, labels: [pauseLabel] };
  const journal = openLiveJournal(join(stateDir, 'jobs.sqlite'));
  journal.observe(scan(first, second));
  journal.transitions(jobKey(first), { phase: 'prepared', resource: checkout, receipt }, first.entryAt);
  journal.close();
  const finishPoll = Promise.withResolvers();
  const polled = Promise.withResolvers();
  let lane = scan(first, second);
  let checks = 0;
  const starts = [];
  await withLiveExecutor({
    stateDir, queuePolicy: { pauseLabelId, criticalLabelId },
    trello: { scan: async () => lane }, verifyAuthority: async () => true, routes: { lts: { checkout } },
    releases: [{ matches: job => job.id === jobKey(first),
      async step(job) {
        assert.deepEqual(job.receipt, receipt);
        if (++checks === 1) {
          polled.resolve();
          await finishPoll.promise;
          return { phase: 'delivery-blocked', reason: 'Falta verificar el destino.' };
        }
        return { phase: 'delivered', next: 'QA debe verificar la entrega.', xgestionDelivery: { commit: 'verified' } };
      } }],
    worker: { prepare: async () => ({ checkout }), async run({ card }) { starts.push(card.cardId); return result; } },
    action: async ({ tick, read }) => {
      const status = async () => JSON.parse(await readFile(join(stateDir, 'status.json'), 'utf8')).cards;
      try {
        await tick();
        await polled.promise;
        lane = scan(pausedFirst, second);
        await tick();
        const [active, waiting] = await status();
        assert.equal(active.phase, 'delivery-checking');
        assert.match(active.reason, /Pausa solicitada/);
        assert.match(waiting.reason, /25872/);
      } finally { finishPoll.resolve(); }
      await tick();
      await tick();
      const [paused] = await status();
      assert.equal(paused.phase, 'paused');
      assert.match(paused.reason, /reserva/);
      assert.equal(checks, 1);
      assert.equal(read().find(job => job.id === jobKey(first)).resource, checkout);
      assert.deepEqual(starts, []);
      lane = scan(first, second);
      await tick();
      await tick();
      assert.equal(checks, 2);
      assert.deepEqual(starts, [second.cardId]);
    },
  });
});

test('defers new adoption, Backend recovery, and mobile review on paused cards', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-paused-adapters-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const adopting = { ...card('1'), labels: [pauseLabel], name: '25870 - Adopción' };
  const awaiting = { ...card('2', 'normal'), labels: [pauseLabel] };
  const review = { ...card('3', 'portal'), labels: [pauseLabel] };
  const competitor = { ...card('4'), labels: [{ id: criticalLabelId }] };
  const checkout = join(stateDir, 'lts'), other = join(stateDir, 'normal');
  const receipt = { pin: 'earlier', files: ['fix.java'] };
  const journal = openLiveJournal(join(stateDir, 'jobs.sqlite'));
  journal.observe(scan(adopting, awaiting, review, competitor));
  journal.transitions(jobKey(awaiting), { phase: 'uncertain', resource: other, receipt }, awaiting.entryAt);
  journal.transitions(jobKey(review), { phase: 'prepared', receipt }, review.entryAt);
  journal.close();
  let lane = scan(adopting, awaiting, review, competitor);
  const calls = [];
  const options = {
    stateDir, trello: { scan: async () => lane }, verifyAuthority: async () => true,
    routes: { lts: { checkout } }, queuePolicy: { pauseLabelId, criticalLabelId },
    adoptions: [{ ...adopting, checkout }],
    inspectAdoption: async () => { calls.push('adoption'); return { state: 'waiting' }; },
    backendEvidenceResumes: [{ matches: job => job.id === jobKey(awaiting), async step() {
      calls.push('Backend'); return { phase: 'blocked' };
    } }],
    approvals: { hasPreparedDecision: () => true, hasVerifiedPreparedApproval: () => false,
      async check(job) {
        assert.equal(job.id, jobKey(review));
        calls.push('review');
        return { phase: 'approval_pending' };
      } },
    worker: { async prepare() { assert.fail('The incumbent adoption protects the shared checkout.'); } },
  };
  await withLiveExecutor({ ...options, action: async ({ tick, read }) => {
    await tick();
    assert.deepEqual(calls, []);
    assert.equal(read().find(job => job.id === jobKey(adopting)).phase, 'queued');
    const parked = read().find(job => job.id === jobKey(awaiting));
    assert.deepEqual([parked.phase, parked.resource, parked.receipt], ['uncertain', other, receipt]);
    assert.match(read().find(job => job.id === jobKey(competitor)).reason, /25870/);
    lane = scan(...[adopting, awaiting, review, competitor].map(card => ({ ...card, labels: [] })));
    await tick();
  } });
  assert.deepEqual(calls.sort(), ['Backend', 'adoption', 'review'].sort());
});

test('diagnoses a verified QA report and retries a closed clean attempt only after relevant evidence changes', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-diagnosis-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const checkout = join(stateDir, 'checkout');
  const report = { ...card('1'), kind: 'qa-diagnostic', pendingQaCommentId: '3'.repeat(24), qaEvidence: 'El retest sigue abierto.' };
  let current = report;
  const attempts = [];
  const receipts = new Map();
  const options = {
    stateDir, routes: { lts: { checkout } }, trello: { scan: async () => scan(current) }, verifyAuthority: async () => true,
    worker: {
      async prepare({ jobId, card: input }) {
        return { cardId: input.cardId, entryActionId: input.entryActionId, pendingQaCommentId: input.pendingQaCommentId,
          evidenceSha256: createHash('sha256').update(JSON.stringify(input.qaEvidence)).digest('hex'),
          qaDiagnostic: true, pin: jobId, checkout };
      },
      async run({ jobId, prepared, card: input }) {
        attempts.push(input.qaEvidence);
        const outcome = { phase: 'blocked', reason: 'Falta un resultado de QA.', next: 'Identificar la verificación pendiente.',
          receipt: { pin: prepared.pin, files: [], sessionId: jobId } };
        receipts.set(jobId, outcome);
        return outcome;
      },
      async inspect({ jobId }) { return { state: 'applied', result: receipts.get(jobId) }; },
    },
  };
  const tick = () => withLiveExecutor({ ...options, action: async ({ tick }) => { await tick(); } });
  await tick();
  await tick();
  await tick();
  assert.deepEqual(attempts, [report.qaEvidence]);
  current = { ...report, pendingQaCommentId: '4'.repeat(24), qaEvidence: 'QA adjuntó los resultados del caso pendiente.' };
  await tick();
  await tick();
  await tick();
  assert.deepEqual(attempts, [report.qaEvidence, current.qaEvidence]);
  const status = JSON.parse(await readFile(join(stateDir, 'status.json'), 'utf8'));
  assert.equal(status.cards[0].responsible, 'Desarrollo');
});

test('aplaza solamente el ingreso que espera una base de publicación vigente', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-deferred-preparation-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const awaiting = { ...card('1'), pendingQaCommentId: '3'.repeat(24), qaEvidence: 'Repetir el aviso.' };
  const independent = card('2', 'normal');
  const id = `${awaiting.cardId}:${awaiting.entryActionId}`;
  const preparationDeferrals = new Set([id]);
  const started = [];
  const options = { stateDir, preparationDeferrals, trello: { scan: async () => scan(awaiting, independent) },
    routes: { lts: { checkout: join(stateDir, 'lts') }, normal: { checkout: join(stateDir, 'normal') } },
    verifyAuthority: async () => true,
    worker: { prepare: async () => ({}), run: async ({ card }) => { started.push(card.cardId); return result; } },
    action: ({ tick }) => tick() };
  await withLiveExecutor(options);
  const status = JSON.parse(await readFile(join(stateDir, 'status.json'), 'utf8'));
  const deferred = status.cards.find(card => card.cardId === awaiting.cardId);
  assert.equal(deferred.phase, 'waiting');
  assert.match(deferred.next, /base de publicaci[oó]n/iu);
  assert.deepEqual(started, [independent.cardId]);
  preparationDeferrals.clear();
  await withLiveExecutor(options);
  assert.deepEqual(started, [independent.cardId, awaiting.cardId]);
});

test('waits for attributable evidence if a QA return has no report', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-no-qa-report-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await withLiveExecutor({ stateDir, routes: { lts: { checkout: 'checkout' } }, verifyAuthority: async () => true,
    trello: { scan: async () => scan({ ...card('1'), kind: 'qa-diagnostic' }) },
    worker: { prepare() { assert.fail('Do not launch without attributable evidence.'); } },
    action: async ({ tick }) => { await tick(); } });
  const status = JSON.parse(await readFile(join(stateDir, 'status.json'), 'utf8'));
  assert.equal(status.cards[0].phase, 'waiting');
  assert.equal(status.cards[0].responsible, 'QA');
  assert.match(status.cards[0].reason, /Falta un informe atribuible/);
});

test('reopens the same QA return once when its verified screenshot becomes available', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-qa-screenshot-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const checkout = join(stateDir, 'checkout');
  const report = { ...card('1'), pendingQaCommentId: '3'.repeat(24), qaEvidence: 'Repetir E1.3.' };
  const receipt = { pin: 'first', files: [], sessionId: 'same-execution' };
  const prepared = { ...report, checkout, pin: receipt.pin,
    evidenceSha256: createHash('sha256').update(JSON.stringify(report.qaEvidence)).digest('hex') };
  const journal = openLiveJournal(join(stateDir, 'jobs.sqlite'));
  journal.observe(scan(report));
  journal.transitions(`${report.cardId}:${report.entryActionId}`, { phase: 'blocked', attempts: 1, prepared, receipt }, report.entryAt);
  journal.close();
  let reportInTrello = report;
  const started = [];
  const reconciled = [];
  const tick = () => withLiveExecutor({ stateDir, trello: { scan: async () => scan(reportInTrello) },
    routes: { lts: { checkout } }, verifyAuthority: async () => true, worker: {
      async inspect({ releasedNoChanges }) { reconciled.push(releasedNoChanges); return { state: 'applied', result: { phase: 'blocked', receipt } }; },
      async prepare({ card }) { return { ...prepared, pin: 'second', qaImageAttachments: card.qaImageAttachments }; },
      async run({ card }) { started.push(card.qaImageAttachments); return result; },
    }, action: async ({ tick }) => { await tick(); } });
  await tick();
  assert.deepEqual(started, []);
  const qaImageAttachments = [{ id: '4'.repeat(24), commentId: report.pendingQaCommentId }];
  reportInTrello = { ...report, qaImageAttachments };
  await tick();
  await tick();
  assert.deepEqual(started, [qaImageAttachments]);
  assert.deepEqual(reconciled, [true]);
});

test('uses an updated first-iteration requirement after verifying the closed read-only attempt', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-fresh-requirement-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const checkout = join(stateDir, 'checkout');
  const first = { ...card('1'), kind: 'first-iteration', requirement: 'Falta el escenario de reproducción.' };
  const sha256 = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const prepared = { ...first, pendingQaCommentId: null, readOnly: true, checkout, pin: 'original',
    evidenceSha256: sha256(first.requirement) };
  const prior = { phase: 'blocked', receipt: { pin: prepared.pin, files: [], sessionId: 'verified' } };
  const id = `${first.cardId}:${first.entryActionId}`;
  const journal = openLiveJournal(join(stateDir, 'jobs.sqlite'));
  journal.observe(scan(first));
  journal.transitions(id, { ...prior, attempts: 1, prepared }, first.entryAt);
  journal.close();
  const attempts = [];
  let verified = false;
  const updated = { ...first, requirement: 'Reproducción: dos ventas en pesos y otra en dólares.' };
  const tick = () => withLiveExecutor({ stateDir, trello: { scan: async () => scan(updated) },
    routes: { lts: { checkout } }, verifyAuthority: async () => true, worker: {
      async inspect() { return verified ? { state: 'applied', result: prior } : { state: 'unknown' }; },
      async prepare({ card }) { return { ...prepared, evidenceSha256: sha256(card.requirement), pin: 'new' }; },
      async run({ card }) { attempts.push(card.requirement); return { phase: 'approval_wait' }; },
    }, action: async ({ tick }) => { await tick(); } });
  await tick();
  assert.deepEqual(attempts, []);
  verified = true;
  await tick();
  await tick();
  assert.deepEqual(attempts, [updated.requirement]);
});

test('holds a prepared visual correctivo for mobile review and delivers its existing files after approval', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-prepared-review-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const current = card('1');
  const { cardId, entryActionId } = current;
  const id = `${cardId}:${entryActionId}`;
  const files = [{ path: 'Dialog.java', sha256: 'a'.repeat(64) }];
  const pending = { id: 'review', revision: 1, state: 'pending' };
  const approved = { ...pending, state: 'answered', decision: 'approve' };
  const journal = openLiveJournal(join(stateDir, 'jobs.sqlite'));
  journal.observe(scan(current));
  journal.transitions(id, { phase: 'prepared', resource: join(stateDir, 'checkout'),
    prepared: { pin: 'prepared' }, receipt: { pin: 'prepared', files } }, current.entryAt);
  journal.close();
  let answer = pending;
  const applications = [];
  const options = { stateDir, trello: { scan: async () => scan(current) }, verifyAuthority: async () => true,
    worker: { run() { assert.fail('Prepared files cannot be regenerated after visual review.'); } },
    approvals: {
      hasPreparedDecision: () => true,
      hasVerifiedPreparedApproval: job => job.receipt.approval?.decision === 'approve',
      async check() { return { phase: answer === pending ? 'approval_pending' : 'approval_approved', approval: answer }; },
    },
    releases: [{ matches: () => true, async step(job) {
      applications.push(job.receipt);
      return { phase: 'delivered', xgestionDelivery: { commit: 'verified' } };
    } }],
  };
  await withLiveExecutor({ ...options, action: async ({ tick }) => { await tick(); await tick(); } });
  const status = JSON.parse(await readFile(join(stateDir, 'status.json'), 'utf8'));
  assert.equal(status.cards[0].phase, 'approval_pending');
  assert.equal(applications.length, 0);
  answer = approved;
  await withLiveExecutor({ ...options, action: async ({ tick }) => { await tick(); } });
  assert.equal(applications.length, 0);
  await withLiveExecutor({ ...options, action: async ({ tick }) => { await tick(); } });
  assert.deepEqual(applications, [{ pin: 'prepared', files, approval: approved }]);
});

test('reprepares a stale blocked initial proposal only after verifying its closed read-only receipt', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-stale-proposal-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const checkout = join(stateDir, 'checkout');
  const first = { ...card('1'), kind: 'first-iteration', requirement: 'Alinear los totales.' };
  const updated = { ...first, requirement: 'Alinear los totales en ambas monedas.' };
  const digest = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const id = jobKey(first);
  const prepared = { ...first, readOnly: true, pendingQaCommentId: null, checkout,
    pin: 'original', evidenceSha256: digest(first.requirement) };
  const receipt = { pin: prepared.pin, files: [], sessionId: 'closed', proposal: { requiresVisualApproval: true } };
  const journal = openLiveJournal(join(stateDir, 'jobs.sqlite'));
  journal.observe(scan(first));
  journal.transitions(id, { phase: 'approval_blocked', attempts: 1, resource: null, prepared, receipt }, first.entryAt);
  journal.close();
  let verified = false;
  let checks = 0;
  const preparedInputs = [];
  const tick = () => withLiveExecutor({
    stateDir, routes: { lts: { checkout } }, trello: { scan: async () => scan(updated) },
    verifyAuthority: async () => true,
    worker: {
      async inspect(input) {
        assert.equal(input.releasedNoChanges, true);
        assert.equal(input.prepared.pin, prepared.pin);
        checks++;
        return verified ? { state: 'applied', result: { phase: 'approval_wait', receipt } } : { state: 'unknown' };
      },
      async prepare({ card }) {
        preparedInputs.push(card.requirement);
        return { ...prepared, pin: 'new', evidenceSha256: digest(card.requirement) };
      },
      async run() { return { phase: 'approval_wait' }; },
    },
    action: async ({ tick }) => { await tick(); },
  });
  await tick();
  assert.equal(checks, 1);
  assert.deepEqual(preparedInputs, []);
  verified = true;
  await tick();
  await tick();
  assert.deepEqual(preparedInputs, [updated.requirement]);
});

test('adopts the exact existing return while dispatching only independent checkouts', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-live-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const first = { ...card('1'), name: '25781 - Entrega anterior' };
  const shared = card('2'), independent = card('3', 'latest');
  const launched = [];
  let adoptedState = 'waiting';
  let fresh = true;
  const options = {
    stateDir,
    routes: { lts: { checkout: 'checkout-a' }, latest: { checkout: 'checkout-b' } },
    adoptions: [{ ...first, checkout: 'checkout-a' }],
    inspectAdoption: async () => ({ state: adoptedState }),
    verifyAuthority: async () => true,
    trello: { async scan() {
      if (!fresh) throw new Error('temporary');
      return scan(first, shared, independent);
    } },
    worker: {
      prepare: async ({ route }) => ({ checkout: route.checkout }),
      async run({ card: current }) { launched.push(current.cardId); return result; },
      inspect: async () => ({ state: 'applied', result }),
    },
  };
  await withLiveExecutor({ ...options, action: async ({ tick, read }) => {
    await tick();
    assert.deepEqual(launched, [independent.cardId]);
    assert.equal(read()[0].phase, 'adopting');
    assert.equal(read()[1].phase, 'waiting');
    assert.match(read()[1].reason, /tarjeta #25781/);
    assert.match(read()[1].next, /automáticamente/);
  } });
  adoptedState = 'verified';
  fresh = false;
  await withLiveExecutor({ ...options, action: async ({ tick, read }) => {
    await tick();
    assert.deepEqual(launched, [independent.cardId]);
    assert.equal(read()[0].phase, 'prepared');
    assert.equal(read()[2].phase, 'prepared');
    assert.equal(read().filter(x => x.inLane).length, 3);
    const status = JSON.parse(await readFile(join(stateDir, 'status.json'), 'utf8'));
    assert.match(status.boardWarning, /cola anterior/);
    assert.equal(status.publicationAuthorized, false);
  } });
});

test('refuses simultaneous execution and verifies exclusion before writing a checkout', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-live-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const active = card('1');
  const options = { stateDir, trello: { scan: async () => scan(active) },
    routes: { lts: { checkout: 'checkout-a' } }, verifyAuthority: async () => false,
    worker: { prepare() { assert.fail('Another executor has authority.'); } } };
  await withLiveExecutor({ ...options, action: async ({ tick, read }) => {
    await assert.rejects(withLiveExecutor({ ...options, action() { assert.fail('Duplicate runner.'); } }),
      { code: 'RECOVERY_BUSY' });
    await tick();
    assert.equal(read()[0].phase, 'queued');
  } });
});

test('automatically submits a prepared proposal from the current admission and preserves its verified receipt on restart', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-proposal-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const current = { ...card('1'), kind: 'first-iteration' };
  const historical = { ...card('2'), kind: 'first-iteration' };
  const proposal = { flow: 'Mostrar el aviso en el diálogo existente.' };
  const approvalSummary = 'Mejorar el texto del aviso.';
  const approval = { id: 'approval-fixture', revision: 1, state: 'pending' };
  const journal = openLiveJournal(join(stateDir, 'jobs.sqlite'));
  journal.observe(scan(current, historical));
  for (const job of journal.all()) journal.transitions(job.id, { phase: 'approval_wait', reason: approvalSummary,
    receipt: { proposal } }, current.entryAt);
  journal.close();
  let permitted = false;
  let available = true;
  const calls = [];
  const options = {
    stateDir, trello: { scan: async () => scan(current) }, worker: {},
    verifyAuthority: async () => permitted,
    approvals: { async check(job) {
      calls.push(job.card.entryActionId);
      assert.equal(job.receipt.approvalSummary, approvalSummary);
      if (!available) {
        assert.deepEqual(job.receipt.approval, approval);
        throw new Error('Backend fuera de línea');
      }
      assert.equal(job.phase, 'approval_sending');
      return { phase: 'approval_pending', reason: null, next: 'Responder en la bandeja del teléfono.', approval };
    } },
    action: async ({ tick }) => tick(),
  };
  await withLiveExecutor(options);
  assert.deepEqual(calls, []);
  permitted = true;
  await withLiveExecutor(options);
  const read = () => {
    const reader = openLiveJournal(join(stateDir, 'jobs.sqlite'));
    try { return reader.all(); } finally { reader.close(); }
  };
  let [active, outOfLane] = read();
  assert.equal(active.phase, 'approval_pending');
  assert.deepEqual(active.receipt, { proposal, approvalSummary, approval });
  assert.equal(outOfLane.phase, 'approval_wait');
  assert.deepEqual(calls, [current.entryActionId]);

  available = false;
  await withLiveExecutor(options);
  [active] = read();
  assert.equal(active.phase, 'approval_blocked');
  assert.deepEqual(active.receipt, { proposal, approvalSummary, approval });
  assert.deepEqual(calls, [current.entryActionId, current.entryActionId]);
});

test('starts local development once from the current approved revision', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-approved-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const current = { ...card('1'), kind: 'first-iteration' };
  const checkout = join(stateDir, 'sources');
  const proposalPrepared = { readOnly: true, pin: 'read-only-fixture', branch: current.branch };
  const approval = { id: 'approval-fixture', revision: 1, state: 'answered', decision: 'approve' };
  const approvedDefinition = { approval, question: { revision: 1 }, branch: current.branch };
  const journal = openLiveJournal(join(stateDir, 'jobs.sqlite'));
  journal.observe(scan(current));
  journal.transitions(journal.all()[0].id, {
    phase: 'approval_approved', attempts: 1, prepared: proposalPrepared, receipt: { approval },
  }, current.entryAt);
  journal.close();
  let fresh = false;
  let started = 0;
  const options = {
    stateDir, trello: { scan: async () => scan(current) }, verifyAuthority: async () => true,
    routes: { lts: { checkout, branch: 'lts' } },
    approvals: { async check() {
      return { phase: 'approval_approved', approval, ...(fresh && { approvedDefinition }) };
    } },
    worker: {
      async prepare(input) {
        assert.deepEqual(input.approvedDefinition, approvedDefinition);
        return { checkout, approvedDefinition: input.approvedDefinition };
      },
      async run(input) {
        assert.deepEqual(input.approvedDefinition, approvedDefinition);
        started++;
        return result;
      },
    },
    action: async ({ tick }) => tick(),
  };
  await withLiveExecutor(options);
  assert.equal(started, 0);
  fresh = true;
  await withLiveExecutor(options);
  await withLiveExecutor(options);
  assert.equal(started, 1);
  const reader = openLiveJournal(join(stateDir, 'jobs.sqlite'));
  try {
    const [job] = reader.all();
    assert.equal(job.phase, 'prepared');
    assert.equal(job.attempts, 2);
    assert.deepEqual(job.receipt.approval, approval);
  } finally { reader.close(); }
});

test('conserva la aprobación y retoma pronto al publicarse los commits anteriores', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-approved-pending-push-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const branch = 'release/189-lts';
  const current = { ...card('1', branch), source: 'xgestion', kind: 'first-iteration' };
  const checkout = join(stateDir, 'sources');
  const approval = { id: 'approval-fixture', revision: 1, state: 'answered', decision: 'approve' };
  const approvedDefinition = { branch, approval };
  const journal = openLiveJournal(join(stateDir, 'jobs.sqlite'));
  journal.observe(scan(current));
  journal.transitions(jobKey(current), { phase: 'approval_approved', next: 'Aprobación registrada.', attempts: 20, receipt: { approval },
    prepared: { readOnly: true, pin: 'approved-proposal', branch } }, current.entryAt);
  journal.close();
  let instant = Date.parse('2026-12-11T12:01:00Z');
  let pushed = false;
  const checkedWaits = [];
  const launched = [];
  const options = {
    stateDir, trello: { scan: async () => scan(current) }, verifyAuthority: async () => true,
    routes: { [branch]: { checkout, branch } }, clock: () => new Date(instant).toISOString(),
    approvals: { async check(job) {
      checkedWaits.push(job.reason);
      return { phase: 'approval_approved', next: 'Aprobación registrada.', approval, approvedDefinition };
    } },
    worker: { async prepare() {
      if (!pushed) throw Object.assign(new Error(), { code: 'WORKER_BRANCH_AHEAD' });
      return { checkout, approvedDefinition };
    }, async run({ approvedDefinition }) { launched.push(approvedDefinition.approval); return result; } },
    action: ({ tick }) => tick(),
  };
  const read = () => {
    const db = openLiveJournal(join(stateDir, 'jobs.sqlite'));
    try { return db.get(jobKey(current)); } finally { db.close(); }
  };
  await withLiveExecutor(options);
  const waiting = read();
  assert.equal(waiting.phase, 'approval_approved');
  assert.match(waiting.reason, /commits locales pendientes de publicación/);
  assert.match(waiting.next, /retoma automáticamente/);
  assert.equal(Date.parse(waiting.retryAt) - instant, 30_000);
  assert.deepEqual(waiting.receipt.approval, approval);
  instant += 30_000;
  await withLiveExecutor(options);
  assert.equal(read().reason, waiting.reason);
  const db = new DatabaseSync(join(stateDir, 'jobs.sqlite'), { readOnly: true });
  try {
    const rows = db.prepare('select reason from transitions where job_id=? and phase=? order by id').all(jobKey(current), 'approval_approved');
    assert.deepEqual(rows.map(row => row.reason), [null, waiting.reason, waiting.reason]);
  } finally { db.close(); }
  pushed = true;
  instant += 30_000;
  await withLiveExecutor(options);
  assert.deepEqual(checkedWaits, [null, waiting.reason, waiting.reason]);
  assert.deepEqual(launched, [approval]);
  assert.equal(read().phase, 'prepared');
});

test('publishes a planned decision for a closed block without occupying its checkout', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-decision-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const current = card('1');
  const journal = openLiveJournal(join(stateDir, 'jobs.sqlite'));
  journal.observe(scan(current));
  journal.transitions(journal.all()[0].id, { phase: 'blocked', reason: 'Falta aprobar la vista.',
    receipt: { files: [] } }, current.entryAt);
  journal.close();
  const approval = { id: 'visual-review', revision: 1, state: 'pending' };
  await withLiveExecutor({
    stateDir, trello: { scan: async () => scan(current) }, verifyAuthority: async () => true,
    approvals: { hasDecision: () => true,
      check: async job => {
        assert.equal(job.resource, null);
        assert.equal(job.receipt.approvalSummary, 'Falta aprobar la vista.');
        return { phase: 'approval_pending', approval };
      } },
    worker: { prepare() { assert.fail('A pending decision must not start work.'); } },
    action: async ({ tick }) => tick(),
  });
  const reader = openLiveJournal(join(stateDir, 'jobs.sqlite'));
  try {
    assert.equal(reader.all()[0].phase, 'approval_pending');
    assert.deepEqual(reader.all()[0].receipt.approval, approval);
  } finally { reader.close(); }
});

test('drops an approved dispatch if the card leaves while its checkout is being prepared', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-approved-stale-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const active = { ...card('1'), kind: 'first-iteration' };
  const checkout = join(stateDir, 'sources');
  const approvedDefinition = { branch: active.branch };
  let inLane = true;
  let prepared;
  const preparing = new Promise(resolve => { prepared = resolve; });
  let resume;
  const ready = new Promise(resolve => { resume = resolve; });
  const journal = openLiveJournal(join(stateDir, 'jobs.sqlite'));
  journal.observe(scan(active));
  journal.transitions(journal.all()[0].id, {
    phase: 'approval_approved', prepared: { branch: active.branch, pin: 'proposal-fixture' },
  }, active.entryAt);
  journal.close();
  await withLiveExecutor({
    stateDir, trello: { scan: async () => inLane ? scan(active) : scan() }, verifyAuthority: async () => true,
    routes: { lts: { checkout, branch: active.branch } },
    approvals: { check: async () => ({ phase: 'approval_approved', approvedDefinition }) },
    worker: {
      async prepare() { prepared(); await ready; return { checkout, approvedDefinition }; },
      async run() { assert.fail('An out-of-lane card cannot start an approved write.'); },
    },
    action: async ({ tick }) => {
      await tick();
      await preparing;
      inLane = false;
      try { await tick(); } finally { resume(); }
    },
  });
  const reader = openLiveJournal(join(stateDir, 'jobs.sqlite'));
  try {
    assert.equal(reader.all()[0].inLane, false);
    assert.equal(reader.all()[0].attempts, 0);
    assert.equal(reader.all()[0].resource, null);
  } finally { reader.close(); }
});

test('rechecks an already-blocked worker before releasing the shared checkout', async t => {
  const receipt = { pin: 'a'.repeat(64), sessionId: '21f0a815-1ed1-4e2f-914e-a76cc084a972', files: [] };
  const blocked = { phase: 'blocked', reason: 'QA debe confirmar el resultado.', next: 'Confirmar el caso pendiente.', receipt };
  const applied = { state: 'applied', result: blocked };
  const cases = [
    { name: 'verified clean close', stored: receipt, observed: applied, release: true },
    { name: 'missing receipt', stored: null, observed: applied },
    { name: 'stored changes', stored: { ...receipt, files: ['fix.txt'] }, observed: applied },
    { name: 'dirty or uncertain checkout', stored: receipt, observed: { state: 'unknown' } },
    { name: 'active worker', stored: receipt, observed: { state: 'running' } },
    { name: 'different terminal receipt', stored: { ...receipt, sessionId: 'stale' }, observed: applied },
  ];
  for (const { name, stored, observed, release = false } of cases) {
    await t.test(name, async subtest => {
      const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-reservation-'));
      subtest.after(() => rm(stateDir, { recursive: true, force: true }));
      const first = card('1'), second = card('2');
      const checkout = join(stateDir, 'fixture-development');
      const journal = openLiveJournal(join(stateDir, 'jobs.sqlite'));
      journal.observe(scan(first));
      const [previous] = journal.all();
      const prepared = { ...first, checkout, pin: receipt.pin, jobId: workerId(previous.id, 1) };
      journal.transitions(previous.id, { ...blocked, resource: checkout, prepared, attempts: 1, receipt: stored }, first.entryAt);
      journal.close();

      const launched = [];
      const inspections = [];
      await withLiveExecutor({
        stateDir, routes: { lts: { checkout } }, verifyAuthority: async () => true,
        trello: { scan: async () => scan(second) },
        worker: {
          async inspect(input) { inspections.push(input); return observed; },
          prepare: async () => ({ checkout }),
          async run({ card: current }) { launched.push(current.cardId); return result; },
        },
        async action({ tick, read }) {
          await tick();
          if (release) await tick();
          const [closed, queued] = read();
          assert.equal(closed.inLane, false);
          assert.equal(closed.phase, 'blocked');
          assert.equal(closed.reason, blocked.reason);
          assert.deepEqual(closed.receipt, stored);
          assert.equal(closed.resource, release ? null : checkout);
          assert.deepEqual(launched, release ? [second.cardId] : []);
          assert.deepEqual(inspections, stored?.files.length === 0 ? [{ jobId: prepared.jobId, prepared }] : []);
          if (!release) {
            assert.equal(queued.phase, 'waiting');
            assert.match(queued.reason, /fuera de Desarrollo/);
          }
        },
      });
    });
  }
});

test('projects the first delivery check and frees only the matching development reservation after proof', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-live-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const first = card('1'), second = card('2');
  const checkout = join(stateDir, 'fixture-development');
  const commit = 'c'.repeat(40);
  const firstPoll = Promise.withResolvers();
  let checks = 0;
  let proof;
  const launched = [];
  const options = {
    stateDir, routes: { lts: { checkout } },
    adoptions: [{ ...first, checkout }],
    inspectAdoption: async () => ({ state: 'verified', commit }),
    verifyAuthority: async () => true,
    trello: { scan: async () => scan(first, second) },
    worker: {
      prepare: async () => ({ checkout }),
      run: async ({ card: current }) => { launched.push(current.cardId); return result; },
    },
    releases: [{ matches: job => job.card.cardId === first.cardId,
      async step() {
        if (++checks === 1) await firstPoll.promise;
        return { phase: 'delivery-building', reason: null, next: 'Esperar el JAR.', developmentRelease: proof };
      } }],
  };
  const status = async () => JSON.parse(await readFile(join(stateDir, 'status.json'), 'utf8')).cards;
  await withLiveExecutor({ ...options, action: async ({ tick, read }) => {
    try {
      await tick();
      await tick();
      const [firstStatus] = await status();
      assert.equal(firstStatus.phase, 'delivery-checking');
      assert.equal(firstStatus.reason, null);
      assert.deepEqual(launched, []);
      proof = { commit: 'a'.repeat(40), developmentRoot: checkout };
    } finally { firstPoll.resolve(); }
    await tick();
    assert.equal(read()[0].resource, checkout);
    proof = { commit, developmentRoot: join(stateDir, 'other-checkout') };
    await tick();
    assert.equal(read()[0].resource, checkout);
    proof = { commit, developmentRoot: checkout };
    await tick();
    await tick();
    assert.equal(read()[0].phase, 'prepared');
    assert.equal(read()[0].resource, null);
    assert.deepEqual(launched, [second.cardId]);
  } });
});

test('persiste la solicitud de evidencia de QA y despacha solamente la nueva devolución', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-qa-evidence-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const previous = { ...card('1'), pendingQaCommentId: '3'.repeat(24), qaEvidence: 'QA necesita diagnóstico.' };
  const priorId = `${previous.cardId}:${previous.entryActionId}`;
  const receipt = { pin: 'done', files: [], sessionId: 'done' };
  const journal = openLiveJournal(join(stateDir, 'jobs.sqlite'));
  journal.observe(scan(previous));
  journal.transitions(priorId, { phase: 'blocked', prepared: { pin: receipt.pin }, receipt }, previous.entryAt);
  journal.close();
  const readback = { commentId: '8'.repeat(24), moveId: '9'.repeat(24), qaListId: 'a'.repeat(24) };
  let lane = scan(previous);
  let checks = 0;
  const launched = [];
  const tick = () => withLiveExecutor({ stateDir, verifyAuthority: async () => true,
    trello: { scan: async () => lane }, routes: { lts: { checkout: join(stateDir, 'checkout') } },
    worker: { prepare: async () => ({}), run: async ({ card }) => { launched.push(card.entryActionId); return result; } },
    releases: [{ acceptsClosedPreparation: true, matches: job => job.id === priorId,
      async step() {
        checks++;
        return { phase: 'qa-evidence-requested', qaEvidenceRequest: readback, next: 'QA debe adjuntar la evidencia.' };
      } }],
    action: ({ tick }) => tick(),
  });
  await tick();
  lane = scan();
  await tick();
  const next = { ...previous, entryActionId: '2'.repeat(24), pendingQaCommentId: '4'.repeat(24), qaEvidence: 'QA devolvió la evidencia.' };
  lane = scan(next);
  await tick();
  const reopened = openLiveJournal(join(stateDir, 'jobs.sqlite'));
  try {
    assert.equal(reopened.get(priorId).phase, 'qa-evidence-requested');
    assert.deepEqual(reopened.get(priorId).receipt.qaEvidenceRequest, readback);
  } finally { reopened.close(); }
  assert.deepEqual(launched, [next.entryActionId]);
  assert.equal(checks, 1);
});

test('the imported worktree readback proves development release for this entry only', async t => {
  const privateDir = await mkdtemp(join(tmpdir(), 'workflow-app-release-'));
  t.after(() => rm(privateDir, { recursive: true, force: true }));
  const scope = { ...card('1', 'release/189-lts'), qaCommentId: 'f'.repeat(24),
    commit: 'e'.repeat(40), owner: 'fixture-189-lts' };
  const developmentRoot = join(privateDir, 'development');
  const repoRoot = join(privateDir, 'build');
  const receipt = join(privateDir, 'git', 'xsoft-build-worktrees', 'x', 'snapshot.json');
  const proof = { kind: 'xsoft-build-worktree-v1', repoId: 'xgestion', branch: scope.branch, owner: scope.owner,
    commit: scope.commit, developmentRoot, repoRoot, receipt, developmentCheckoutReleased: true,
    buildCheckoutReleased: false };
  const stage = { ...scope, buildRoot: repoRoot, developmentRoot, receipt };
  const provider = await createReceiptProvider(privateDir);
  await writeFile(join(privateDir, 'fat-stage.json'), JSON.stringify(stage));
  assert.equal(await provider.developmentRelease(scope), null);
  await writeFile(join(privateDir, 'build-verified-before.json'), JSON.stringify(proof));
  assert.deepEqual(await provider.developmentRelease(scope), { developmentRoot, commit: scope.commit });
  assert.equal(await provider.developmentRelease({ ...scope, entryActionId: '2'.repeat(24) }), null);
  assert.equal(await provider.developmentRelease({ ...scope, qaCommentId: '3'.repeat(24) }), null);
});
