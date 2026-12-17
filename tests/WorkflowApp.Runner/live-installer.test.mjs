import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createXGestionInstaller, runXGestionInstaller } from '../../src/WorkflowApp.Runner/live-installer.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const optionsFor = async (t, behavior = {}) => {
  const root = await mkdtemp(join(tmpdir(), 'wf-installer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const buildRoot = join(root, 'frozen');
  const developmentRoot = join(root, 'src');
  const commonGitDir = join(developmentRoot, '.git');
  const snapshot = join(commonGitDir, 'xsoft-build-worktrees', 'fixture', 'snapshot.json');
  const releaseOwner = 'workflowapp-25782-qa5-test';
  const stateDir = join(root, 'state');
  const scope = { cardId: 'a'.repeat(24), entryActionId: 'b'.repeat(24), qaCommentId: behavior.firstIteration ? null : 'c'.repeat(24),
    qaListId: 'd'.repeat(24), owner: releaseOwner, branch: 'release/189-lts', commit: 'f'.repeat(40) };
  const artifacts = join(root, 'jar');
  const jar = { path: join(artifacts, '2.02.189-lts.jar'), branch: scope.branch, commit: scope.commit, snapshot, buildRoot };
  const jarBytes = Buffer.from('old captured JAR');
  const exeBytes = Buffer.from('MZ known installer fixture');
  jar.sha256 = digest(jarBytes);
  jar.sizeBytes = jarBytes.length;
  const qa = { cardId: scope.cardId, entryActionId: scope.entryActionId, listId: scope.qaListId, commit: scope.commit,
    commentId: 'e'.repeat(24), sha256: jar.sha256 };
  await Promise.all([mkdir(artifacts), mkdir(dirname(snapshot), { recursive: true }),
    mkdir(join(buildRoot, 'scripts/fatjar'), { recursive: true }), mkdir(join(buildRoot, 'Instalador'), { recursive: true })]);
  const powershell = join(root, 'powershell.exe');
  const workflowScript = join(root, 'workflow.ps1');
  const compilerPath = join(root, 'ISCC.exe');
  const unpackerPath = join(root, 'innounp.exe');
  const generator = join(buildRoot, 'scripts/fatjar/compilar-fat-jar.ps1');
  await Promise.all([writeFile(jar.path, jarBytes), ...[powershell, workflowScript, compilerPath, unpackerPath, generator]
    .map(path => writeFile(path, 'fixture'))]);
  const inspected = { kind: 'xsoft-build-worktree-v1', repoId: 'xgestion', repoRoot: buildRoot, developmentRoot, commonGitDir,
    owner: scope.owner, branch: scope.branch, commit: scope.commit, receipt: snapshot,
    buildCheckoutReleased: false, developmentCheckoutReleased: true,
    authorityFile: join(dirname(snapshot), 'authority.json'),
    installerInputs: { kind: 'xsoft-installer-inputs-v1', repoRoot: buildRoot, owner: scope.owner,
      branch: scope.branch, commit: scope.commit, issSha256: '8'.repeat(64), files: [
        { path: 'Instalador/jdk-17.0.12_windows-x64_bin.msi', sha256: '1'.repeat(64), sizeBytes: 3 },
        { path: 'Instalador/mysql-5.7.44-winx64.zip', sha256: '2'.repeat(64), sizeBytes: 4 },
        { path: 'Instalador/mysql-workbench-community-6.3.10-winx64.msi', sha256: '3'.repeat(64), sizeBytes: 5 },
      ] },
    generator: { file: generator },
  };
  await writeFile(snapshot, JSON.stringify(inspected));
  const calls = [];
  const execute = async (command, args) => {
    if (command === unpackerPath) {
      assert.equal(args.at(-1), '{app}\\2.02.189.jar');
      const destination = args.find(value => value.startsWith('-d')).slice(2);
      await mkdir(join(destination, '{app}'));
      await writeFile(join(destination, '{app}', '2.02.189.jar'), behavior.wrongPayload ? 'different jar' : jarBytes);
      calls.push('extract');
      return { code: 0, stdout: '' };
    }
    const file = args[args.indexOf('-File') + 1];
    if (file === workflowScript) {
      const type = args[args.indexOf('build-worktree') + 1];
      const input = JSON.parse(await readFile(args.at(-1), 'utf8'));
      assert.equal(input.receipt, snapshot);
      assert.equal(input.owner, releaseOwner);
      calls.push(type);
      if (type === 'release') {
        assert.deepEqual(input.captures.map(capture => capture.artifactId), ['jar', 'installer']);
        inspected.buildCheckoutReleased = true;
        inspected.captures = input.captures;
      }
      return { code: 0, stdout: JSON.stringify(inspected) };
    }
    assert.equal(file, generator);
    assert.ok(args.includes('-Instalador') && args.includes('-SinSubirDrive') && !args.includes('-TestMode'));
    assert.equal(args[args.indexOf('-LtsJarPath') + 1], jar.path);
    const exe = join(buildRoot, 'Instalador', 'XGestion2_Installer.exe');
    await writeFile(exe, exeBytes);
    calls.push('build');
    return { code: behavior.buildFailed ? 1 : 0,
      stdout: `Instalador generado: ${exe}\nVersion de archivo: 2.1.189.0\nSHA-256: ${digest(exeBytes)}\n` };
  };
  const provider = createXGestionInstaller({ stateDir, snapshot, buildRoot, developmentRoot, powershell,
    workflowScript, compilerPath, unpackerPath, launch: async (config, directory, mode) => {
      if (behavior.interruptAfterBuild && mode === 'build') {
        const sha256 = digest(exeBytes);
        await Promise.all([
          writeFile(join(buildRoot, 'Instalador', 'XGestion2_Installer.exe'), exeBytes),
          writeFile(join(directory, 'host.json'), JSON.stringify({ pid: 2147483647 })),
          writeFile(join(directory, 'build-exit.json'), JSON.stringify({ code: 0, commit: scope.commit,
            owner: scope.owner, built: { sha256, sizeBytes: exeBytes.length, signature: 'MZ' } })),
          writeFile(join(directory, 'worktree-verify-input.json'), JSON.stringify({ receipt: snapshot, owner: scope.owner })),
        ]);
        calls.push('build');
        return;
      }
      return runXGestionInstaller(config, directory, mode, execute);
    } });
  return { provider, calls, scope, jar, qa, files: new Map([['jar-seal', jar], ['qa-move', qa]]) };
};

test('cannot create installer before verified QA and does not rerun a completed installer', async t => {
  const { provider, scope, files, calls, jar } = await optionsFor(t);
  assert.equal((await provider.observe('installer-seal', scope, new Map())).state, 'unknown');
  await assert.rejects(provider.apply('installer-seal', scope, new Map()), /QA/);
  assert.equal((await provider.observe('installer-seal', scope, files)).state, 'absent');
  await provider.apply('installer-seal', scope, files);
  const observed = await provider.observe('installer-seal', scope, files);
  assert.equal(observed.state, 'applied');
  assert.equal(observed.receipt.sourceJarSha256, jar.sha256);
  assert.equal(observed.receipt.buildCheckoutReleased, true);
  assert.ok(observed.receipt.path.endsWith('XGestion2_Installer.exe'));
  assert.deepEqual(calls, ['verify', 'build', 'verify', 'extract', 'verify', 'release']);
  await provider.apply('installer-seal', scope, files);
  assert.equal(calls.filter(call => call === 'build').length, 1);
});

test('rejects a wrong installer payload without releasing the freeze or repeating the build', async t => {
  const { provider, scope, files, calls } = await optionsFor(t, { wrongPayload: true });
  await assert.rejects(provider.apply('installer-seal', scope, files), /PAYLOAD/);
  assert.equal((await provider.observe('installer-seal', scope, files)).state, 'unknown');
  await assert.rejects(provider.apply('installer-seal', scope, files), /NO_RETRY/);
  assert.equal(calls.filter(call => call === 'build').length, 1);
  assert.ok(!calls.includes('release'));
});

test('resumes from an independently captured successful compiler exit without rerunning Inno', async t => {
  const { provider, scope, files, calls } = await optionsFor(t, { interruptAfterBuild: true });
  await provider.apply('installer-seal', scope, files);
  assert.equal((await provider.observe('installer-seal', scope, files)).safeToRetry, true);
  await provider.apply('installer-seal', scope, files);
  assert.equal((await provider.observe('installer-seal', scope, files)).state, 'applied');
  assert.deepEqual(calls, ['build', 'extract', 'verify', 'release']);
});

test('links a first-iteration installer to its actual post-QA comment', async t => {
  const { provider, scope, files, qa } = await optionsFor(t, { firstIteration: true });
  assert.equal((await provider.observe('installer-seal', scope, new Map())).state, 'unknown');
  await provider.apply('installer-seal', scope, files);
  const result = await provider.observe('installer-seal', scope, files);
  assert.equal(result.state, 'applied');
  assert.equal(result.receipt.qaCommentId, null);
  assert.equal(result.receipt.qaPublishedCommentId, qa.commentId);
});
