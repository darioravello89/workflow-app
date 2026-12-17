import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { runRecovery, withRecoveryLease } from '../../src/WorkflowApp.Runner/recovery.mjs';

const kinds = ['jar-seal', 'jar-drive', 'jar-ftps', 'qa-comment', 'qa-move', 'installer-seal', 'installer-drive', 'installer-ftps'];
const scope = { cycleId: 'cycle-0001', cardId: 'a'.repeat(24), commit: 'b'.repeat(40), branch: 'release/189-lts' };
const plan = { captureId: 'fixture', scope, operations: kinds.map(kind =>
  ({ id: `${scope.cycleId}:${scope.cardId}:${scope.commit}:${kind}`, kind, evidenceStatus: kind === kinds.at(-1) ? 'uncertain' : 'verified-local' })) };
const advanceCycle = ({ state, event }) => {
  if (event.type === 'delivered') state.active.phase = 'post-qa-installer';
  if (event.type === 'installer-published') return { state: { ...state, active: null }, completedCycle: { phase: 'delivered' } };
  return { state };
};

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'workflow-app-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const receipts = new Map(plan.operations.slice(0, -1).map(op => [op.id, { operationId: op.id, digest: 'a'.repeat(64) }]));
  const applied = [];
  const provider = {
    observe(op) { return receipts.has(op.id) ? { state: 'applied', receipt: receipts.get(op.id) } : { state: 'absent' }; },
    apply(op) { applied.push(op.kind); receipts.set(op.id, { operationId: op.id, digest: 'b'.repeat(64) }); },
  };
  return { receipts, applied, provider, args: { plan, advanceCycle, provider, lockPath: join(root, 'lock.sqlite'), journalPath: join(root, 'run.sqlite') } };
}

test('reconciles an interrupted receipt without repeating QA or a verified destination', async t => {
  const { args, provider, applied } = await fixture(t);
  const apply = provider.apply;
  const observe = provider.observe;
  let lostResponse = false;
  let lostReadback = false;
  provider.apply = op => { apply(op); lostResponse = true; throw new Error('connection lost'); };
  provider.observe = op => {
    if (lostResponse && !lostReadback && op.kind === kinds.at(-1)) { lostReadback = true; return { state: 'unknown' }; }
    return observe(op);
  };
  assert.equal((await runRecovery(args)).outcome, 'waiting');
  assert.equal((await runRecovery(args)).phase, 'delivered');
  assert.deepEqual(applied, ['installer-ftps']);
});

test('absence of a previously verified comment blocks later writes', async t => {
  const { args, receipts, applied } = await fixture(t);
  receipts.delete(plan.operations.find(op => op.kind === 'qa-comment').id);
  const result = await runRecovery(args);
  assert.equal(result.waitingFor, 'qa-comment');
  assert.equal(result.reason, 'verified-effect-not-found');
  assert.deepEqual(applied, []);
});

test('rejects a second live owner and releases the lock when a run exits', async t => {
  const { args } = await fixture(t);
  await withRecoveryLease(args.lockPath, async () => {
    await assert.rejects(() => runRecovery(args), { code: 'RECOVERY_BUSY' });
  });
  assert.equal((await runRecovery(args)).outcome, 'completed');
});

test('refuses to initialize a database that belongs to something else', async t => {
  const { args, applied } = await fixture(t);
  const foreign = new DatabaseSync(args.journalPath);
  foreign.exec('CREATE TABLE external_data (value TEXT)');
  foreign.close();
  await assert.rejects(() => runRecovery(args), /no corresponde al diario/);
  const read = new DatabaseSync(args.journalPath, { readOnly: true });
  try {
    assert.deepEqual(read.prepare('SELECT name FROM sqlite_schema').all().map(row => row.name), ['external_data']);
    assert.equal(read.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
  } finally { read.close(); }
  assert.deepEqual(applied, []);
});
