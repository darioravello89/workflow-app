import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createReceiptProvider, openLiveRelease } from '../../src/WorkflowApp.Runner/live-release.mjs';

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
