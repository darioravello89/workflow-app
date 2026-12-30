import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { withLiveExecutor } from '../../src/WorkflowApp.Runner/live-executor.mjs';
import { openLiveJournal } from '../../src/WorkflowApp.Runner/live-journal.mjs';

test('una preparación de XGestión sin plan llega al generador y los planes explícitos conservan prioridad', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-plan-dispatch-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const entryAt = '2026-12-30T19:30:00Z';
  const cards = ['a', 'b', 'c'].map((digit, i) => ({ cardId: digit.repeat(24), entryActionId: 'd'.repeat(24),
    branch: 'release/' + (189 + i), entryAt, source: 'xgestion', kind: 'first-iteration', pendingValidation: i === 2 }));
  const scan = { cards, observedAt: entryAt };
  const journal = openLiveJournal(join(stateDir, 'jobs.sqlite'));
  const routes = {};
  journal.observe(scan);
  for (const card of cards) {
    const checkout = join(stateDir, card.branch);
    routes[card.branch] = { checkout };
    journal.transitions(card.cardId + ':' + card.entryActionId, { phase: 'prepared', resource: checkout,
      receipt: { files: [{ path: 'src/A.java' }] } }, entryAt);
  }
  journal.close();
  const calls = [];
  const step = via => async job => {
    calls.push(via + job.card.cardId[0]);
    return { phase: 'waiting', next: 'Preparar' };
  };
  await withLiveExecutor({ stateDir, routes, verifyAuthority: async () => true, worker: {},
    trello: { scan: async () => scan }, planFallback: { step: step('auto-') },
    releases: [{ matches: job => job.card.cardId === cards[1].cardId, step: step('plan-') }],
    action: async ({ tick }) => { await tick(); } });
  assert.deepEqual(calls.sort(), ['auto-a', 'plan-b']);
});
