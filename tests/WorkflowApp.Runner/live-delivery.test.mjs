import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as delivery from '../../src/WorkflowApp.Runner/live-delivery.mjs';
import { openLiveRelease } from '../../src/WorkflowApp.Runner/live-release.mjs';

const { advanceLiveDelivery } = delivery;

const scope = {
  cardId: '1'.repeat(24), entryActionId: '2'.repeat(24), qaCommentId: '3'.repeat(24),
  qaListId: '4'.repeat(24), branch: 'release/189-lts', commit: 'a'.repeat(40), owner: 'ticket-25782-qa6',
  targets: { 'jar-drive': 'drive-jar', 'jar-ftps': 'ftps-jar',
    'installer-drive': 'drive-exe', 'installer-ftps': 'ftps-exe' },
};
const jar = { sha256: 'b'.repeat(64), sizeBytes: 93 };
const installer = { sha256: 'c'.repeat(64), sizeBytes: 201, sourceJarSha256: jar.sha256 };
const guide = { cardId: scope.cardId, entryActionId: scope.entryActionId, commentId: '5'.repeat(24), sha256: jar.sha256 };

function receipt(step) {
  const artifact = step.startsWith('installer-') ? installer : jar;
  const value = step.startsWith('qa-') ? guide : { ...artifact, branch: scope.branch };
  return { ...value, commit: scope.commit, ...scope.targets[step] &&
    { destination: scope.targets[step], readBackVerified: true },
  ...(step === 'qa-move' ? { listId: scope.qaListId, position: 70 } : {}) };
}

test('can verify FTPS while Chrome waits, gates QA on both, and never repeats QA after restart', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-delivery-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const done = new Map([['jar-seal', receipt('jar-seal')]]);
  const applied = [];
  let driveReady = false;
  let installerReady = false;
  let ignoreOldDestinations = false;
  const provider = {
    async observe(step) {
      if (ignoreOldDestinations && !step.startsWith('installer-')) assert.fail('The QA handoff is already verified.');
      if (done.has(step)) return { state: 'applied', receipt: done.get(step) };
      if ((step === 'jar-drive' && !driveReady) || (step === 'installer-seal' && !installerReady)) return { state: 'unknown' };
      return { state: 'absent' };
    },
    async apply(step) {
      applied.push(step);
      done.set(step, receipt(step));
      if (step === 'qa-comment') throw new Error('response lost after writing');
    },
  };
  const run = () => advanceLiveDelivery({ stateDir, scope, provider, authorize: () => true });
  assert.equal((await run()).qaVerified, false);
  assert.deepEqual(applied, ['jar-ftps']);
  driveReady = true;
  const partial = await run();
  assert.equal(partial.qaVerified, true);
  assert.equal(partial.complete, false);
  assert.deepEqual(applied, ['jar-ftps', 'jar-drive', 'qa-comment', 'qa-move']);
  installerReady = true;
  ignoreOldDestinations = true;
  const final = await run();
  assert.equal(final.complete, true);
  assert.equal(final.operations.find(op => op.step === 'qa-comment').attempts, 1);
  assert.deepEqual(applied.slice(4), ['installer-seal', 'installer-drive', 'installer-ftps']);
});

test('never issues an uncertain effect twice and rejects a proof from another destination', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-delivery-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const applied = [];
  const provider = {
    async observe(step) {
      if (step === 'jar-seal') return { state: 'applied', receipt: receipt(step) };
      if (step === 'jar-ftps') return { state: 'applied', receipt: { ...receipt(step), destination: 'foreign' } };
      return { state: 'absent' };
    },
    async apply(step) { applied.push(step); throw new Error('no response'); },
  };
  const run = () => advanceLiveDelivery({ stateDir, scope, provider, authorize: () => true });
  await run();
  const result = await run();
  assert.deepEqual(applied, ['jar-drive']);
  assert.equal(result.qaVerified, false);
  assert.equal(result.operations.find(op => op.step === 'jar-drive').reason, 'resultado-incierto');
});

test('admits a first iteration without substituting an intake id for missing QA feedback', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-delivery-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const first = { ...scope, qaCommentId: null };
  const provider = { observe: async step => ({ state: 'applied', receipt: receipt(step) }) };
  assert.equal((await advanceLiveDelivery({ stateDir, scope: first, provider })).complete, true);
  await assert.rejects(advanceLiveDelivery({ stateDir, scope: { ...first, qaCommentId: undefined }, provider }), /SCOPE_INVALID/);
  await assert.rejects(advanceLiveDelivery({ stateDir, scope, provider }), /SCOPE_CHANGED/);
});

test('a QA retest can reuse a sealed JAR without another checkout or publishing step', async t => {
  for (const attempt of ['', 'validation-retry', 'worktree-retry']) {
    await t.test(attempt || 'first attempt', checkPublishedJar(attempt));
  }
});

