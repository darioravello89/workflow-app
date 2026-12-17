import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { projectCapture } from '../../src/WorkflowApp.Runner/project.mjs';

const digest = input => createHash('sha256').update(input).digest('hex');

test('preserves split closure sources and reconciles effects individually', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'workflow-project-'));
  try {
    const question = { key: 'trello:42:decision', revision: 2, threadId: 'thread-a' };
    const hash = digest(JSON.stringify(question));
    const questionFile = `local-coordinator/questions/${digest(question.key + ':' + question.revision)}.json`;
    const checkpoint = {
      lastDirectMonitor: {
        deliveryCycle: {
          lastCompletedCycle: { id: 'cycle-1', phase: 'delivered' },
          queue: [{ id: 'card-a', eligible: true }]
        },
        lastCompletedCycle: {
          id: 'cycle-2', phase: 'delivered', cardIds: ['card-a'],
          receipts: [{ cardId: 'card-a', qaVerified: true, deliveryVerified: true, receipt: 'C:/external/qa.json' }],
          installerReceipts: [{ artifactId: 'installer', sha256: 'a'.repeat(64), driveVerified: true }]
        }
      },
      cardThreadLinks: {
        'card-a': { latestQaDelivery: { commit: 'a'.repeat(40), closureReceipt: 'C:/external/closed.json' } }
      }
    };
    const input = {
      'setup-state.json': checkpoint,
      'branch-patches/integration-checkpoint.json': structuredClone(checkpoint),
      'local-coordinator/state.json': { observed: { threadBusy: true } },
      'trello/observations.json': { version: 1, snapshot: {
        baselineRead: true, lastVerifiedAt: '2026-12-10T10:00:00Z', warning: null, cards: []
      } },
      'external-receipts/local-closed.json': { cardId: 'card-a', commit: 'b'.repeat(40), phase: 'delivered' },
      [questionFile]: {
        question, hash, id: 'answer-a', phase: 'consumed',
        result: { ...question, hash, id: 'answer-a', currentRevision: 2, state: 'answered',
          answeredAt: '2026-12-10T10:00:00Z', answer: { decision: 'approve', comment: '' } }
      }
    };
    input['branch-patches/integration-checkpoint.json'].lastDirectMonitor.lastCompletedCycle.receipts[0].qaVerified = false;
    const files = [];
    for (const [name, data] of Object.entries(input)) {
      const path = join(directory, name);
      const contents = JSON.stringify(data);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, contents);
      const source = name.startsWith('external-receipts/') ? 'C:/external/closed.json' : undefined;
      files.push({ name, source, sha256: digest(contents), bytes: Buffer.byteLength(contents) });
    }
    const sqlite = join(directory, 'workflow.sqlite');
    const database = new DatabaseSync(sqlite);
    try {
      database.exec(`
        CREATE TABLE operations (key TEXT, batch_id TEXT, type TEXT, status TEXT, updated_at TEXT);
        CREATE TABLE cursors (name TEXT, value TEXT);
        INSERT INTO operations VALUES ('operation-1', 'historic-1', 'push', 'uncertain', '2026-12-10T09:00:00Z');
      `);
    } finally {
      database.close();
    }
    const copy = await readFile(sqlite);
    files.push({ name: 'workflow.sqlite', bytes: copy.length, sha256: digest(copy) });
    const result = await projectCapture({ directory, capturedAt: '2026-12-10T10:00:10Z', files });

    assert.equal(result.records.filter(row => row.kind === 'cycle').length, 2);
    assert.equal(result.records.find(row => row.kind === 'qa-lane').state, 'conflict');
    assert.equal(result.records.find(row => row.kind === 'publication' && row.details.destination === 'drive').state, 'candidate');
    assert.equal(result.records.find(row => row.kind === 'publication' && row.details.destination === 'ftps').state, 'uncertain');
    assert.equal(result.records.find(row => row.kind === 'approval').state, 'consumed-local');
    assert.equal(result.records.find(row => row.kind === 'historical-operation').state, 'legacy-uncertain');
    assert.equal(result.records.find(row => row.kind === 'qa-delivery-link').state, 'conflict');
    assert.equal(result.summary.cardsInLane, 0);
    assert.ok(result.blockers.some(blocker => blocker.code === 'closure-aliases-differ'));
    assert.ok(result.blockers.some(blocker => blocker.code === 'legacy-worker-activity'));
    assert.ok(result.blockers.some(blocker => blocker.code === 'legacy-queue-outside-lane'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
