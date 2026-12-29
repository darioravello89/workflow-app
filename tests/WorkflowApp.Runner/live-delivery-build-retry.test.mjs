import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { advanceLiveDelivery } from '../../src/WorkflowApp.Runner/live-delivery.mjs';
import { retryUnpublishedDelivery } from '../../src/WorkflowApp.Runner/live-delivery-build-retry.mjs';

async function fixture(t, published = false) {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-failed-build-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const scope = {
    cardId: '1'.repeat(24), entryActionId: '2'.repeat(24), qaCommentId: null, qaListId: '3'.repeat(24),
    branch: 'release/189', commit: 'a'.repeat(40), owner: 'failed-build-test',
    targets: { 'jar-drive': 'drive-target', 'jar-ftps': '2.02.189.jar' },
  };
  const sha256 = 'b'.repeat(64);
  const provider = {
    async observe(step) {
      if (step !== 'jar-seal') return { state: 'unknown' };
      return published
        ? { state: 'applied', receipt: { commit: scope.commit, branch: scope.branch, sha256, sizeBytes: 400 } }
        : { state: 'absent', safeToRetry: true };
    },
    async apply() {},
  };
  await advanceLiveDelivery({ stateDir, scope, provider, authorize: async () => true });
  const build = join(stateDir, 'builds', scope.cardId, scope.entryActionId);
  const retry = join(build, 'validation-retry');
  await mkdir(retry, { recursive: true });
  const phase = { ...scope, phase: 'blocked', validationFailed: true, pid: 42 };
  await writeFile(join(build, 'phase.json'), JSON.stringify(phase));
  await writeFile(join(retry, 'phase.json'), JSON.stringify(phase));
  await writeFile(join(retry, 'build.log'), 'JUnit validation failed');
  return { stateDir, scope, nextCommit: 'c'.repeat(40), hasExited: pid => pid === 42, authorize: () => true };
}

test('retains the failed build and resets only an unpublished attempt for its corrected commit', async t => {
  const f = await fixture(t);
  const result = await retryUnpublishedDelivery(f);
  assert.deepEqual(result.scope, { ...f.scope, commit: f.nextCommit });
  assert.equal(await readFile(join(result.archive, 'validation-retry', 'build.log'), 'utf8'), 'JUnit validation failed');
  const previous = JSON.parse(await readFile(join(result.archive, 'superseded-delivery.json'), 'utf8'));
  assert.equal(previous.scope.commit, f.scope.commit);
  assert.equal(previous.effects.find(row => row.step === 'jar-seal').attempts, 1);
  const verified = await advanceLiveDelivery({
    stateDir: f.stateDir, scope: result.scope, provider: { async observe() { return { state: 'unknown' }; } },
  });
  assert.equal(verified.operations.find(op => op.step === 'jar-seal').attempts, 0);
});

test('reconciles the same corrected delivery on restart without resetting its active build', async t => {
  const f = await fixture(t);
  const result = await retryUnpublishedDelivery(f);
  const provider = { async observe(step) {
    return step === 'jar-seal' ? { state: 'absent', safeToRetry: true } : { state: 'unknown' };
  }, async apply() {} };
  await advanceLiveDelivery({ stateDir: f.stateDir, scope: result.scope, provider, authorize: async () => true });
  const build = join(f.stateDir, 'builds', f.scope.cardId, f.scope.entryActionId);
  await mkdir(build);
  await writeFile(join(build, 'phase.json'), JSON.stringify({ ...result.scope, phase: 'fat_running' }));

  assert.deepEqual(await retryUnpublishedDelivery(f), result);
  const observed = await advanceLiveDelivery({ stateDir: f.stateDir, scope: result.scope, provider });
  assert.equal(observed.operations.find(op => op.step === 'jar-seal').attempts, 1);
  assert.match(await readFile(join(build, 'phase.json'), 'utf8'), /fat_running/);
  await assert.rejects(retryUnpublishedDelivery({ ...f, scope: { ...f.scope, commit: 'd'.repeat(40) } }),
    /LIVE_DELIVERY_RETRY_UNVERIFIED/);
});

test('refuses to replace sealed bytes, an active build, or a retry without authority', async t => {
  const sealed = await fixture(t, true);
  await assert.rejects(retryUnpublishedDelivery(sealed), /LIVE_DELIVERY_RETRY_UNVERIFIED/);
  const failed = await fixture(t);
  await assert.rejects(retryUnpublishedDelivery({ ...failed, hasExited: () => false }), /LIVE_DELIVERY_RETRY_UNVERIFIED/);
  await assert.rejects(retryUnpublishedDelivery({ ...failed, authorize: () => false }), /LIVE_DELIVERY_RETRY_UNVERIFIED/);
});
