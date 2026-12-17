import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openRehearsalProvider } from '../../src/WorkflowApp.Runner/rehearsal-provider.mjs';

async function databasePath(t) {
  const directory = await mkdtemp(join(tmpdir(), 'workflow-app-synthetic-provider-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, 'fixture.sqlite');
}

const comment = { id: 'fixture:r2:qa-comment', kind: 'qa-comment', evidenceStatus: 'verified' };
const move = { id: 'fixture:r2:qa-move', kind: 'qa-move', evidenceStatus: 'uncertain' };

test('reads fixture effects from disk and counts only a new apply', async t => {
  const path = await databasePath(t);
  let provider = openRehearsalProvider(path);
  try {
    assert.deepEqual(provider.observe(comment), { state: 'absent' });
    assert.equal(provider.seed(comment), undefined);
    assert.equal(provider.count(), 0);
    assert.throws(() => provider.apply(comment), /already exists/i);
    assert.equal(provider.apply(move), undefined);
  } finally {
    provider.close();
  }

  provider = openRehearsalProvider(path);
  try {
    const expectedDigest = createHash('sha256').update(JSON.stringify(['rehearsal-effect-v1', move.id, move.kind])).digest('hex');
    assert.deepEqual(provider.observe(move), { state: 'applied', receipt: { operationId: move.id, digest: expectedDigest } });
    const commentProof = provider.observe(comment);
    assert.equal(commentProof.state, 'applied');
    assert.notEqual(commentProof.receipt.digest, expectedDigest);
    assert.throws(() => provider.apply(move), /already exists/i);
    assert.equal(provider.count(), 1);
  } finally {
    provider.close();
  }
});

test('conflicting identity, damaged receipts, and unreadable SQLite proof are unknown', async t => {
  const path = await databasePath(t);
  const provider = openRehearsalProvider(path);
  const fixture = new DatabaseSync(path);
  try {
    provider.seed(comment);
    assert.deepEqual(provider.observe({ ...comment, kind: move.kind }), { state: 'unknown' });
    fixture.prepare('UPDATE rehearsal_effects SET digest = ? WHERE operation_id = ?').run('0'.repeat(64), comment.id);
    assert.deepEqual(provider.observe(comment), { state: 'unknown' });
    assert.throws(() => provider.apply(comment), /already exists/i);
    assert.equal(provider.count(), 0);
    fixture.exec('DROP TABLE rehearsal_effects');
    assert.deepEqual(provider.observe(comment), { state: 'unknown' });
  } finally {
    fixture.close();
    provider.close();
  }
});

test('the synthetic adapter does not initialize a database owned by another component', async t => {
  const path = await databasePath(t);
  const other = new DatabaseSync(path);
  try {
    other.exec('CREATE TABLE existing_journal (id INTEGER)');
    assert.throws(() => openRehearsalProvider(path), /different database/i);
    assert.deepEqual(other.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(row => row.name), ['existing_journal']);
  } finally {
    other.close();
  }
});
