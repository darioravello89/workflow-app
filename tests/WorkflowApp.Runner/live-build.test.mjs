import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { createXGestionBuild, pinXGestionBuildTools, runXGestionBuild } from '../../src/WorkflowApp.Runner/live-build.mjs';

const scope = {
  cardId: '1'.repeat(24), entryActionId: '2'.repeat(24), qaCommentId: '3'.repeat(24),
  owner: 'workflowapp-25782-qa5', branch: 'release/189-lts', commit: '4'.repeat(40),
};

async function fixture(t, { corrupt = false, stop = false, buildScope = scope, onPrepare = async () => {}, onFat = async () => {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'workflow-app-build-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const developmentRoot = join(root, 'development');
  const repoRoot = join(root, 'build');
  const validationRoot = join(root, 'validation');
  const commonGitDir = join(developmentRoot, '.git');
  const stateDir = join(root, 'state');
  const snapshotDir = join(commonGitDir, 'xsoft-build-worktrees', '5'.repeat(64));
  const receipt = join(snapshotDir, 'snapshot.json');
  const authorityFile = join(snapshotDir, 'authority.json');
  const file = join(repoRoot, 'scripts', 'fatjar', 'compilar-fat-jar.ps1');
  const jar = join(repoRoot, 'dist', `2.02.${buildScope.branch.split('/')[1]}.jar`);
  const evidence = join(validationRoot, 'run');
  const args = ['-NoCopy', '-ReleaseBranch', buildScope.branch, '-ExpectedCommit', buildScope.commit,
    '-BatchId', buildScope.owner, '-WorktreeAuthorizationFile', authorityFile];
  const snapshot = { kind: 'xsoft-build-worktree-v1', repoId: 'xgestion',
    repoRoot, developmentRoot, commonGitDir, receipt, authorityFile, owner: buildScope.owner,
    branch: buildScope.branch, commit: buildScope.commit, developmentCheckoutReleased: true,
    buildCheckoutReleased: false, generator: { file, args } };
  await Promise.all([mkdir(developmentRoot), mkdir(repoRoot), mkdir(validationRoot)]);
  const calls = [];
  let launchCount = 0;
  const launch = async (config, directory) => {
    if (stop && launchCount++ === 0) return;
    return runXGestionBuild(config, directory, async (_, command, cwd, log) => {
      calls.push(command);
      if (command.includes('prepare')) await onPrepare(JSON.parse(await readFile(command.at(-1), 'utf8')), log);
      if (command.includes('prepare') || command.includes('verify')) return JSON.stringify(snapshot);
      if (command.includes('release')) {
        const { captures } = JSON.parse(await readFile(command.at(-1), 'utf8'));
        assert.deepEqual(await readFile(captures[0].path), await readFile(jar));
        return JSON.stringify({ ...snapshot, captures, buildCheckoutReleased: true });
      }
      assert.equal(cwd, repoRoot);
      assert.deepEqual(command.slice(3), [file, ...args, '-TestMode', 'auto']);
      await onFat(log);
      await mkdir(join(repoRoot, 'dist'), { recursive: true });
      await mkdir(evidence, { recursive: true });
      await writeFile(jar, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x01]));
      await writeFile(join(evidence, 'receipt.json'), JSON.stringify({
        status: 'passed', summary: { executed: corrupt ? 0 : 29, failures: 0, errors: 0, skipped: 1 },
        snapshot: { repoId: 'xgestion', repoRoot, branch: buildScope.branch, commit: buildScope.commit },
      }));
      return `FINAL_TEST_EVIDENCE=${evidence}\nFAT_JAR_PATH=${jar}\nNoCopy: artefacto verificado sin reemplazar JAR de instalacion ni recursos.\n`;
    });
  };
  const options = {
    stateDir, developmentRoot, validationRoot, powershell: join(root, 'pwsh.exe'),
    workflowScript: join(root, 'workflow.ps1'), route: () => ({ developmentRoot }), launch,
  };
  return { factory: () => createXGestionBuild(options), calls, jar, root, options };
}

