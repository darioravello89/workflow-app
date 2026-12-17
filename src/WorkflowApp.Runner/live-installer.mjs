import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, link, lstat, mkdir, mkdtemp, open, readFile, realpath, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const modulePath = fileURLToPath(import.meta.url);
const exeName = 'XGestion2_Installer.exe';
const embeddedJar = '2.02.189.jar';
const id = /^[a-f0-9]{24}$/;
const commitId = /^[a-f0-9]{40}$/;
const sha = /^[a-f0-9]{64}$/;
const unknown = { state: 'unknown' };
const fail = reason => new Error(`XGESTION_INSTALLER_${reason}`);
const validSize = length => Number.isSafeInteger(length) && length > 0;
const matches = (first, second) => first.sha256 === second.sha256 && first.sizeBytes === second.sizeBytes;

function localPath(value) {
  if (typeof value !== 'string' || !isAbsolute(value) || /^[\\/]{2}|[\r\n\0]/.test(value))
    throw fail('PATH_INVALID');
  return resolve(value);
}

function samePath(left, right) {
  return typeof left === 'string' && typeof right === 'string' && relative(left, right) === '';
}

function outside(root, path) {
  const suffix = relative(root, path);
  return suffix === '..' || suffix.startsWith(`..${sep}`) || isAbsolute(suffix);
}

function scopeFor(scope) {
  const { cardId, entryActionId, qaCommentId, qaListId, branch, commit, owner } = scope;
  if (![cardId, entryActionId, qaListId].every(value => id.test(value ?? '')) ||
      (qaCommentId !== null && !id.test(qaCommentId ?? '')) ||
      branch !== 'release/189-lts' || !commitId.test(commit ?? '') || !/^[a-z0-9][a-z0-9_-]{1,80}$/.test(owner ?? ''))
    throw fail('SCOPE_INVALID');
  return { cardId, entryActionId, qaCommentId, qaListId, branch, commit, owner };
}

function requireArtifacts(scope, evidence) {
  const jar = evidence?.get('jar-seal');
  const qa = evidence?.get('qa-move');
  if (!jar || jar.branch !== scope.branch || jar.commit !== scope.commit || !sha.test(jar.sha256 ?? '') ||
      !validSize(jar.sizeBytes) || basename(jar.path ?? '') !== '2.02.189-lts.jar' ||
      qa?.cardId !== scope.cardId || qa?.entryActionId !== scope.entryActionId || qa?.listId !== scope.qaListId ||
      qa?.commit !== scope.commit || qa?.sha256 !== jar.sha256 || !id.test(qa?.commentId ?? ''))
    throw fail('QA_OR_JAR_UNVERIFIED');
  return { jar: { path: localPath(jar.path), sha256: jar.sha256, sizeBytes: jar.sizeBytes }, qaCommentId: qa.commentId };
}

async function regularFile(path) {
  const info = await lstat(path);
  if (!info.isFile() || !samePath(await realpath(path), path)) throw fail('FILE_INVALID');
  return info;
}

async function optionalJson(path) {
  try {
    if ((await regularFile(path)).size > 1024 * 1024) throw fail('RECEIPT_INVALID');
    return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function writeExclusive(path, data) {
  const tmp = `${path}.${randomUUID()}.tmp`;
  const file = await open(tmp, 'wx', 0o600);
  try {
    await file.writeFile(JSON.stringify(data, null, 2) + '\n');
    await file.sync();
  } finally { await file.close(); }
  try { await link(tmp, path); }
  finally { await unlink(tmp); }
}

async function hashFile(path) {
  const first = await regularFile(path);
  const hash = createHash('sha256');
  let sizeBytes = 0;
  let signature = '';
  for await (const buffer of createReadStream(path)) {
    if (sizeBytes === 0) signature = buffer.subarray(0, 2).toString('ascii');
    sizeBytes += buffer.length;
    hash.update(buffer);
  }
  const last = await regularFile(path);
  if (!validSize(sizeBytes) || sizeBytes !== first.size || first.size !== last.size ||
      first.ino !== last.ino || first.mtimeMs !== last.mtimeMs) throw fail('FILE_CHANGED');
  return { sha256: hash.digest('hex'), sizeBytes, signature };
}

function verifiedSnapshot(snapshot, config, released) {
  const { scope, buildRoot, developmentRoot } = config;
  const resources = snapshot?.installerInputs;
  const required = ['Instalador/jdk-17.0.12_windows-x64_bin.msi', 'Instalador/mysql-5.7.44-winx64.zip',
    'Instalador/mysql-workbench-community-6.3.10-winx64.msi'];
  if (snapshot?.kind !== 'xsoft-build-worktree-v1' || snapshot.repoId !== 'xgestion' ||
      snapshot.owner !== scope.owner || snapshot.branch !== scope.branch || snapshot.commit !== scope.commit ||
      !samePath(snapshot.receipt, config.snapshot) || !samePath(snapshot.repoRoot, buildRoot) ||
      !samePath(snapshot.developmentRoot, developmentRoot) || snapshot.developmentCheckoutReleased !== true ||
      snapshot.buildCheckoutReleased !== released || !outside(developmentRoot, buildRoot) ||
      !outside(localPath(snapshot.commonGitDir), buildRoot) ||
      !outside(buildRoot, config.jar.path) || !outside(developmentRoot, config.jar.path) ||
      resources?.kind !== 'xsoft-installer-inputs-v1' || !samePath(resources.repoRoot, buildRoot) ||
      resources.owner !== scope.owner || resources.branch !== scope.branch || resources.commit !== scope.commit ||
      !sha.test(resources.issSha256 ?? '') || resources.files?.length !== required.length ||
      !required.every(path => resources.files.some(file => file.path === path && sha.test(file.sha256 ?? '') && validSize(file.sizeBytes))))
    throw fail('FREEZE_UNVERIFIED');
}

function childEnvironment(workflowScript) {
  const permitted = new Set(['APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
    'COMSPEC', 'OS', 'PATH', 'PATHEXT', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'TMP',
    'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS']);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => permitted.has(key.toUpperCase())));
  env.XSOFT_WORKFLOW_ROOT = dirname(workflowScript);
  return env;
}

