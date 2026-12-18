import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createReceiptProvider, openLiveRelease } from '../../src/WorkflowApp.Runner/live-release.mjs';
import { advanceLiveDelivery } from '../../src/WorkflowApp.Runner/live-delivery.mjs';
import { previousXGestionQueuePriorities } from '../../src/WorkflowApp.Runner/live-release-adapters.mjs';

test('derives a previous QA priority only from an exact closed delivery and its registered plan', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workflow-qa-priority-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cardId = '1'.repeat(24);
  const entryActionId = '2'.repeat(24);
  const qaListId = '3'.repeat(24);
  const otherListId = '4'.repeat(24);
  const commentId = '5'.repeat(24);
  const qaReturnId = '6'.repeat(24);
  const branch = 'release/189';
  const commit = 'a'.repeat(40);
  const sha256 = 'b'.repeat(64);
  const readbacks = { commit, sha256, branch, sizeBytes: 1 };
  const scope = { cardId, entryActionId, qaListId, branch, commit, qaCommentId: qaReturnId,
    owner: 'qa-priority-fixture', targets: { 'jar-drive': 'existing-drive-id', 'jar-ftps': '2.02.189.jar' } };
  const save = (path, data) => writeFile(path, JSON.stringify(data));
  const configs = join(root, 'xgestion-deliveries');
  await mkdir(configs);
  await save(join(root, 'executor.json'), { xgestionDeliveries: ['prior.json'] });
  await save(join(configs, 'prior.json'), { cardId, entryActionId, qaReturnId, branch,
    qa: { qaListId, priorityKind: 'bugfix' } });
  let moved = false;
  const provider = { async observe(step) {
    if (step === 'qa-move' && !moved) return { state: 'unknown' };
    const destination = scope.targets[step];
    const receipt = destination ? { ...readbacks, destination, readBackVerified: true }
      : { ...readbacks, cardId, entryActionId, commentId, listId: qaListId, position: 1 };
    return { state: 'applied', receipt };
  } };
  await advanceLiveDelivery({ stateDir: root, scope, provider });
  assert.deepEqual(await previousXGestionQueuePriorities(root, qaListId, [cardId]), new Map());
  moved = true;
  await advanceLiveDelivery({ stateDir: root, scope, provider });
  assert.deepEqual(await previousXGestionQueuePriorities(root, qaListId, [cardId]), new Map([
    [cardId, [{ qaCommentId: commentId, branch, priorityKind: 'bugfix' }]],
  ]));
  assert.deepEqual(await previousXGestionQueuePriorities(root, otherListId, [cardId]), new Map());
  await save(join(configs, 'prior.json'), { cardId, entryActionId, qaReturnId: commentId, branch,
    qa: { qaListId, priorityKind: 'bugfix' } });
  assert.deepEqual(await previousXGestionQueuePriorities(root, qaListId, [cardId]), new Map());
});

test('adopts sealed bytes only with the matching freeze and a positive final validation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workflow-release-receipts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scope = { branch: 'release/189-lts', owner: 'fixture', commit: '1'.repeat(40) };
  const contents = Buffer.from('sealed fixture');
  const path = join(root, '2.02.189-lts.jar');
  const snapshot = join(root, 'snapshot.json');
  const validation = join(root, 'receipt.json');
  const save = (file, data) => writeFile(file, JSON.stringify(data));
  await writeFile(path, contents);
  await save(snapshot, { ...scope, kind: 'xsoft-build-worktree-v1', repoRoot: 'frozen' });
  const results = summary => save(validation, { status: 'passed',
    snapshot: { repoId: 'xgestion', branch: scope.branch, commit: scope.commit, repoRoot: 'frozen' }, summary });
  await save(join(root, 'jar-sealed.json'), { ...scope, path, snapshot, validation, sizeBytes: contents.length,
    sha256: createHash('sha256').update(contents).digest('hex') });

  const provider = await createReceiptProvider(root);
  await results({ executed: 0, failures: 0, errors: 0 });
  assert.equal((await provider.observe('jar-seal', scope, new Map())).state, 'unknown');
  await results({ executed: 4, failures: 0, errors: 0 });
  const adopted = await provider.observe('jar-seal', scope, new Map());
  assert.equal(adopted.state, 'applied');
  assert.equal(adopted.receipt.buildRoot, 'frozen');
});

test('does not show a blocked delivery while its verified build process prepares the checkout', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workflow-release-status-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scope = { cardId: '1'.repeat(24), entryActionId: '2'.repeat(24), qaCommentId: null,
    qaListId: '3'.repeat(24), branch: 'release/189', owner: 'build-fixture', commit: '1'.repeat(40),
    targets: { 'jar-drive': 'test-drive', 'jar-ftps': '2.02.189.jar' } };
  const startedAt = '2026-12-14T15:00:00Z';
  let progress = { phase: 'freeze', startedAt };
  const release = await openLiveRelease({ stateDir: root, plan: { directory: root, scope },
    adapters: { 'jar-seal': { observe: async () => ({ state: 'unknown' }), buildProgress: async () => progress } } });
  const preparing = await release.step();
  assert.equal(preparing.phase, 'delivery-checking');
  assert.equal(preparing.reason, null);
  assert.equal(preparing.updatedAt, startedAt);
  progress = { phase: 'fat_running', startedAt };
  assert.equal((await release.step()).phase, 'delivery-building');
  progress = null;
  assert.equal((await release.step()).phase, 'delivery-build');
});
