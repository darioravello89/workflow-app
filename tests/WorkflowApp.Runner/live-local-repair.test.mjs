import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { workerId } from '../../src/WorkflowApp.Runner/live-journal.mjs';
import { createLocalRepairAdoption } from '../../src/WorkflowApp.Runner/live-local-repair.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');

test('reconciles only the matching ended worker, exact QA return, passing tests and sealed Git blobs', async t => {
  const stateDir = await realpath(await mkdtemp(join(tmpdir(), 'workflow-local-repair-')));
  t.after(() => rm(stateDir, { force: true, recursive: true }));
  const checkout = join(stateDir, 'checkout');
  await mkdir(checkout);
  const cardId = 'a'.repeat(24);
  const entryActionId = 'b'.repeat(24);
  const qaReturnId = 'c'.repeat(24);
  const qaEvidence = 'Resultado de QA10';
  const id = cardId + ':' + entryActionId;
  const runId = workerId(id, 1);
  const preparedPin = '1'.repeat(64);
  const baseCommit = '2'.repeat(40);
  const commit = '3'.repeat(40);
  const tree = '4'.repeat(40);
  const branch = 'release/189';
  const sessionId = 'abc00000-0000-0000-0000-000000000000';
  const gitCommonDir = join(checkout, '.git');
  const pin = { pin: preparedPin };
  const runPath = join(stateDir, 'runs', hash(runId));
  const result = JSON.stringify({ outcome: 'blocked' });
  const novelty = 'src/META-INF/xsoft/novedades.json';
  const noveltyBytes = '[{"titulo":"Correctivo"}]';
  const junit = join(stateDir, 'junit.txt');
  const contract = join(stateDir, 'contract.txt');
  const junitText = 'JUnit version 4.13.2\n.\n\nOK (1 test)\n';
  const contractText = 'PASS Aceptado\n';
  await mkdir(runPath, { recursive: true });
  await Promise.all([
    ...Object.entries({ intent: pin, process: { ...pin, pid: 42 }, session: { ...pin, sessionId },
      exit: { ...pin, sessionId, code: 0, completed: false } }).map(([key, value]) =>
      writeFile(join(runPath, key + '.json'), JSON.stringify(value))),
    writeFile(join(runPath, 'agent-result.json'), result), writeFile(junit, junitText), writeFile(contract, contractText),
  ]);

  const job = { id, attempts: 1, phase: 'uncertain', inLane: true, resource: checkout, receipt: null,
    card: { cardId, entryActionId, branch, kind: 'qa-correction', source: 'xgestion', pendingQaCommentId: qaReturnId,
      qaEvidence }, prepared: { ...pin, cardId, entryActionId, jobId: runId, branch, readOnly: false,
      pendingQaCommentId: qaReturnId, evidenceSha256: hash(JSON.stringify(qaEvidence)), head: baseCommit,
      upstream: baseCommit, repository: 'darioravello89/xgestion2', remote: 'origin', gitCommonDir, checkout } };
  const plan = { schemaVersion: 1, cardId, entryActionId, qaReturnId, branch, checkout, preparedPin, baseCommit, commit,
    tree, workerId: runId, sessionId, workerResultSha256: hash(result),
    junit: { path: junit, sha256: hash(junitText), count: 1 }, contract: { path: contract, sha256: hash(contractText), count: 1 },
    files: [{ path: novelty, change: ' M', sha256: hash(noveltyBytes) }] };
  const origin = 'https://github.com/darioravello89/xgestion2.git';
  const git = new Map([
    ['rev-parse --show-toplevel', checkout], ['rev-parse --path-format=absolute --git-common-dir', gitCommonDir],
    ['branch --show-current', branch], ['rev-parse HEAD', commit], ['status --porcelain=v1 --untracked-files=all', ''],
    ['remote get-url --all origin', origin], ['remote get-url --push --all origin', origin],
    ['show -s --format=%P%n%T ' + commit, baseCommit + '\n' + tree],
    ['diff --name-status -z --no-renames ' + baseCommit + ' ' + commit + ' --', 'M\0' + novelty + '\0'],
    ['show ' + commit + ':' + novelty, noveltyBytes],
  ]);
  const run = async (path, args) => {
    assert.equal(path, checkout);
    assert.ok(git.has(args.join(' ')));
    return Buffer.from(git.get(args.join(' ')));
  };
  let ended = false;
  const adoption = createLocalRepairAdoption({ stateDir, plan, run, ended: pid => pid === 42 && ended });
  await assert.rejects(adoption.verify(job), /LIVE_LOCAL_REPAIR_UNVERIFIED/);
  ended = true;
  await assert.rejects(adoption.verify({ ...job, card: { ...job.card, pendingQaCommentId: 'd'.repeat(24) } }),
    /LIVE_LOCAL_REPAIR_UNVERIFIED/);
  await writeFile(contract, 'PASS Otro run\n');
  await assert.rejects(adoption.verify(job), /LIVE_LOCAL_REPAIR_UNVERIFIED/);
  await writeFile(contract, contractText);
  const sealed = git.get('show ' + commit + ':' + novelty);
  git.set('show ' + commit + ':' + novelty, '[]');
  await assert.rejects(adoption.verify(job), /LIVE_LOCAL_REPAIR_UNVERIFIED/);
  git.set('show ' + commit + ':' + novelty, sealed);
  const receipt = await adoption.verify(job);
  assert.deepEqual(receipt.localRepair, { commit, tree, planSha256: hash(JSON.stringify(plan)) });
  assert.deepEqual(receipt.files, plan.files);

  // A visual approval can arrive after the worker has durably saved a partial correction.
  const partial = { ...pin, sessionId, partial: true, files: plan.files, tests: ['Prueba del trabajador'] };
  const workerReceipt = { phase: 'blocked', reason: 'Falta aprobar el boceto.', next: 'Revisar el boceto.', receipt: partial };
  const partialJob = { ...job, phase: 'blocked', receipt: partial };
  await writeFile(join(runPath, 'receipt.json'), JSON.stringify(workerReceipt));
  await writeFile(join(runPath, 'exit.json'), JSON.stringify({ ...pin, sessionId, code: 0, completed: true,
    resultSha256: hash(JSON.stringify(workerReceipt)) }));
  assert.ok(adoption.matches(partialJob));
  assert.deepEqual((await adoption.verify(partialJob)).localRepair, receipt.localRepair);
  await assert.rejects(adoption.verify({ ...partialJob, receipt: { ...partial, tests: [] } }), /LIVE_LOCAL_REPAIR_UNVERIFIED/);
  await writeFile(join(runPath, 'receipt.json'), JSON.stringify({ ...workerReceipt, reason: 'Otro motivo' }));
  await assert.rejects(adoption.verify(partialJob), /LIVE_LOCAL_REPAIR_UNVERIFIED/);
});