async function executeLocal(executable, args, { cwd, env, log }) {
  const file = await open(log, 'a', 0o600);
  try {
    return await new Promise((resolveResult, reject) => {
      const child = spawn(executable, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let excess = false;
      let logs = Promise.resolve();
      const append = chunk => { logs = logs.then(() => file.write(chunk)); logs.catch(() => {}); };
      child.stdout.on('data', chunk => {
        append(chunk);
        if (stdout.length + chunk.length > 4 * 1024 * 1024) excess = true;
        if (!excess) stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', append);
      child.once('error', reject);
      child.once('close', code => logs.then(() => resolveResult({ code: excess ? -1 : code, stdout }), reject));
    });
  } finally { await file.close(); }
}

function readSuccessOutput(output, filename, sha256) {
  const printed = output.split(/\r?\n/).filter(line => line.startsWith('Instalador generado: '));
  return printed.length === 1 && samePath(printed[0].slice('Instalador generado: '.length).trim(), filename) &&
    /^Version de archivo: 2\.1\.189\.0\s*$/m.test(output) &&
    output.split(/\r?\n/).some(line => line.trim().toLowerCase() === `sha-256: ${sha256}`);
}

function capturesMatch(snapshot, captures) {
  return snapshot.captures?.length === captures.length && captures.every(capture =>
    snapshot.captures.some(previous => previous.artifactId === capture.artifactId &&
      samePath(previous.path, capture.path) && matches(previous, capture)));
}

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

export async function runXGestionInstaller(config, directory, mode = 'build', execute = executeLocal) {
  const { scope, jar, snapshot, buildRoot, developmentRoot, powershell, workflowScript, compilerPath, unpackerPath } = config;
  const claiming = mode === 'resume' ? 'resume-host.json' : 'host.json';
  await writeExclusive(join(directory, claiming), { pid: process.pid, startedAt: new Date().toISOString(), mode, ...scope });
  const log = join(directory, 'installer.log');
  const env = childEnvironment(workflowScript);
  const optionsAt = cwd => ({ cwd, env, log });
  const ps = (file, args, cwd) => execute(powershell, ['-NoProfile', '-NonInteractive', '-File', file, ...args], optionsAt(cwd));
  const sourceExe = join(buildRoot, 'Instalador', exeName);
  const output = join(directory, exeName);
  const read = name => optionalJson(join(directory, name));
  const save = (name, data) => writeExclusive(join(directory, name), data);
  const exitFile = 'build-exit.json';
  try {
    if (!outside(buildRoot, directory) || !outside(developmentRoot, directory)) throw fail('CAPTURE_INSIDE_CHECKOUT');
    for (const tool of [powershell, workflowScript, compilerPath, unpackerPath]) await regularFile(tool);
    if (!matches(await hashFile(jar.path), jar)) throw fail('JAR_CHANGED');
    const verifyInput = join(directory, 'worktree-verify-input.json');
    if (mode === 'build') await save('worktree-verify-input.json', { receipt: snapshot, owner: scope.owner, commit: scope.commit });
    const worktree = async () => {
      const result = await ps(workflowScript, ['build-worktree', 'verify', '--input', verifyInput], developmentRoot);
      if (result.code !== 0) throw fail('FREEZE_UNVERIFIED');
      return JSON.parse(result.stdout.replace(/^\uFEFF/, ''));
    };
    let exit = await read(exitFile);
    if (mode === 'build') {
      if (exit) throw fail('DUPLICATE_BUILD');
      const prior = await worktree();
      verifiedSnapshot(prior, config, false);
      const generator = join(buildRoot, 'scripts', 'fatjar', 'compilar-fat-jar.ps1');
      if (!samePath(prior.generator?.file, generator)) throw fail('BUILD_GENERATOR_INVALID');
      await regularFile(generator);
      const started = Date.now();
      await save('build-intent.json', { pid: process.pid, started, ...scope, jarSha256: jar.sha256 });
      const result = await ps(generator, ['-Instalador', '-SinSubirDrive', '-LtsJarPath', jar.path,
        '-CompilerPath', compilerPath], buildRoot);
      if (result.code !== 0) {
        await save(exitFile, { code: result.code, started, ...scope });
        throw fail('BUILD_FAILED');
      }
      const built = await hashFile(sourceExe);
      if (built.signature !== 'MZ' || (await regularFile(sourceExe)).mtimeMs < started ||
          !readSuccessOutput(result.stdout, sourceExe, built.sha256)) throw fail('BUILD_OUTPUT_UNVERIFIED');
      exit = { ...scope, code: 0, started, built, finishedAt: new Date().toISOString() };
      await save(exitFile, exit);
      verifiedSnapshot(await worktree(), config, false);
    }
    if (exit?.code !== 0 || exit.owner !== scope.owner || exit.commit !== scope.commit || !sha.test(exit.built?.sha256 ?? ''))
      throw fail('BUILD_NO_RETRY');

    let local = await read('payload-verified.json');
    if (!local) {
      if (!matches(await hashFile(sourceExe), exit.built)) throw fail('EXE_CHANGED');
      try { await copyFile(sourceExe, output, constants.COPYFILE_EXCL); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      const copied = await hashFile(output);
      if (!matches(copied, exit.built) || copied.signature !== 'MZ') throw fail('CAPTURE_MISMATCH');
      const staging = await mkdtemp(join(directory, 'payload-'));
      const payload = join(staging, '{app}', embeddedJar);
      const extracted = await execute(unpackerPath,
        ['-x', '-b', '-q', '-n', `-d${staging}`, output, `{app}\\${embeddedJar}`], optionsAt(staging));
      if (extracted.code !== 0 || !matches(await hashFile(payload), jar) ||
          !matches(await hashFile(output), exit.built) || !matches(await hashFile(jar.path), jar))
        throw fail('PAYLOAD_MISMATCH');
      local = { ...scope, path: output, ...copied, sourceJarSha256: jar.sha256, qaPublishedCommentId: config.qaCommentId,
        snapshot, verified: true, capturedAt: new Date().toISOString() };
      await save('payload-verified.json', local);
      try { await unlink(payload); await rmdir(dirname(payload)); await rmdir(staging); }
      catch { /* The private extraction is evidence and has no external effect. */ }
    }
    if (local.sourceJarSha256 !== jar.sha256 || local.commit !== scope.commit || local.owner !== scope.owner ||
        !samePath(local.path, output) || !matches(await hashFile(output), local) || !matches(await hashFile(jar.path), jar))
      throw fail('CAPTURE_MISMATCH');
    const captures = [{ artifactId: 'jar', ...jar },
      { artifactId: 'installer', path: output, sha256: local.sha256, sizeBytes: local.sizeBytes }];
    let released = await read('worktree-released.json');
    if (!released) {
      released = await worktree();
      if (released.buildCheckoutReleased !== true) {
        verifiedSnapshot(released, config, false);
        await save('worktree-release-intent.json', { receipt: snapshot, owner: scope.owner, commit: scope.commit, captures });
        const result = await ps(workflowScript, ['build-worktree', 'release', '--input',
          join(directory, 'worktree-release-intent.json')], developmentRoot);
        released = result.code === 0 ? JSON.parse(result.stdout.replace(/^\uFEFF/, '')) : await worktree();
      }
      verifiedSnapshot(released, config, true);
      if (!capturesMatch(released, captures)) throw fail('RELEASE_CAPTURES_UNVERIFIED');
      await save('worktree-released.json', released);
    }
    verifiedSnapshot(released, config, true);
    if (!capturesMatch(released, captures)) throw fail('RELEASE_CAPTURES_UNVERIFIED');
    const worktreeReleaseReceipt = join(directory, 'worktree-released.json');
    await save('sealed.json', { ...local, buildCheckoutReleased: true, worktreeReleaseReceipt });
  } catch (error) {
    const reason = /^XGESTION_INSTALLER_[A-Z_]+$/.test(error.message) ? error.message : 'XGESTION_INSTALLER_OUTCOME_UNCERTAIN';
    try { await save(`${mode}-failure.json`, { ...scope, reason, at: new Date().toISOString() }); } catch { /* Preserve first failure. */ }
    throw new Error(reason);
  }
}

async function launchLocal(config, directory, mode) {
  return new Promise((resolveLaunch, reject) => {
    const child = spawn(process.execPath, [modulePath, '--installer-host', directory, mode], {
      cwd: directory, detached: true, windowsHide: true, stdio: 'ignore', env: childEnvironment(config.workflowScript),
    });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolveLaunch(); });
  });
}

export function createXGestionInstaller({ stateDir, workflowScript, powershell, compilerPath, unpackerPath,
  snapshot, buildRoot, developmentRoot, launch = launchLocal }) {
  const root = localPath(stateDir);
  const tools = { powershell: localPath(powershell), workflowScript: localPath(workflowScript),
    compilerPath: localPath(compilerPath), unpackerPath: localPath(unpackerPath) };
  const pathFor = scope => join(root, scope.cardId, scope.entryActionId);
  async function stateFor(input, evidence) {
    const scope = scopeFor(input);
    const directory = pathFor(scope);
    const artifacts = requireArtifacts(scope, evidence);
    const jarReceipt = evidence.get('jar-seal');
    if (snapshot && jarReceipt.snapshot && !samePath(snapshot, jarReceipt.snapshot) ||
        buildRoot && jarReceipt.buildRoot && !samePath(buildRoot, jarReceipt.buildRoot))
      throw fail('FREEZE_CHANGED');
    const snapshotPath = localPath(snapshot ?? jarReceipt.snapshot);
    const frozen = localPath(buildRoot ?? jarReceipt.buildRoot);
    const development = localPath(developmentRoot ?? (await optionalJson(snapshotPath))?.developmentRoot);
    return { directory, config: { ...tools, ...artifacts, scope, snapshot: snapshotPath, buildRoot: frozen, developmentRoot: development } };
  }
  const provider = {
    async observe(step, input, evidence) {
      if (step !== 'installer-seal') return unknown;
      try {
        const { directory, config } = await stateFor(input, evidence);
        const read = filename => optionalJson(join(directory, filename));
        const intent = await read('intent.json');
        if (!intent) return { state: 'absent' };
        if (JSON.stringify(intent) !== JSON.stringify(config)) return unknown;
        const sealed = await read('sealed.json');
        if (sealed) {
          const released = await read('worktree-released.json');
          if (sealed.commit !== config.scope.commit || sealed.owner !== config.scope.owner ||
            sealed.sourceJarSha256 !== config.jar.sha256 || sealed.qaPublishedCommentId !== config.qaCommentId ||
            sealed.buildCheckoutReleased !== true || !samePath(sealed.path, join(directory, exeName)) ||
            sealed.verified !== true || !matches(await hashFile(sealed.path), sealed)) return unknown;
          verifiedSnapshot(released, config, true);
          if (!capturesMatch(released, [{ artifactId: 'jar', ...config.jar }, { artifactId: 'installer', ...sealed }])) return unknown;
          return { state: 'applied', receipt: sealed };
        }
        const [host, exit, resumed, failure] = await Promise.all(['host.json', 'build-exit.json',
          'resume-intent.json', 'build-failure.json'].map(read));
        if (exit?.code === 0 && !alive(host?.pid) && !resumed && !failure)
          return { state: 'absent', safeToRetry: true, reason: 'resume-without-compiling' };
        return unknown;
      } catch { return unknown; }
    },
    async apply(step, input, evidence) {
      if (step !== 'installer-seal') throw fail('STEP_UNSUPPORTED');
      const { directory, config } = await stateFor(input, evidence);
      if (!outside(config.buildRoot, directory) || !outside(config.developmentRoot, directory)) throw fail('CAPTURE_INSIDE_CHECKOUT');
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (!samePath(await realpath(directory), directory)) throw fail('STATE_INVALID');
      const intentPath = join(directory, 'intent.json');
      try { await writeExclusive(intentPath, config); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const observed = await provider.observe(step, input, evidence);
        if (observed.state === 'applied') return;
        if (observed.safeToRetry !== true) throw fail('NO_RETRY_UNVERIFIED');
        await writeExclusive(join(directory, 'resume-intent.json'), { ...config.scope, startedAt: new Date().toISOString() });
        return launch(config, directory, 'resume');
      }
      return launch(config, directory, 'build');
    },
  };
  return provider;
}

if (process.argv[1] && samePath(process.argv[1], modulePath) && process.argv[2] === '--installer-host') {
  try {
    const directory = localPath(process.argv[3]);
    await runXGestionInstaller(await optionalJson(join(directory, 'intent.json')), directory, process.argv[4]);
  } catch { process.exitCode = 1; }
}
