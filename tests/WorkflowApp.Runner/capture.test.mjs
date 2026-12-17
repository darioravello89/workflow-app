import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { captureSources } from '../../src/WorkflowApp.Runner/capture.mjs';

const required = ['setup-state.json', 'branch-patches/integration-checkpoint.json', 'local-coordinator/state.json'];
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

async function fixture(context) {
  const root = await mkdtemp(join(tmpdir(), 'workflow-capture-'));
  const legacyRoot = join(root, 'legacy');
  const stateDirectory = join(root, 'new-state');
  context.after(async () => {
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep + 'workflow-capture-'));
    await rm(root, { recursive: true, force: true });
  });
  for (const name of required) {
    const file = join(legacyRoot, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, `\uFEFF${JSON.stringify({ name, preserved: true })}\n`);
  }
  return { root, legacyRoot, stateDirectory };
}

test('seals exact original bytes and captures only recognized private receipts', async context => {
  const options = await fixture(context);
  const questions = join(options.legacyRoot, 'local-coordinator', 'questions');
  await mkdir(questions);
  const known = `${'a'.repeat(64)}.json`;
  await writeFile(join(questions, known), '{"revision":3}');
  await writeFile(join(questions, 'local-secrets.json'), '{"private":true}');
  await writeFile(join(options.legacyRoot, 'local-coordinator', 'events.jsonl'), '{"type":"synthetic"}\n');
  const shutdownDirectory = join(options.root, 'independent-shutdown');
  await mkdir(shutdownDirectory);
  await writeFile(join(shutdownDirectory, 'request.json'), '{"id":"test"}');
  await writeFile(join(shutdownDirectory, 'status.json'), '{"state":"waiting"}');

  const receipt = join(options.root, 'closure.json');
  await writeFile(receipt, '{"phase":"delivered"}');
  const observationPath = join(options.root, 'observations.json');
  await writeFile(observationPath, '{"current":[]}');
  const captured = await captureSources({ ...options, shutdownDirectory, observationPath, evidencePaths: [receipt] });
  const manifest = JSON.parse(await readFile(join(captured.directory, 'manifest.json'), 'utf8'));
  assert.deepEqual(captured, manifest);
  assert.deepEqual(captured.files.filter(file => !file.source).map(file => file.name).sort(), [
    ...required, `local-coordinator/questions/${known}`, 'local-coordinator/events.jsonl',
    'windows-shutdown/request.json', 'windows-shutdown/status.json', 'trello/observations.json',
  ].sort());
  const external = captured.files.find(file => file.source === receipt);
  assert.match(external.name, /^external-receipts\/[a-f0-9]+-closure\.json$/);
  for (const item of captured.files) {
    const bytes = await readFile(join(captured.directory, item.name));
    assert.equal(item.sha256, sha256(bytes));
    assert.equal(item.bytes, bytes.length);
    if (required.includes(item.name)) assert.deepEqual(bytes, await readFile(join(options.legacyRoot, item.name)));
  }
});

test('a consistent SQLite backup includes committed live WAL pages', async context => {
  const options = await fixture(context);
  const sqlitePath = join(options.legacyRoot, 'state.sqlite');
  const source = new DatabaseSync(sqlitePath);
  try {
    source.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE marked (value TEXT); INSERT INTO marked VALUES (\'from-live-wal\');');
    assert.ok((await lstat(`${sqlitePath}-wal`)).size > 0);
    const captured = await captureSources({ ...options, sqlitePath });
    assert.ok(captured.files.some(file => file.name === 'workflow.sqlite'));
    assert.ok(!captured.files.some(file => file.name.endsWith('-wal') || file.name.endsWith('-shm')));
    const copied = new DatabaseSync(join(captured.directory, 'workflow.sqlite'), { readOnly: true });
    try {
      assert.equal(copied.prepare('SELECT value FROM marked').get().value, 'from-live-wal');
      assert.equal(copied.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
      assert.deepEqual((await readdir(captured.directory)).filter(name => name.startsWith('workflow.sqlite')), ['workflow.sqlite']);
    }
    finally { copied.close(); }
    assert.equal(source.prepare('SELECT COUNT(*) AS count FROM marked').get().count, 1);
  } finally { source.close(); }
});

test('rejects output inside a source and rejects linked source or destination paths', async context => {
  const options = await fixture(context);
  await assert.rejects(captureSources({ ...options, stateDirectory: join(options.legacyRoot, 'unexpected') }), /inside|overlap/i);
  assert.ok(!(await readdir(options.legacyRoot)).includes('unexpected'));
  const linked = join(options.root, 'output-link');
  await symlink(options.legacyRoot, linked, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(captureSources({ ...options, stateDirectory: join(linked, 'new-state') }), /link/i);
  const shutdownLink = join(options.root, 'shutdown-link');
  await symlink(options.legacyRoot, shutdownLink, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(captureSources({ ...options, shutdownDirectory: shutdownLink }), /link/i);
});

test('malformed required JSON leaves no sealed capture', async context => {
  const options = await fixture(context);
  await writeFile(join(options.legacyRoot, required[1]), 'truncated checkpoint');
  await assert.rejects(captureSources(options), /consistent|required/i);
  const captures = await readdir(join(options.stateDirectory, 'captures')).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  assert.deepEqual(captures, []);
});
