import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../src/WorkflowApp.Runner/migration.mjs', import.meta.url));
const repo = fileURLToPath(new URL('../../', import.meta.url));

test('reopens the rehearsal without the inherited directory and fails closed on changed evidence', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workflow-app-migration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const legacy = join(root, 'legacy');
  const state = join(root, 'state');
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8', env: { ...process.env, LOCALAPPDATA: join(root, 'local') },
  });
  await mkdir(join(legacy, 'branch-patches'), { recursive: true });
  await mkdir(join(legacy, 'local-coordinator'), { recursive: true });
  await writeFile(join(legacy, 'setup-state.json'), '{}');
  await writeFile(join(legacy, 'branch-patches', 'integration-checkpoint.json'), '{}');
  await writeFile(join(legacy, 'local-coordinator', 'state.json'), '{}');
  const source = new DatabaseSync(join(legacy, 'state.sqlite'));
  source.exec(`CREATE TABLE operations(key, batch_id, type, status, updated_at);
    CREATE TABLE cursors(name,value);
    INSERT INTO operations VALUES ('move-a','old','move','uncertain','x');`);
  source.close();

  const first = run('audit', '--legacy-root', legacy, '--state-dir', state);
  assert.equal(first.status, 0, first.stderr);
  const report = JSON.parse(first.stdout);
  assert.equal(report.executionAuthorized, false);
  assert.equal(report.recordCounts['historical-operation'], 1);
  await rename(legacy, join(root, 'legacy-offline'));
  const replay = run('replay', '--capture', report.captureId, '--state-dir', state);
  assert.equal(replay.status, 0, replay.stderr);
  assert.equal(JSON.parse(replay.stdout).inserted, false);

  await writeFile(join(state, 'captures', report.captureId, 'setup-state.json'), '{ "modified": true }');
  assert.equal(run('replay', '--capture', report.captureId, '--state-dir', state).status, 1);
  assert.equal(JSON.parse(run('status', '--state-dir', state).stdout).captureId, report.captureId);
  assert.equal(run('status', '--state-dir', join(repo, 'never-write')).status, 1);
});