test('seals the exact jar only after one successful FAT and verifies its copy after restart', async t => {
  const { factory, calls, jar } = await fixture(t);
  const worker = factory();
  assert.deepEqual(await worker.observe('jar-seal', scope), { state: 'absent' });
  await Promise.all([worker.apply('jar-seal', scope), factory().apply('jar-seal', scope)]);
  assert.equal(calls.filter(command => command.includes('-NoCopy')).length, 1);
  assert.equal(calls.length, 4);
  const { state, receipt } = await factory().observe('jar-seal', scope);
  assert.equal(state, 'applied');
  assert.equal(receipt.commit, scope.commit);
  assert.equal(receipt.installerPending, true);
  assert.equal(receipt.buildCheckoutReserved, true);
  assert.notEqual(receipt.path, jar);
  assert.deepEqual(await readFile(receipt.path), await readFile(jar));
  await writeFile(receipt.path, 'wrong artifact');
  assert.equal((await factory().observe('jar-seal', scope)).state, 'unknown');
  await factory().apply('jar-seal', scope);
  assert.equal(calls.length, 4);
});

test('can resume an intent whose helper never claimed it but preserves the exact original scope', async t => {
  const { factory, calls } = await fixture(t, { stop: true });
  await factory().apply('jar-seal', scope);
  const recovered = factory();
  assert.deepEqual(await recovered.observe('jar-seal', scope), { state: 'absent', safeToRetry: true });
  await assert.rejects(recovered.apply('jar-seal', { ...scope, commit: '6'.repeat(40) }), /SCOPE_CHANGED/);
  assert.equal(calls.length, 0);
  await recovered.apply('jar-seal', scope);
  assert.equal((await recovered.observe('jar-seal', scope)).state, 'applied');
  assert.equal(calls.filter(command => command.includes('-NoCopy')).length, 1);
});

test('never starts a second FAT for another entry of the same release SHA', async t => {
  const { factory, calls } = await fixture(t);
  await factory().apply('jar-seal', scope);
  const next = { ...scope, entryActionId: '7'.repeat(24), owner: 'different-owner' };
  assert.equal((await factory().observe('jar-seal', next)).state, 'unknown');
  await assert.rejects(factory().apply('jar-seal', next), /COMMIT_OWNED/);
  assert.equal(calls.filter(command => command.includes('-NoCopy')).length, 1);
});

test('retries one proved validation exit, archives its evidence and never retries the retry', async t => {
  const { factory, calls, options } = await fixture(t, { onFat: async () => {
    throw Object.assign(new Error('XGESTION_BUILD_COMMAND_FAILED'), { validationFailed: true });
  } });
  const worker = createXGestionBuild({ ...options, processEnded: () => true });
  await assert.rejects(worker.apply('jar-seal', scope), /COMMAND_FAILED/);
  assert.deepEqual(await worker.observe('jar-seal', scope), { state: 'absent', safeToRetry: true });
  await assert.rejects(worker.apply('jar-seal', scope), /COMMAND_FAILED/);
  assert.equal((await worker.observe('jar-seal', scope)).state, 'unknown');
  assert.equal((await worker.buildProgress(scope)).validationFailed, true);
  await worker.apply('jar-seal', scope);
  assert.equal(calls.filter(command => command.includes('-NoCopy')).length, 2);
  const original = join(options.stateDir, scope.cardId, scope.entryActionId);
  assert.equal(JSON.parse(await readFile(join(original, 'phase.json'))).phase, 'blocked');
  assert.equal(JSON.parse(await readFile(join(original, 'validation-retry', 'phase.json'))).phase, 'blocked');
  assert.equal((await factory().observe('jar-seal', scope)).state, 'unknown');
});

test('does not restart a validation attempt if its host may still be running', async t => {
  const { factory, calls } = await fixture(t, { onFat: async () => {
    throw Object.assign(new Error('XGESTION_BUILD_COMMAND_FAILED'), { validationFailed: true });
  } });
  const worker = factory();
  await assert.rejects(worker.apply('jar-seal', scope), /COMMAND_FAILED/);
  assert.equal((await worker.observe('jar-seal', scope)).state, 'unknown');
  await worker.apply('jar-seal', scope);
  assert.equal(calls.filter(command => command.includes('-NoCopy')).length, 1);
});

