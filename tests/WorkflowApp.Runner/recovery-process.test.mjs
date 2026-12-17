import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openRehearsalProvider } from '../../src/WorkflowApp.Runner/rehearsal-provider.mjs';

const scope = { cycleId: 'cycle-0001', cardId: 'a'.repeat(24), commit: 'b'.repeat(40), branch: 'release/189-lts' };
const kinds = ['jar-seal', 'jar-drive', 'jar-ftps', 'qa-comment', 'qa-move', 'installer-seal', 'installer-drive', 'installer-ftps'];
const plan = {
  captureId: 'fixture', scope,
  operations: kinds.map(kind => ({
    id: `${scope.cycleId}:${scope.cardId}:${scope.commit}:${kind}`,
    kind,
    evidenceStatus: kind === 'installer-ftps' ? 'uncertain' : 'verified-local',
  })),
};

function readJournal(directory) {
  const db = new DatabaseSync(join(directory, 'journal.sqlite'), { readOnly: true });
  try {
    return db.prepare('SELECT kind, state, attempts, receipt_digest FROM recovery_steps ORDER BY position')
      .all().map(row => ({ ...row }));
  } finally {
    db.close();
  }
}

test('a process restart reconciles only installer FTPS after the previous owner exits mid-operation', { timeout: 15_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workflow-app-recovery-process-'));
  const workers = [];
  t.after(async () => {
    for (const { child } of workers) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    await Promise.allSettled(workers.map(({ closed }) => closed));
    await rm(directory, { recursive: true, force: true });
  });

  const providerPath = join(directory, 'provider.sqlite');
  const seedProvider = openRehearsalProvider(providerPath);
  try {
    for (const operation of plan.operations.slice(0, -1)) seedProvider.seed(operation);
  } finally {
    seedProvider.close();
  }

  const start = mode => {
    const child = fork(new URL('./fixtures/recovery-worker.mjs', import.meta.url), [directory, mode], {
      execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true,
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr += chunk; });
    const closed = once(child, 'close');
    const reply = Promise.race([
      once(child, 'message').then(([message]) => message),
      closed.then(([code, signal]) => { throw new Error(`Worker ${mode} exited before replying (${code ?? signal}): ${stderr}`); }),
    ]);
    workers.push({ child, closed });
    child.send(plan);
    return { child, closed, reply };
  };

  const first = start('interrupt');
  assert.deepEqual(await first.reply, { state: 'applying', operation: 'installer-ftps' });
  const contender = start('contend');
  assert.deepEqual(await contender.reply, { error: 'RECOVERY_BUSY', applyCalls: [] });
  assert.deepEqual(await contender.closed, [0, null]);

  first.child.send('release');
  assert.deepEqual(await first.closed, [73, null]);
  assert.deepEqual(readJournal(directory).at(-1), {
    kind: 'installer-ftps', state: 'intent', attempts: 1, receipt_digest: null,
  });

  const retry = start('reopen');
  const { result, applyCalls } = await retry.reply;
  assert.deepEqual(await retry.closed, [0, null]);
  assert.equal(result?.outcome, 'completed');
  assert.equal(result.phase, 'delivered');
  assert.deepEqual(applyCalls, []);
  const journal = readJournal(directory);
  assert.ok(journal.every(row => row.state === 'verified' && /^[a-f0-9]{64}$/.test(row.receipt_digest)));
  assert.deepEqual(journal.map(({ kind, attempts }) => [kind, attempts]), kinds.map(kind => [kind, Number(kind === 'installer-ftps')]));

  const proof = openRehearsalProvider(providerPath);
  try {
    assert.equal(proof.count(), 1);
    assert.equal(proof.observe(plan.operations.at(-1)).receipt.digest, journal.at(-1).receipt_digest);
  } finally {
    proof.close();
  }
});
