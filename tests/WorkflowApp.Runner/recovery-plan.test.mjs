import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { importCapture } from '../../src/WorkflowApp.Runner/journal.mjs';
import { loadRecoveryPlan } from '../../src/WorkflowApp.Runner/recovery-plan.mjs';

const scope = { cycleId: 'cycle-a', cardId: 'b'.repeat(24), commit: 'c'.repeat(40) };
const branch = 'release/189-lts';
const steps = [
  'jar-seal', 'jar-drive', 'jar-ftps', 'qa-comment', 'qa-move',
  'installer-seal', 'installer-drive', 'installer-ftps',
];
const id = step => `${scope.cycleId}:${scope.cardId}:${scope.commit}:${step}`;
const sample = {
  id: 'snapshot-a',
  capturedAt: '2026-12-10T13:00:00.000Z',
  files: [{ name: 'setup-state.json', sha256: 'a'.repeat(64), bytes: 100 }],
};
const reservation = {
  kind: 'reservation',
  key: `${scope.cycleId}:${scope.cardId}:${branch}`,
  state: 'released-local',
  details: { ...scope, branch, sourceReserved: false, buildCheckoutReserved: false },
};
const proofs = steps.map(step => ({
  kind: 'delivery-proof',
  key: id(step),
  state: step === 'jar-ftps' ? 'uncertain' : 'verified-local',
  details: { step, branch, commit: scope.commit, providerReadback: 'required', privatePath: 'private/receipt.json' },
}));

async function journal(t) {
  const root = await mkdtemp(join(tmpdir(), 'workflow-app-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, 'journal.sqlite');
}

function snapshot(path, capture, records) {
  importCapture(path, capture, { records, blockers: [], summary: {} });
}

test('loads exactly the imported scope and carries local receipt states without authority', async t => {
  const path = await journal(t);
  snapshot(path, sample, [reservation, ...proofs.toReversed()]);

  const plan = loadRecoveryPlan(path, sample.id, scope);
  assert.deepEqual(plan, { captureId: sample.id, scope: { ...scope, branch }, operations: steps.map(kind => ({
    id: id(kind), kind, evidenceStatus: kind === 'jar-ftps' ? 'uncertain' : 'verified-local',
  })) });
  assert.doesNotMatch(JSON.stringify(plan), /privatePath|receipt\.json|executionAuthorized/);
});

test('never assembles a plan across captures and rejects a different scope', async t => {
  const path = await journal(t);
  snapshot(path, sample, [reservation, ...proofs.slice(0, 7)]);
  snapshot(path, { ...sample, id: 'snapshot-b' }, [reservation, proofs.at(-1)]);

  assert.throws(() => loadRecoveryPlan(path, sample.id, scope));
  assert.throws(() => loadRecoveryPlan(path, 'snapshot-b', scope));
  assert.throws(() => loadRecoveryPlan(path, 'snapshot-missing', scope));
  assert.throws(() => loadRecoveryPlan(path, sample.id, { ...scope, commit: 'd'.repeat(40) }));
  assert.throws(() => loadRecoveryPlan(path, sample.id, { ...scope, cardId: '../foreign:card' }));
});

test('requires exact details and an explicitly released matching reservation', async t => {
  const path = await journal(t);
  snapshot(path, sample, [reservation, ...proofs.map(proof => proof.details.step === 'qa-move' ? {
    ...proof, details: { ...proof.details, commit: 'd'.repeat(40) },
  } : proof)]);
  snapshot(path, { ...sample, id: 'snapshot-b' }, [{
    ...reservation, details: { ...reservation.details, buildCheckoutReserved: true },
  }, ...proofs]);

  assert.throws(() => loadRecoveryPlan(path, sample.id, scope));
  assert.throws(() => loadRecoveryPlan(path, 'snapshot-b', scope));
});