test('uses the authorized alternate worktree once after a verified reservation conflict before FAT', async t => {
  const rejected = new Error('XGESTION_BUILD_COMMAND_FAILED');
  const { calls, options, root } = await fixture(t, { async onPrepare(input, log) {
    if (!input.buildRoot) {
      await writeFile(log, '{"code":"BUILD_WORKTREE_BUSY","message":"La copia está reservada a otra entrega."}\n');
      throw rejected;
    }
    assert.equal(input.buildRoot, join(root, 'build'));
  } });
  const retryOptions = { ...options, retryBuildRoot: join(root, 'build'), processEnded: () => true };
  await assert.rejects(createXGestionBuild(options).apply('jar-seal', scope), /COMMAND_FAILED/);
  assert.equal((await createXGestionBuild(options).observe('jar-seal', scope)).state, 'unknown');
  const recovered = createXGestionBuild(retryOptions);
  const firstAttempt = join(options.stateDir, scope.cardId, scope.entryActionId);
  assert.equal((await createXGestionBuild({ ...retryOptions, processEnded: () => false }).observe('jar-seal', scope)).state, 'unknown');
  await writeFile(join(firstAttempt, 'verify.json'), '{}');
  assert.equal((await recovered.observe('jar-seal', scope)).state, 'unknown');
  await rm(join(firstAttempt, 'verify.json'));
  assert.deepEqual(await recovered.observe('jar-seal', scope), { state: 'absent', safeToRetry: true });
  await recovered.apply('jar-seal', scope);
  assert.equal((await createXGestionBuild(retryOptions).observe('jar-seal', scope)).state, 'applied');
  assert.equal((await createXGestionBuild(options).observe('jar-seal', scope)).state, 'unknown');
  await recovered.apply('jar-seal', scope);
  assert.equal(calls.filter(command => command.includes('prepare')).length, 2);
  assert.equal(calls.filter(command => command.includes('-NoCopy')).length, 1);
});

test('passes two occupied copies and resumes the frozen delivery once in the next authorized worktree', async t => {
  const rejected = new Error('XGESTION_BUILD_COMMAND_FAILED');
  const { calls, options, root } = await fixture(t, { async onPrepare(input, log) {
    if (!input.buildRoot || input.buildRoot === join(root, 'busy')) {
      await writeFile(log, '{"code":"BUILD_WORKTREE_BUSY","message":"La copia está reservada a otra entrega."}\n');
      throw rejected;
    }
    assert.equal(input.buildRoot, join(root, 'build'));
  } });
  const old = { ...options, retryBuildRoot: join(root, 'busy'), processEnded: () => true };
  await assert.rejects(createXGestionBuild(old).apply('jar-seal', scope), /COMMAND_FAILED/);
  await assert.rejects(createXGestionBuild(old).apply('jar-seal', scope), /COMMAND_FAILED/);
  assert.equal((await createXGestionBuild(old).buildProgress(scope)).reason, 'BUILD_WORKTREE_BUSY');
  const settings = { ...old, retryBuildRoots: [join(root, 'build')] };
  const resumed = createXGestionBuild(settings);
  assert.deepEqual(await resumed.observe('jar-seal', scope), { state: 'absent', safeToRetry: true });
  await resumed.apply('jar-seal', scope);
  const result = await createXGestionBuild(settings).observe('jar-seal', scope);
  assert.equal(result.state, 'applied');
  assert.equal(result.receipt.buildRoot, join(root, 'build'));
  assert.equal(result.receipt.commit, scope.commit);
  await resumed.apply('jar-seal', scope);
  assert.equal(calls.filter(command => command.includes('prepare')).length, 3);
  assert.equal(calls.filter(command => command.includes('-NoCopy')).length, 1);
});

test('recovers once when the toolchain changes during validation of the alternate worktree', async t => {
  const rejected = new Error('XGESTION_BUILD_COMMAND_FAILED');
  let validationRuns = 0;
  const { options, root } = await fixture(t, {
    async onPrepare(input, log) {
      if (!input.buildRoot) {
        await writeFile(log, '{"code":"BUILD_WORKTREE_BUSY","message":"La copia está reservada a otra entrega."}\n');
        throw rejected;
      }
    },
    async onFat(log) {
      if (++validationRuns === 1) {
        await writeFile(log, '{"code":"VALIDATION_CHANGED","message":"Los insumos cambiaron durante las pruebas."}\n');
        throw rejected;
      }
    },
  });
  const worker = createXGestionBuild({ ...options, retryBuildRoot: join(root, 'build'), processEnded: () => true });
  await assert.rejects(worker.apply('jar-seal', scope), /COMMAND_FAILED/);
  await assert.rejects(worker.apply('jar-seal', scope), /COMMAND_FAILED/);
  assert.deepEqual(await worker.observe('jar-seal', scope), { state: 'absent', safeToRetry: true });
  await worker.apply('jar-seal', scope);
  const result = await worker.observe('jar-seal', scope);
  assert.equal(result.state, 'applied');
  assert.equal(result.receipt.buildRoot, join(root, 'build'));
  assert.equal(validationRuns, 2);
  await worker.apply('jar-seal', scope);
  assert.equal(validationRuns, 2);
});

