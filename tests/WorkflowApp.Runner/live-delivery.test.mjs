import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as delivery from '../../src/WorkflowApp.Runner/live-delivery.mjs';

const { advanceLiveDelivery } = delivery;

const scope = {
  cardId: '1'.repeat(24), entryActionId: '2'.repeat(24), qaCommentId: '3'.repeat(24),
  qaListId: '4'.repeat(24), branch: 'release/189-lts', commit: 'a'.repeat(40), owner: 'ticket-25782-qa6',
  targets: { 'jar-drive': 'drive-jar', 'jar-ftps': 'ftps-jar',
    'installer-drive': 'drive-exe', 'installer-ftps': 'ftps-exe' },
};
const jar = { sha256: 'b'.repeat(64), sizeBytes: 93 };
const installer = { sha256: 'c'.repeat(64), sizeBytes: 201, sourceJarSha256: jar.sha256 };
const guide = { cardId: scope.cardId, entryActionId: scope.entryActionId, commentId: '5'.repeat(24), sha256: jar.sha256 };

function receipt(step) {
  const artifact = step.startsWith('installer-') ? installer : jar;
  const value = step.startsWith('qa-') ? guide : { ...artifact, branch: scope.branch };
  return { ...value, commit: scope.commit, ...scope.targets[step] &&
    { destination: scope.targets[step], readBackVerified: true },
  ...(step === 'qa-move' ? { listId: scope.qaListId, position: 70 } : {}) };
}

test('can verify FTPS while Chrome waits, gates QA on both, and never repeats QA after restart', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-delivery-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const done = new Map([['jar-seal', receipt('jar-seal')]]);
  const applied = [];
  let driveReady = false;
  let installerReady = false;
  let ignoreOldDestinations = false;
  const provider = {
    async observe(step) {
      if (ignoreOldDestinations && !step.startsWith('installer-')) assert.fail('The QA handoff is already verified.');
      if (done.has(step)) return { state: 'applied', receipt: done.get(step) };
      if ((step === 'jar-drive' && !driveReady) || (step === 'installer-seal' && !installerReady)) return { state: 'unknown' };
      return { state: 'absent' };
    },
    async apply(step) {
      applied.push(step);
      done.set(step, receipt(step));
      if (step === 'qa-comment') throw new Error('response lost after writing');
    },
  };
  const run = () => advanceLiveDelivery({ stateDir, scope, provider, authorize: () => true });
  assert.equal((await run()).qaVerified, false);
  assert.deepEqual(applied, ['jar-ftps']);
  driveReady = true;
  const partial = await run();
  assert.equal(partial.qaVerified, true);
  assert.equal(partial.complete, false);
  assert.deepEqual(applied, ['jar-ftps', 'jar-drive', 'qa-comment', 'qa-move']);
  installerReady = true;
  ignoreOldDestinations = true;
  const final = await run();
  assert.equal(final.complete, true);
  assert.equal(final.operations.find(op => op.step === 'qa-comment').attempts, 1);
  assert.deepEqual(applied.slice(4), ['installer-seal', 'installer-drive', 'installer-ftps']);
});

test('never issues an uncertain effect twice and rejects a proof from another destination', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-delivery-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const applied = [];
  const provider = {
    async observe(step) {
      if (step === 'jar-seal') return { state: 'applied', receipt: receipt(step) };
      if (step === 'jar-ftps') return { state: 'applied', receipt: { ...receipt(step), destination: 'foreign' } };
      return { state: 'absent' };
    },
    async apply(step) { applied.push(step); throw new Error('no response'); },
  };
  const run = () => advanceLiveDelivery({ stateDir, scope, provider, authorize: () => true });
  await run();
  const result = await run();
  assert.deepEqual(applied, ['jar-drive']);
  assert.equal(result.qaVerified, false);
  assert.equal(result.operations.find(op => op.step === 'jar-drive').reason, 'resultado-incierto');
});

test('admits a first iteration without substituting an intake id for missing QA feedback', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-delivery-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const first = { ...scope, qaCommentId: null };
  const provider = { observe: async step => ({ state: 'applied', receipt: receipt(step) }) };
  assert.equal((await advanceLiveDelivery({ stateDir, scope: first, provider })).complete, true);
  await assert.rejects(advanceLiveDelivery({ stateDir, scope: { ...first, qaCommentId: undefined }, provider }), /SCOPE_INVALID/);
  await assert.rejects(advanceLiveDelivery({ stateDir, scope, provider }), /SCOPE_CHANGED/);
});

test('a QA retest can reuse a sealed JAR without another checkout or publishing step', async t => {
  for (const attempt of ['', 'validation-retry', 'worktree-retry']) {
    await t.test(attempt || 'first attempt', checkPublishedJar(attempt));
  }
});

const checkPublishedJar = attempt => async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-retest-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const prior = { ...scope, branch: 'release/189' };
  const bytes = Buffer.from('verified JAR');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const source = { cardId: prior.cardId, entryActionId: prior.entryActionId, branch: prior.branch, commit: prior.commit, sha256 };
  const dir = join(stateDir, 'builds', prior.cardId, prior.entryActionId, attempt);
  const path = join(dir, '2.02.189.jar');
  await mkdir(dir, { recursive: true });
  await writeFile(path, bytes);
  const provider = { observe: async step => ({ state: 'applied', receipt: { ...receipt(step),
    sha256, sizeBytes: bytes.length, branch: prior.branch, ...(step === 'jar-seal' && { path }) } }) };
  const run = (input = source) => delivery.withPublishedJar({ stateDir, source: input }, proof => proof);
  await advanceLiveDelivery({ stateDir, scope: prior, provider: {
    observe: step => step === 'jar-ftps' ? { state: 'unknown' } : provider.observe(step),
  } });
  await assert.rejects(run(), /LIVE_PUBLISHED_JAR_UNVERIFIED/);
  await advanceLiveDelivery({ stateDir, scope: prior, provider });
  const proof = await run();
  assert.equal(proof.jar.path, path);
  assert.equal(proof.drive.sha256, sha256);
  assert.equal(proof.ftps.sha256, sha256);
  await delivery.withPublishedJar({ stateDir, source }, () =>
    assert.rejects(advanceLiveDelivery({ stateDir, scope: prior, provider }), { code: 'RECOVERY_BUSY' }));
  await assert.rejects(run({ ...source, sha256: 'f'.repeat(64) }), /LIVE_PUBLISHED_JAR_UNVERIFIED/);
  await writeFile(path, Buffer.from('changed bytes'));
  await assert.rejects(run(), /LIVE_PUBLISHED_JAR_UNVERIFIED/);
  await writeFile(path, bytes);
  const next = { ...prior, cardId: '8'.repeat(24), entryActionId: '9'.repeat(24), commit: 'f'.repeat(40) };
  await advanceLiveDelivery({ stateDir, scope: next, provider: { observe: async step => {
    const result = await provider.observe(step);
    return { ...result, receipt: { ...result.receipt, cardId: next.cardId, entryActionId: next.entryActionId,
      commit: next.commit } };
  } } });
  await assert.rejects(run(), /LIVE_PUBLISHED_JAR_UNVERIFIED/);
};
