import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { importCapture, readStatus } from '../../src/WorkflowApp.Runner/journal.mjs';

const checkpoint = {
  id: 'snapshot-a',
  capturedAt: '2026-12-10T13:00:00.000Z',
  files: [{ name: 'setup-state.json', sha256: 'a'.repeat(64), bytes: 100 }],
};
const report = {
  records: [
    { kind: 'approval', key: 'question-a', state: 'pending', details: { privateComment: 'test only' } },
    { kind: 'operation', key: 'qa:fixture:move', state: 'uncertain', details: { oldReceipt: 'test only' } },
  ],
  blockers: [{ code: 'PROVIDER_REQUIRED', message: 'Private evidence' }],
  summary: { approvalCount: 1, nonPublicValue: 'test only' },
};

async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), 'workflow-app-journal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, 'migration.sqlite');
}

test('imports one immutable rehearsal snapshot and reads it after reopening', async t => {
  const path = await temporary(t);
  assert.equal(readStatus(path), null);
  assert.equal(importCapture(path, checkpoint, report), true);
  assert.equal(importCapture(path, checkpoint, report), false);

  const status = readStatus(path);
  assert.equal(status.captureId, checkpoint.id);
  assert.equal(status.mode, 'rehearsal');
  assert.equal(status.executionAuthorized, false);
  assert.deepEqual(status.recordCounts, { approval: 1, operation: 1 });
  assert.deepEqual(status.blockerCounts, { PROVIDER_REQUIRED: 1 });
  assert.deepEqual(status.summary, { approvalCount: 1 });
  assert.doesNotMatch(JSON.stringify(status), /test only|Private evidence/);
});

test('a conflicting capture ID or duplicate record rolls back the whole import', async t => {
  const path = await temporary(t);
  assert.equal(importCapture(path, checkpoint, report), true);
  assert.throws(() => importCapture(path, checkpoint, {
    ...report, records: [{ ...report.records[0], state: 'answered' }],
  }), /snapshot/i);
  assert.throws(() => importCapture(path, { ...checkpoint, id: 'snapshot-b' }, {
    ...report, records: [report.records[0], { ...report.records[0], state: 'answered' }],
  }));
  assert.equal(readStatus(path).captureId, checkpoint.id);
});
