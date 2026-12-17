import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openLiveJournal } from '../../src/WorkflowApp.Runner/live-journal.mjs';

test('checks the prior reservation and attempt inside the transition', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workflow-app-journal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'jobs.sqlite');
  const journal = openLiveJournal(path);
  const observer = openLiveJournal(path);
  const now = '2026-12-15T22:00:00.000Z';
  const card = { cardId: '1'.repeat(24), entryActionId: '2'.repeat(24), entryAt: now };
  const id = `${card.cardId}:${card.entryActionId}`;
  const reservation = { phase: 'uncertain', attempts: 1, resource: root };
  const release = { phase: 'approval_pending', resource: null, receipt: { approval: 'verified-fixture' } };
  try {
    journal.observe({ cards: [card], observedAt: now });
    journal.transitions(id, reservation, now);
    const expected = row => row.inLane && row.phase === 'uncertain' && row.attempts === 1 && row.resource === root;
    observer.transitions(id, { attempts: 2 }, now);
    assert.equal(journal.transitions(id, release, now, expected), null);
    assert.equal(observer.get(id).resource, root);
    observer.transitions(id, reservation, now);
    assert.equal(journal.transitions(id, release, now, expected).phase, 'approval_pending');
    assert.deepEqual(observer.get(id).receipt, release.receipt);
    assert.equal(observer.get(id).resource, null);
  } finally {
    observer.close();
    journal.close();
  }
});