test('keeps the validator and Ant configuration fixed if the shared checkout changes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workflow-toolchain-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'shared', 'mcp', 'workflow');
  await mkdir(join(source, 'src'), { recursive: true });
  await mkdir(join(source, 'scripts'));
  await mkdir(join(source, 'validation'));
  const entry = join(source, 'workflow.ps1');
  const helper = join(source, 'src', 'build-worktree.mjs');
  await writeFile(entry, 'shared wrapper');
  await writeFile(helper, 'before');
  await writeFile(join(source, 'validation', 'catalog.json'), '{}');
  await writeFile(join(source, 'scripts', 'validation-ant.ps1'), 'ant controls');
  await writeFile(join(source, '.env.local'), 'private fixture');
  const initial = await pinXGestionBuildTools(entry);
  assert.equal(initial, await pinXGestionBuildTools(entry));
  assert.equal(resolve(dirname(initial), '../../..'), root);
  await assert.rejects(readFile(join(dirname(initial), '.env.local')), { code: 'ENOENT' });
  await writeFile(helper, 'after');
  const next = await pinXGestionBuildTools(entry);
  assert.notEqual(next, initial);
  assert.equal(await readFile(join(dirname(initial), 'src', 'build-worktree.mjs'), 'utf8'), 'before');
  assert.equal(await readFile(join(dirname(next), 'src', 'build-worktree.mjs'), 'utf8'), 'after');
});

test('rejects a zero-test validation receipt and keeps the build reserved', async t => {
  const { factory, calls } = await fixture(t, { corrupt: true });
  await assert.rejects(factory().apply('jar-seal', scope), /VALIDATION/);
  assert.equal((await factory().observe('jar-seal', scope)).state, 'unknown');
  await factory().apply('jar-seal', scope);
  assert.equal(calls.filter(command => command.includes('-NoCopy')).length, 1);
  assert.equal((await factory().observe('installer-seal', scope)).state, 'unknown');
});

test('releases a non-LTS worktree after capturing its only required artifact', async t => {
  const buildScope = { ...scope, branch: 'release/189' };
  const { factory, calls } = await fixture(t, { buildScope });
  await factory().apply('jar-seal', buildScope);
  const result = await factory().observe('jar-seal', buildScope);
  assert.equal(result.state, 'applied');
  assert.equal(result.receipt.installerPending, false);
  assert.equal(result.receipt.buildCheckoutReserved, false);
  assert.equal(calls.filter(command => command.includes('release')).length, 1);
});

test('seals a first-iteration FAT using its admission and an explicit null QA return', async t => {
  const first = { ...scope, qaCommentId: null };
  const { factory, calls } = await fixture(t, { buildScope: first });
  await factory().apply('jar-seal', first);
  const result = await factory().observe('jar-seal', first);
  assert.equal(result.state, 'applied');
  assert.equal(result.receipt.qaCommentId, null);
  assert.equal(calls.filter(command => command.includes('-NoCopy')).length, 1);
  await assert.rejects(factory().observe('jar-seal', { ...first, qaCommentId: undefined }), /SCOPE_INVALID/);
});

test('reports the verified preparation and compilation only for the live admission', async t => {
  const freezing = Promise.withResolvers();
  const ready = Promise.withResolvers();
  const compiling = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const { factory } = await fixture(t, { onPrepare: () => { freezing.resolve(); return ready.promise; },
    onFat: () => { compiling.resolve(); return finish.promise; } });
  const run = factory().apply('jar-seal', scope);
  try {
    await freezing.promise;
    const prepared = await factory().buildProgress(scope);
    assert.equal(prepared.phase, 'freeze');
    assert.equal(Number.isFinite(Date.parse(prepared.startedAt)), true);
    assert.equal(await factory().buildProgress({ ...scope, commit: 'f'.repeat(40) }), null);
    ready.resolve();
    await compiling.promise;
    assert.equal((await factory().buildProgress(scope)).phase, 'fat_running');
  } finally {
    ready.resolve();
    finish.resolve();
    await run;
  }
  assert.equal(await factory().buildProgress(scope), null);
});

test('shows a process the current runner just spawned before its native journal appears', async t => {
  const { options } = await fixture(t);
  const worker = createXGestionBuild({ ...options, launch: async () => process.pid });
  await worker.apply('jar-seal', scope);
  assert.equal((await worker.buildProgress(scope)).phase, 'freeze');
  assert.equal(await createXGestionBuild(options).buildProgress(scope), null);
  assert.equal(await worker.buildProgress({ ...scope, owner: 'another-admission' }), null);
});