async function managedPublication(t, { installDirectory = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'workflow-published-jar-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, 'live');
  const runtimeDirectory = join(root, 'XGestion2');
  const branch = 'release/189';
  const name = '2.02.189.jar';
  const local = join(runtimeDirectory, name);
  const sidecar = `${local}.publicacion.json`;
  if (installDirectory) await mkdir(runtimeDirectory);

  async function publication(current, bytes) {
    const directory = join(stateDir, 'builds', current.cardId, current.entryActionId);
    await mkdir(directory, { recursive: true });
    const path = join(directory, name);
    await writeFile(path, bytes);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const releaseScope = { ...scope, ...current, branch, targets: { 'jar-drive': 'drive-jar', 'jar-ftps': name } };
    const proof = {
      ...releaseScope, commit: current.commit, sha256, sizeBytes: bytes.length,
      listId: scope.qaListId, commentId: guide.commentId, position: 70,
    };
    const calls = [];
    const state = { ftps: 'verified', offline: false };
    const adapters = Object.fromEntries(['jar-seal', 'jar-drive', 'jar-ftps', 'qa-comment', 'qa-move'].map(step => [step, {
      observe() {
        calls.push(step);
        assert.equal(state.offline, false, `Unexpected read of ${step}`);
        if (step === 'jar-ftps' && state.ftps !== 'verified')
          return { state: state.ftps === 'absent' ? 'absent' : 'unknown' };
        return { state: 'applied', receipt: { ...proof,
          ...(step === 'jar-seal' && { path }),
          ...(step === 'jar-drive' && { destination: 'drive-jar', revision: current.commit, readBackVerified: true }),
          ...(step === 'jar-ftps' && { destination: name, path: `/${name}`, readBackVerified: true }),
        } };
      },
      apply() { state.ftps = 'uncertain'; },
    }]));
    const release = await openLiveRelease({ stateDir, runtimeDirectory, adapters, authorize: () => true,
      plan: { directory, scope: releaseScope } });
    return { release, state, calls, path, source: { ...releaseScope, sha256 } };
  }

  const first = { cardId: scope.cardId, entryActionId: scope.entryActionId, commit: scope.commit };
  const second = { cardId: '8'.repeat(24), entryActionId: '9'.repeat(24), commit: 'f'.repeat(40) };
  return { stateDir, runtimeDirectory, local, sidecar, branch, first, second, publication,
    async latest() {
      const rows = await delivery.readLatestPublishedJars({ stateDir, runtimeDirectory });
      return rows.find(row => row.branch === branch);
    },
  };
}

test('archives a managed publication and reuses the verified local copy without a remote lookup', async t => {
  const f = await managedPublication(t);
  const old = Buffer.from('previous local JAR');
  await writeFile(f.local, old);
  const published = Buffer.from('new published JAR');
  const build = await f.publication(f.first, published);
  assert.equal((await build.release.step()).phase, 'delivered');
  assert.deepEqual(await readFile(f.local), published);
  const receipt = JSON.parse(await readFile(f.sidecar, 'utf8'));
  assert.equal(receipt.commit, f.first.commit);
  assert.equal(receipt.sha256, build.source.sha256);
  assert.equal(receipt.drive.revision, f.first.commit);
  assert.equal(receipt.ftps.path, '/2.02.189.jar');
  const previousSha = createHash('sha256').update(old).digest('hex');
  assert.deepEqual(await readFile(join(f.stateDir, 'runtime-backups', receipt.file, `${previousSha}.jar`)), old);

  const called = build.calls.slice();
  build.state.offline = true;
  const latest = await f.latest();
  assert.equal(latest.localJar.path, f.local);
  assert.equal(latest.drive.commit, f.first.commit);
  assert.equal(latest.ftps.commit, f.first.commit);
  await rm(build.path);
  const proof = await delivery.withPublishedJar({ stateDir: f.stateDir, source: build.source,
    runtimeDirectory: f.runtimeDirectory }, value => value);
  assert.equal(proof.jar.path, f.local);
  assert.deepEqual(build.calls, called);

  await writeFile(f.local, Buffer.alloc(published.length));
  const modified = await f.latest();
  assert.equal(modified.localJar.verified, false);
  assert.equal(modified.drive.commit, f.first.commit);
  assert.equal(modified.ftps.commit, f.first.commit);
  await assert.rejects(delivery.withPublishedJar({ stateDir: f.stateDir, source: build.source,
    runtimeDirectory: f.runtimeDirectory }, value => value), /LIVE_PUBLISHED_JAR_UNVERIFIED/);
});

test('uses a locally verified companion receipt above older journal entries', async t => {
  const f = await managedPublication(t);
  const initial = await f.publication(f.first, Buffer.from('previous native release'));
  await initial.release.step();
  const receipt = JSON.parse(await readFile(f.sidecar, 'utf8'));
  const published = Buffer.from('companion publication verified separately');
  const sha256 = createHash('sha256').update(published).digest('hex');
  await writeFile(f.local, published);
  await writeFile(f.sidecar, JSON.stringify({ ...receipt, commit: f.second.commit, sha256, sizeBytes: published.length,
    delivery: { cardId: f.second.cardId, entryActionId: f.second.entryActionId } }));
  const latest = await f.latest();
  assert.equal(latest.drive.commit, f.second.commit);
  assert.equal(latest.ftps.commit, f.second.commit);
  assert.equal(latest.localJar.verified, true);
});

test('reports a newer partial publication per destination and keeps the last copy confirmed in both', async t => {
  const f = await managedPublication(t);
  const old = Buffer.from('confirmed on both');
  const initial = await f.publication(f.first, old);
  await initial.release.step();
  const next = await f.publication(f.second, Buffer.from('first verified on Drive'));
  next.state.ftps = 'absent';
  assert.notEqual((await next.release.step()).phase, 'delivered');
  assert.deepEqual(await readFile(f.local), old);
  const partial = await f.latest();
  assert.equal(partial.localJar.commit, f.first.commit);
  assert.equal(partial.drive.commit, f.second.commit);
  assert.equal(partial.ftps.state, 'uncertain');
  assert.equal(partial.ftps.lastVerified.commit, f.first.commit);
  next.state.ftps = 'verified';
  assert.equal((await next.release.step()).phase, 'delivered');
  const latest = await f.latest();
  assert.equal(latest.localJar.commit, f.second.commit);
  assert.equal(latest.ftps.commit, f.second.commit);
});

test('retries only the local copy after QA when the final directory becomes available', async t => {
  const f = await managedPublication(t, { installDirectory: false });
  const build = await f.publication(f.first, Buffer.from('already verified on both destinations'));
  const waiting = await build.release.step();
  assert.equal(waiting.phase, 'delivery-blocked');
  assert.ok(build.calls.includes('qa-move'));
  const called = build.calls.slice();
  build.state.offline = true;
  await mkdir(f.runtimeDirectory);
  assert.equal((await build.release.step()).phase, 'delivered');
  assert.deepEqual(build.calls, called);
});

const checkPublishedJar = attempt => async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-app-retest-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const prior = { ...scope, branch: 'release/189' };
  const bytes = Buffer.from('verified JAR');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const source = { cardId: prior.cardId, entryActionId: prior.entryActionId, branch: prior.branch, commit: prior.commit, sha256 };
  const dir = join(stateDir, 'builds', prior.cardId, prior.entryActionId, attempt);
  const path = join(dir, '2.02.189.jar');
  await mkdir(dir, { recursive: true });
  await writeFile(path, bytes);
  const provider = { observe: async step => ({ state: 'applied', receipt: { ...receipt(step),
    sha256, sizeBytes: bytes.length, branch: prior.branch, ...(step === 'jar-seal' && { path }) } }) };
  const run = (input = source) => delivery.withPublishedJar({ stateDir, source: input }, proof => proof);
  await advanceLiveDelivery({ stateDir, scope: prior, provider: {
    observe: step => step === 'jar-ftps' ? { state: 'unknown' } : provider.observe(step),
  } });
  await assert.rejects(run(), /LIVE_PUBLISHED_JAR_UNVERIFIED/);
  await advanceLiveDelivery({ stateDir, scope: prior, provider });
  const proof = await run();
  assert.equal(proof.jar.path, path);
  assert.equal(proof.drive.sha256, sha256);
  assert.equal(proof.ftps.sha256, sha256);
  await delivery.withPublishedJar({ stateDir, source }, () =>
    assert.rejects(advanceLiveDelivery({ stateDir, scope: prior, provider }), { code: 'RECOVERY_BUSY' }));
  await assert.rejects(run({ ...source, sha256: 'f'.repeat(64) }), /LIVE_PUBLISHED_JAR_UNVERIFIED/);
  await writeFile(path, Buffer.from('changed bytes'));
  await assert.rejects(run(), /LIVE_PUBLISHED_JAR_UNVERIFIED/);
  await writeFile(path, bytes);
  const next = { ...prior, cardId: '8'.repeat(24), entryActionId: '9'.repeat(24), commit: 'f'.repeat(40) };
  await advanceLiveDelivery({ stateDir, scope: next, provider: { observe: async step => {
    const result = await provider.observe(step);
    return { ...result, receipt: { ...result.receipt, cardId: next.cardId, entryActionId: next.entryActionId,
      commit: next.commit } };
  } } });
  await assert.rejects(run(), /LIVE_PUBLISHED_JAR_UNVERIFIED/);
};
