import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { createLivePortal } from '../../src/WorkflowApp.Runner/live-portal.mjs';

const exec = promisify(execFile);
const digest = value => createHash('sha256').update(value).digest('hex');
const newTitle = 'Informe de prueba';
const noveltyFile = 'application/data/novedades.json';
const applied = receipt => ({ state: 'applied', receipt });
const absent = { state: 'absent', safeToRetry: true };

async function setup(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'workflow-portal-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const checkout = join(root, 'checkout');
  await mkdir(join(checkout, dirname(noveltyFile)), { recursive: true });
  const git = (...args) => exec('git', ['-C', checkout, ...args]).then(x => x.stdout.trim());
  await git('init', '-b', 'master');
  await git('config', 'user.email', 'workflow@example.invalid');
  await git('config', 'user.name', 'Workflow test');
  await git('remote', 'add', 'origin', 'https://github.com/darioravello89/xportal.git');
  const target = join(checkout, noveltyFile);
  await writeFile(target, '[]\n');
  await git('add', '.');
  await git('commit', '-m', 'Base');
  const head = await git('rev-parse', 'HEAD');
  await writeFile(target, JSON.stringify([{ id: 'fixture', titulo: newTitle }]) + '\n');
  const card = { source: 'portal', branch: 'master', ticket: 82701, cardId: 'a'.repeat(24),
    entryActionId: 'b'.repeat(24), pendingQaCommentId: 'c'.repeat(24) };
  const job = { id: card.cardId + ':' + card.entryActionId, card, inLane: true,
    prepared: { source: 'portal', repository: 'darioravello89/xportal', checkout, head,
      pin: 'x'.repeat(64), pendingQaCommentId: card.pendingQaCommentId },
    receipt: { pin: 'x'.repeat(64), files: [{ path: noveltyFile, change: ' M', sha256: digest(await readFile(target)) }],
      portal: { qaManual: 'QA Manual\n\nNovedades para verificar\n' + newTitle, qaBaseline: null } } };
  let pushed, deployed = false, superseded = false, comment, move;
  const calls = [];
  const publisher = {
    async observePush() { return superseded ? { state: 'unknown' } : pushed ? applied(pushed) : absent; },
    async applyPush(scope) { calls.push('push'); pushed = { commit: scope.commit }; throw Error('Respuesta perdida'); },
    async observeDeploy() { return deployed && !superseded ? applied({ commit: pushed.commit, version: '1.0.100' })
      : { state: 'unknown', reason: 'deploy-portal-pendiente' }; },
    async observeQaComment() { return comment ? applied(comment) : absent; },
    async applyQaComment() { calls.push('qa-comment'); comment = { commentId: 'd'.repeat(24) }; },
    async observeQaMove() { return move ? applied(move) : absent; },
    async applyQaMove() { calls.push('qa-move'); move = { listId: 'e'.repeat(24) }; throw Error('Respuesta perdida'); },
  };
  const config = { stateDir: join(root, 'state'), checkout, lab: { entry: join(root, 'validate.mjs'), workflowRoot: root, tools: {} },
    publisher, verifyAuthority: async () => true, isCurrent: async () => true, verifyProof: async () => true,
    async run(_, [, flag, input]) {
      assert.equal(flag, '--request');
      calls.push('validate');
      const request = JSON.parse(await readFile(input, 'utf8'));
      await writeFile(join(request.attemptDir, 'validation.json'), JSON.stringify({
        schemaVersion: 1, commit: request.commit, branch: 'master', status: 'passed', teardownVerified: true,
        tests: { tests: 10, executed: 10, errors: 0, failures: 0, skipped: options.skipped ?? 0 },
        checks: [{ id: 'php-syntax', status: 'passed' }, { id: 'deployment-policy', status: 'passed' }],
      }));
    },
  };
  return { job, target, calls, config, git, deploy: () => { deployed = true; }, advanceRemote: () => { superseded = true; } };
}

test('validates once, reconciles a lost push and move response, and resumes through QA', async t => {
  const { job, calls, config, git, deploy, advanceRemote } = await setup(t);
  const messages = [];
  const next = await createLivePortal(config).step(job, value => messages.push(value.phase));
  assert.equal(next.phase, 'delivery-publishing');
  assert.deepEqual(calls, ['validate', 'push']);
  assert.ok(messages.includes('delivery-testing'));
  deploy();
  const freshRunner = createLivePortal(config);
  const complete = await freshRunner.step(job);
  assert.equal(complete.phase, 'delivered');
  assert.equal(complete.portalDelivery.commit, await git('rev-parse', 'HEAD'));
  advanceRemote();
  assert.equal((await freshRunner.step({ ...job, inLane: false })).phase, 'delivered');
  assert.deepEqual(calls, ['validate', 'push', 'qa-comment', 'qa-move']);
});

test('keeps a failed validation out of publication and preserves its receipt', async t => {
  const { job, calls, config } = await setup(t, { skipped: 1 });
  const integration = createLivePortal(config);
  assert.equal((await integration.step(job)).phase, 'delivery-blocked');
  assert.equal((await integration.step(job)).phase, 'delivery-blocked');
  assert.deepEqual(calls, ['validate']);
});

test('can reconcile the abandoned lab of a card that has left the lane', async t => {
  const { job, calls, config } = await setup(t);
  config.run = async (_, [, flag, input, recoverOnly]) => {
    assert.equal(flag, '--request');
    const request = JSON.parse(await readFile(input, 'utf8'));
    const { attemptDir, commit } = request;
    if (recoverOnly) {
      assert.equal(recoverOnly, '--recover-only');
      calls.push('recover');
      await writeFile(join(attemptDir, 'cleanup.json'), JSON.stringify({ commit, teardownVerified: true,
        recoveredAt: new Date().toISOString() }));
    } else {
      calls.push('validate');
      await writeFile(join(attemptDir, 'failure.json'), JSON.stringify({ commit, code: 'PORTAL_LAB_CLEANUP',
        teardownVerified: false, at: new Date().toISOString() }));
    }
  };
  const integration = createLivePortal(config);
  assert.equal((await integration.step(job)).phase, 'delivery-blocked');
  assert.equal((await integration.step({ ...job, inLane: false })).phase, 'delivery-blocked');
  assert.equal((await integration.step({ ...job, inLane: false })).phase, 'delivery-blocked');
  assert.deepEqual(calls, ['validate', 'recover']);
});

test('preserves concurrent local changes before staging and does not validate or publish', async t => {
  const { job, target, calls, config, git } = await setup(t);
  await writeFile(target, '[]\n\n');
  assert.equal((await createLivePortal(config).step(job)).phase, 'delivery-blocked');
  assert.equal(await git('rev-parse', 'HEAD'), job.prepared.head);
  assert.equal(await git('diff', '--cached', '--name-only'), '');
  assert.deepEqual(calls, []);
});
