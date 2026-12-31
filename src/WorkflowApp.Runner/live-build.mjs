import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, link, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const modulePath = fileURLToPath(import.meta.url);
const trelloId = /^[a-f0-9]{24}$/;
const gitSha = /^[a-f0-9]{40}$/;
const releaseBranch = /^release\/(\d{3})(-lts)?$/;
const ownerPattern = /^[a-z0-9][a-z0-9_-]{1,80}$/;
const validationExit = /^\s*\{"code":"VALIDATION_(?:NATIVE_FAILED|CHANGED)",/m;
const changedInputs = /^\s*\{"code":"VALIDATION_CHANGED",/m;
const maxRetryWorktrees = 3;
const validationRetry = 'validation-retry';
const worktreeRetryName = index => index === 1 ? 'worktree-retry' : `worktree-retry-${index}`;
export const buildAttemptDirectories = Object.freeze(['', validationRetry,
  ...Array.from({ length: maxRetryWorktrees }, (_, index) => {
    const folder = worktreeRetryName(index + 1);
    return [folder, join(folder, validationRetry)];
  }).flat(),
]);

function identity(scope) {
  const { cardId, entryActionId, qaCommentId, owner, branch, commit, ltsBatchId, ltsBatchMode } = scope;
  if (![cardId, entryActionId].every(value => trelloId.test(value ?? '')) ||
      (qaCommentId !== null && !trelloId.test(qaCommentId ?? '')) ||
      !ownerPattern.test(owner ?? '') || !releaseBranch.test(branch ?? '') || !gitSha.test(commit ?? ''))
    throw new Error('XGESTION_BUILD_SCOPE_INVALID');
  const batched = ltsBatchId !== undefined || ltsBatchMode !== undefined;
  const publishedSnapshot = scope.publishedSnapshot === true || Array.isArray(scope.ltsMembers);
  if (batched && (branch !== 'release/189-lts' || !/^[a-f0-9]{64}$/.test(ltsBatchId ?? '') ||
    !['drive-qa', 'batch-final'].includes(ltsBatchMode))) throw new Error('XGESTION_BUILD_SCOPE_INVALID');
  if (publishedSnapshot && ltsBatchMode !== 'batch-final') throw new Error('XGESTION_BUILD_SCOPE_INVALID');
  return { cardId, entryActionId, qaCommentId, owner, branch, commit, ...(batched && { ltsBatchId, ltsBatchMode }),
    ...(publishedSnapshot && { publishedSnapshot: true }) };
}

const driveOnly = scope => scope.ltsBatchMode === 'drive-qa';

function preparation(scope, developmentRoot, buildRoot) {
  return { repoId: 'xgestion', developmentRoot, owner: scope.owner, branch: scope.branch, commit: scope.commit,
    ...(driveOnly(scope) && { deliveryMode: 'drive-qa' }), ...(scope.publishedSnapshot && { publishedSnapshot: true }),
    ...(buildRoot && { buildRoot }) };
}

function absolute(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || /[\r\n\0]/.test(path))
    throw new Error('XGESTION_BUILD_PATH_INVALID');
  return resolve(path);
}

function samePath(left, right) {
  return typeof left === 'string' && typeof right === 'string' && relative(left, right) === '';
}

function isWithin(root, target) {
  const suffix = relative(root, target);
  return suffix !== '' && !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith(`..${sep}`);
}

async function regularFile(path) {
  const information = await lstat(path);
  if (!information.isFile() || !samePath(await realpath(path), path))
    throw new Error('XGESTION_BUILD_FILE_INVALID');
  return information;
}

async function readJson(path) {
  try {
    if ((await regularFile(path)).size > 16 * 1024 * 1024) throw new Error('XGESTION_BUILD_RECEIPT_TOO_LARGE');
    return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function writeExclusive(path, data) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(data, null, 2));
    await handle.sync();
  } finally { await handle.close(); }
  try { await link(temporary, path); }
  finally { await unlink(temporary); }
}

async function writeSnapshot(path, data) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeExclusive(temporary, data);
  await rename(temporary, path);
}

async function fingerprint(path) {
  const first = await regularFile(path);
  const hash = createHash('sha256');
  let sizeBytes = 0;
  for await (const bytes of createReadStream(path)) {
    sizeBytes += bytes.length;
    hash.update(bytes);
  }
  const last = await regularFile(path);
  if (sizeBytes !== first.size || first.ino !== last.ino || first.mtimeMs !== last.mtimeMs || first.size !== last.size)
    throw new Error('XGESTION_BUILD_FILE_CHANGED');
  return { sizeBytes, sha256: hash.digest('hex') };
}

function digestMatches(proof, receipt) {
  return proof.sizeBytes > 0 && proof.sizeBytes === receipt.sizeBytes && proof.sha256 === receipt.sha256;
}

function marker(output, name) {
  const lines = output.split(/\r?\n/).filter(line => line.startsWith(`${name}=`));
  if (lines.length !== 1) throw new Error('XGESTION_BUILD_OUTPUT_UNVERIFIED');
  return absolute(lines[0].slice(name.length + 1));
}

function verifyReservation(snapshot, scope, developmentRoot) {
  if (snapshot.kind !== 'xsoft-build-worktree-v1' || snapshot.repoId !== 'xgestion' ||
      snapshot.owner !== scope.owner || snapshot.commit !== scope.commit || snapshot.branch !== scope.branch ||
      snapshot.deliveryMode !== (driveOnly(scope) ? 'drive-qa' : undefined) ||
      snapshot.publishedSnapshot !== scope.publishedSnapshot ||
      snapshot.buildCheckoutReleased !== false || snapshot.developmentCheckoutReleased !== true ||
      !samePath(snapshot.developmentRoot, developmentRoot))
    throw new Error('XGESTION_BUILD_RESERVATION_INVALID');
  const buildRoot = absolute(snapshot.repoRoot);
  const receipt = absolute(snapshot.receipt);
  const authority = absolute(snapshot.authorityFile);
  if (samePath(buildRoot, developmentRoot) || isWithin(developmentRoot, buildRoot) ||
      !isWithin(join(absolute(snapshot.commonGitDir), 'xsoft-build-worktrees'), receipt) ||
      !samePath(authority, join(dirname(receipt), 'authority.json')))
    throw new Error('XGESTION_BUILD_ISOLATION_INVALID');
  return { buildRoot, receipt, authority };
}

function verifyValidation(validation, config, buildRoot) {
  const { scope } = config;
  const { snapshot, summary } = validation ?? {};
  if (validation?.status !== 'passed' || !Number.isSafeInteger(summary?.executed) || summary.executed < 1 ||
      summary.failures !== 0 || summary.errors !== 0 || snapshot?.repoId !== 'xgestion' ||
      snapshot.commit !== scope.commit || snapshot.branch !== scope.branch || !samePath(snapshot.repoRoot, buildRoot))
    throw new Error('XGESTION_BUILD_VALIDATION_UNVERIFIED');
}

function confirmsRelease(release, receipt) {
  if (release?.buildCheckoutReleased !== true || release.owner !== receipt.owner ||
      release.branch !== receipt.branch || release.commit !== receipt.commit ||
      !samePath(release.receipt, receipt.snapshot) || !samePath(release.repoRoot, receipt.buildRoot)) return false;
  const capture = release.captures?.find(artifact => artifact.artifactId === 'jar');
  return Boolean(capture && samePath(capture.path, receipt.path) && digestMatches(capture, receipt));
}

function childEnvironment(config) {
  const runtimeKeys = new Set(['APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
    'COMSPEC', 'OS', 'PATH', 'PATHEXT', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'TMP',
    'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
    'ANT_HOME', 'JAVA_HOME', 'XGESTION_BUILD_JDK_HOME']);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => runtimeKeys.has(key.toUpperCase())));
  if (config.javaHome) {
    env.JAVA_HOME = config.javaHome;
    env.XGESTION_BUILD_JDK_HOME = config.javaHome;
  }
  env.XSOFT_WORKFLOW_ROOT = dirname(config.workflowScript);
  env.XSOFT_WORKFLOW_NODE = process.execPath;
  return env;
}

// Keep the version at the same directory depth as xsoft-skills/mcp/workflow,
// so the selector still finds the shared QA catalogue beside xsoft-skills.
export async function pinXGestionBuildTools(workflowScript) {
  if (basename(workflowScript) !== 'workflow.ps1') throw new Error('XGESTION_BUILD_TOOLCHAIN_INVALID');
  const source = await realpath(dirname(workflowScript));
  const pool = resolve(source, '../../..', '.workflowapp-build-tools');
  const permitted = new Map([['src', /\.mjs$/], ['scripts', /\.(?:ps1|mjs|xml)$/], ['validation', /\.(?:cjs|json)$/]]);
  async function list(root, folder, pattern) {
    const path = join(root, folder);
    if (!samePath(path, await realpath(path))) throw new Error('XGESTION_BUILD_TOOLCHAIN_INVALID');
    const paths = [];
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.isDirectory()) paths.push(...await list(root, join(folder, entry.name), pattern));
      else if (pattern.test(entry.name)) paths.push(join(folder, entry.name));
    }
    return paths;
  }
  async function read(root) {
    const names = ['workflow.ps1', ...(await Promise.all([...permitted].map(([folder, pattern]) => list(root, folder, pattern)))).flat()].sort();
    const sources = new Map(await Promise.all(names.map(async name => {
      const file = join(root, name);
      const stat = await regularFile(file);
      if (stat.size > 4 * 1024 * 1024 || !samePath(file, await realpath(file))) throw new Error('XGESTION_BUILD_TOOLCHAIN_INVALID');
      return [name, await readFile(file)];
    })));
    const digest = createHash('sha256');
    for (const [name, bytes] of sources) digest.update(JSON.stringify([name, bytes.length])).update(bytes);
    return { sources, version: digest.digest('hex') };
  }
  const snapshot = await read(source);
  if ((await read(source)).version !== snapshot.version) throw new Error('XGESTION_BUILD_TOOLCHAIN_CHANGED');
  await mkdir(pool, { recursive: true, mode: 0o700 });
  if (!samePath(pool, await realpath(pool))) throw new Error('XGESTION_BUILD_TOOLCHAIN_INVALID');
  const version = join(pool, snapshot.version);
  const frozen = join(version, 'workflow');
  let existing;
  try { existing = await realpath(frozen); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!existing) {
    const pending = await mkdtemp(join(pool, '.pending-'));
    try {
      const dir = join(pending, 'workflow');
      for (const folder of permitted.keys()) await mkdir(join(dir, folder), { recursive: true, mode: 0o700 });
      for (const [name, bytes] of snapshot.sources) {
        const target = join(dir, name);
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await writeFile(target, bytes, { flag: 'wx', mode: 0o600 });
      }
      try { await rename(pending, version); }
      catch (error) { if (!samePath(frozen, await realpath(frozen))) throw error; }
    } finally {
      if (isWithin(pool, pending)) await rm(pending, { recursive: true, force: true });
    }
  }
  if (!samePath(frozen, await realpath(frozen)) || (await read(frozen)).version !== snapshot.version)
    throw new Error('XGESTION_BUILD_TOOLCHAIN_INVALID');
  return join(frozen, 'workflow.ps1');
}

async function executeScript(executable, args, cwd, log, env) {
  const handle = await open(log, 'a', 0o600);
  try {
    return await new Promise((done, fail) => {
      const child = spawn(executable, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      let stderrTail = '';
      let exceeded = false;
      let writeError;
      // Write logs in order and await the final write before closing the file.
      let logWrite = Promise.resolve();
      const append = bytes => { logWrite = logWrite.then(() => handle.write(bytes)).catch(error => { writeError = error; }); };
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', data => {
        append(Buffer.from(data));
        if (output.length + data.length > 4 * 1024 * 1024) exceeded = true;
        else if (!exceeded) output += data;
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', data => {
        append(Buffer.from(data));
        stderrTail = (stderrTail + data).slice(-64 * 1024);
      });
      child.once('error', fail);
      child.once('close', async code => {
        await logWrite;
        if (code === 0 && !exceeded && !writeError) done(output);
        else fail(Object.assign(new Error('XGESTION_BUILD_COMMAND_FAILED'), {
          validationFailed: code === 1 && !exceeded && !writeError && validationExit.test(output + '\n' + stderrTail),
        }));
      });
    });
  } finally { await handle.close(); }
}

export async function runXGestionBuild(config, directory, execute = executeScript) {
  const { scope, powershell, developmentRoot, validationRoot, buildRoot: requestedRoot } = config;
  if (JSON.stringify(await readJson(config.claim)) !== JSON.stringify(scope))
    throw new Error('XGESTION_BUILD_COMMIT_OWNED');
  try {
    await writeExclusive(join(directory, 'host-claim.json'), { pid: process.pid, startedAt: new Date().toISOString() });
  } catch (error) {
    if (error.code === 'EEXIST') return;
    throw error;
  }
  const log = join(directory, 'build.log');
  const workspace = join(directory, 'phase.json');
  const update = (phase, details = {}) => writeSnapshot(workspace, { phase, ...scope, ...details, pid: process.pid,
    recordedAt: new Date().toISOString() });
  let validating = false;
  try {
    const prefix = ['-NoProfile', '-NonInteractive', '-File'];
    const workflowScript = execute === executeScript ? await pinXGestionBuildTools(config.workflowScript) : config.workflowScript;
    const env = childEnvironment({ ...config, workflowScript });
    const run = (file, args, cwd) => execute(powershell, [...prefix, file, ...args], cwd, log, env);
    const prepareInput = join(directory, 'prepare.json');
    await writeExclusive(prepareInput, preparation(scope, developmentRoot, requestedRoot));
    await update('freeze');
    const invoke = (operation, input) => run(workflowScript, ['build-worktree', operation, '--input', input], developmentRoot);
    const prepared = JSON.parse(await invoke('prepare', prepareInput));
    const { buildRoot, receipt, authority } = verifyReservation(prepared, scope, developmentRoot);
    if (requestedRoot && !samePath(buildRoot, requestedRoot)) throw new Error('XGESTION_BUILD_RESERVATION_CHANGED');
    if (samePath(buildRoot, directory) || isWithin(buildRoot, directory))
      throw new Error('XGESTION_BUILD_STATE_INSIDE_CHECKOUT');
    const verifyInput = join(directory, 'verify.json');
    await writeExclusive(verifyInput, { receipt, owner: scope.owner, commit: scope.commit });
    const verify = async () => {
      const proof = JSON.parse(await invoke('verify', verifyInput));
      const verified = verifyReservation(proof, scope, developmentRoot);
      if (!samePath(buildRoot, verified.buildRoot) || !samePath(receipt, verified.receipt) ||
          !samePath(authority, verified.authority))
        throw new Error('XGESTION_BUILD_RESERVATION_CHANGED');
      return proof;
    };
    await writeExclusive(join(directory, 'build-verified-before.json'), await verify());

    const generator = join(buildRoot, 'scripts', 'fatjar', 'compilar-fat-jar.ps1');
    const args = ['-NoCopy', '-ReleaseBranch', scope.branch, '-ExpectedCommit', scope.commit,
      '-BatchId', scope.owner, '-WorktreeAuthorizationFile', authority];
    if (!samePath(prepared.generator?.file, generator) ||
        JSON.stringify(prepared.generator?.args?.map((argument, index) => index === args.length - 1 ?
          (samePath(argument, authority) ? authority : argument) : argument)) !== JSON.stringify(args))
      throw new Error('XGESTION_BUILD_GENERATOR_INVALID');
    const startedAt = Date.now();
    await update('fat_running', { buildRoot, snapshot: receipt, buildCheckoutReserved: true });
    validating = true;
    const output = await run(generator, [...args, '-TestMode', 'auto'], buildRoot);
    validating = false;
    if (!/^NoCopy: artefacto verificado sin reemplazar JAR de instalacion ni recursos\.$/m.test(output))
      throw new Error('XGESTION_BUILD_OUTPUT_UNVERIFIED');
    await verify();
    const [, version, suffix = ''] = scope.branch.match(releaseBranch);
    const filename = `2.02.${version}${suffix}.jar`;
    const source = marker(output, 'FAT_JAR_PATH');
    const evidenceRoot = marker(output, 'FINAL_TEST_EVIDENCE');
    if (!samePath(source, join(buildRoot, 'dist', filename)) || !isWithin(validationRoot, evidenceRoot) ||
        (await regularFile(source)).mtimeMs < startedAt)
      throw new Error('XGESTION_BUILD_OUTPUT_PATH_INVALID');
    const sourceValidation = join(evidenceRoot, 'receipt.json');
    verifyValidation(await readJson(sourceValidation), config, buildRoot);
    const jarProof = await fingerprint(source);
    const path = join(directory, filename);
    await copyFile(source, path, constants.COPYFILE_EXCL);
    if (!digestMatches(await fingerprint(path), jarProof)) throw new Error('XGESTION_BUILD_CAPTURE_MISMATCH');
    const validationReceipt = join(directory, 'validation-receipt.json');
    await copyFile(sourceValidation, validationReceipt, constants.COPYFILE_EXCL);
    verifyValidation(await readJson(validationReceipt), config, buildRoot);
    if (!digestMatches(await fingerprint(sourceValidation), await fingerprint(validationReceipt)))
      throw new Error('XGESTION_BUILD_VALIDATION_CAPTURE_MISMATCH');
    const sealed = { ...scope, ...jarProof, path, buildRoot,
      snapshot: receipt, validationReceipt, validationProof: await fingerprint(validationReceipt),
      buildCheckoutReserved: true, installerPending: suffix === '-lts' && !driveOnly(scope), capturedAt: new Date().toISOString() };
    await writeExclusive(join(directory, 'sealed.json'), sealed);
    if (sealed.installerPending) {
      await update('jar_sealed', { buildCheckoutReserved: true });
      return;
    }

    const releaseInput = join(directory, 'release.json');
    await writeExclusive(releaseInput, { receipt, owner: scope.owner,
      captures: [{ artifactId: 'jar', path, ...jarProof }] });
    // The sealed artifact survives an uncertain release outcome. Check the
    // official snapshot before concluding the resource is available.
    let released;
    try { released = JSON.parse(await invoke('release', releaseInput)); }
    catch { released = JSON.parse(await invoke('verify', verifyInput)); }
    if (!confirmsRelease(released, sealed)) throw new Error('XGESTION_BUILD_RELEASE_UNVERIFIED');
    await writeExclusive(join(directory, 'released.json'), released);
    await update('jar_sealed', { buildCheckoutReserved: false });
  } catch (error) {
    const reason = /^XGESTION_BUILD_[A-Z_]+$/.test(error.message) ? error.message : 'XGESTION_BUILD_OUTCOME_UNCERTAIN';
    await update('blocked', { reason, ...(validating && error.validationFailed === true && { validationFailed: true }) });
    throw new Error(reason);
  }
}

async function launchBuild(config, directory) {
  return new Promise((done, fail) => {
    const host = spawn(process.execPath, [modulePath, '--build-host', directory],
      { detached: true, windowsHide: true, stdio: 'ignore', env: childEnvironment(config) });
    host.once('error', fail);
    host.once('spawn', () => { host.unref(); done(host.pid); });
  });
}

function buildProcessEnded(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return error.code === 'ESRCH'; }
}

export function createXGestionBuild({ stateDir, route, powershell, workflowScript, validationRoot, javaHome, retryBuildRoot, retryBuildRoots = [],
  launch = launchBuild, processEnded = buildProcessEnded }) {
  const state = absolute(stateDir);
  if (!Array.isArray(retryBuildRoots)) throw new Error('XGESTION_BUILD_ISOLATION_INVALID');
  const alternates = [...(retryBuildRoot === undefined ? [] : [retryBuildRoot]), ...retryBuildRoots].map(absolute);
  if (alternates.length > maxRetryWorktrees || alternates.some((path, index) => samePath(path, state) ||
      isWithin(state, path) || isWithin(path, state) || alternates.slice(0, index).some(other => samePath(other, path))))
    throw new Error('XGESTION_BUILD_ISOLATION_INVALID');
  const paths = { powershell: absolute(powershell), workflowScript: absolute(workflowScript),
    validationRoot: absolute(validationRoot), ...(javaHome && { javaHome: absolute(javaHome) }) };
  const location = scope => join(state, scope.cardId, scope.entryActionId);
  const claims = join(state, 'commit-claims');
  const claimPath = scope => join(claims, `${createHash('sha256').update(JSON.stringify([scope.branch, scope.commit])).digest('hex')}.json`);
  const matches = (proof, scope) => Boolean(proof && Object.entries(scope).every(([key, value]) => proof[key] === value));
  const retryPath = directory => join(directory, validationRetry);
  const worktreeAttempts = directory => [directory, ...alternates.map((_, index) => join(directory, worktreeRetryName(index + 1)))];
  const attemptConfig = (directory, active, intent) => {
    const index = worktreeAttempts(directory).findLastIndex(path => samePath(path, active) || isWithin(path, active));
    return index > 0 ? { ...intent, buildRoot: alternates[index - 1] } : intent;
  };
  async function activeAttempt(directory, intent) {
    const roots = worktreeAttempts(directory);
    const attempts = buildAttemptDirectories.slice(1).map((name, index) => {
      const worktreeIndex = Math.floor((index + 1) / 2);
      const root = roots[worktreeIndex];
      const path = join(directory, name);
      return { path, prior: (index + 1) % 2 ? root : roots[worktreeIndex - 1],
        config: root && attemptConfig(directory, path, intent) };
    });
    let active = directory;
    for (const { path, prior, config } of attempts) {
      const saved = await readJson(join(path, 'intent.json'));
      if (!saved) continue;
      if (active !== prior || !config || JSON.stringify(saved) !== JSON.stringify(config) || !samePath(await realpath(path), path))
        throw new Error('XGESTION_BUILD_SCOPE_CHANGED');
      active = path;
    }
    return active;
  }
  async function retryKind(directory, scope, claim, intent) {
    const phase = await readJson(join(directory, 'phase.json'));
    if (!matches(phase, scope) || phase.phase !== 'blocked' || phase.reason !== 'XGESTION_BUILD_COMMAND_FAILED' ||
        phase.pid !== claim?.pid || !processEnded(phase.pid)) return null;
    const proof = await readJson(join(directory, 'build-verified-before.json'));
    const log = join(directory, 'build.log');
    const oldChanged = proof && !phase.validationFailed && (await regularFile(log)).size <= 4 * 1024 * 1024 &&
      changedInputs.test(await readFile(log, 'utf8'));
    if (phase.validationFailed === true || oldChanged) {
      verifyReservation(proof ?? {}, scope, intent.developmentRoot);
      return 'validation';
    }
    if (proof || await readJson(join(directory, 'verify.json'))) return null;
    const prepare = await readJson(join(directory, 'prepare.json'));
    const expected = preparation(scope, intent.developmentRoot, intent.buildRoot);
    if (JSON.stringify(prepare) !== JSON.stringify(expected)) return null;
    if ((await regularFile(log)).size > 1024) return null;
    const result = JSON.parse((await readFile(log, 'utf8')).trim());
    return result?.code === 'BUILD_WORKTREE_BUSY' ? 'worktree' : null;
  }
  async function nextAttempt(directory, active, scope, claim, config) {
    const roots = worktreeAttempts(directory);
    const index = roots.findIndex(path => samePath(path, active));
    if (index === -1) return null;
    const kind = await retryKind(active, scope, claim, attemptConfig(directory, active, config));
    if (kind === 'validation') return retryPath(active);
    return kind === 'worktree' ? roots[index + 1] ?? null : null;
  }
  let launching;
  return {
    async developmentRelease(input) {
      const scope = identity(input);
      const directory = location(scope);
      try {
        const intent = await readJson(join(directory, 'intent.json'));
        if (JSON.stringify(intent?.scope) !== JSON.stringify(scope)) return null;
        const active = await activeAttempt(directory, intent);
        const proof = await readJson(join(active, 'build-verified-before.json')) ??
          await readJson(join(directory, 'build-verified-before.json'));
        verifyReservation(proof, scope, intent.developmentRoot);
        return { developmentRoot: proof.developmentRoot, commit: proof.commit };
      } catch {
        return null;
      }
    },
    async buildProgress(input) {
      const scope = identity(input);
      try {
        const directory = location(scope);
        const intent = await readJson(join(directory, 'intent.json'));
        const active = await activeAttempt(directory, intent);
        const observed = await readJson(join(active, 'phase.json'));
        const phase = observed ?? launching;
        if (!matches(phase, scope) ||
            !Number.isSafeInteger(phase.pid) || phase.pid < 1 || !Number.isFinite(Date.parse(phase.recordedAt))) return null;
        if (phase.phase === 'blocked') {
          const claim = await readJson(join(active, 'host-claim.json'));
          const cause = await retryKind(active, scope, claim, attemptConfig(directory, active, intent));
          return { phase: phase.phase, startedAt: phase.recordedAt,
            reason: cause === 'worktree' ? 'BUILD_WORKTREE_BUSY' : phase.reason, validationFailed: phase.validationFailed === true };
        }
        if (!['freeze', 'fat_running'].includes(phase.phase)) return null;
        if (!observed && Date.now() - Date.parse(phase.recordedAt) > 15_000) return null;
        process.kill(phase.pid, 0);
        return { phase: phase.phase, startedAt: phase.recordedAt };
      } catch {
        return null;
      }
    },
    async observe(step, input) {
      if (step !== 'jar-seal') return { state: 'unknown' };
      const scope = identity(input);
      const directory = location(scope);
      try {
        const held = await readJson(claimPath(scope));
        if (held && JSON.stringify(held) !== JSON.stringify(scope)) return { state: 'unknown' };
        const intent = await readJson(join(directory, 'intent.json'));
        if (!intent) return { state: 'absent' };
        if (JSON.stringify(intent.scope) !== JSON.stringify(scope)) return { state: 'unknown' };
        const active = await activeAttempt(directory, intent);
        const receipt = await readJson(join(active, 'sealed.json'));
        if (!receipt) {
          const claimed = await readJson(join(active, 'host-claim.json'));
          return !claimed || await nextAttempt(directory, active, scope, claimed, intent)
            ? { state: 'absent', safeToRetry: true } : { state: 'unknown' };
        }
        const [, version, suffix = ''] = scope.branch.match(releaseBranch);
        if (!Object.entries(scope).every(([key, value]) => receipt[key] === value) ||
            !samePath(receipt.path, join(active, `2.02.${version}${suffix}.jar`)) ||
            !samePath(receipt.validationReceipt, join(active, 'validation-receipt.json')) ||
            !digestMatches(await fingerprint(receipt.path), receipt) ||
            !digestMatches(await fingerprint(receipt.validationReceipt), receipt.validationProof ?? {}))
          return { state: 'unknown' };
        const released = receipt.installerPending ? null : await readJson(join(active, 'released.json'));
        const buildCheckoutReserved = !confirmsRelease(released, receipt);
        if (driveOnly(scope) && (receipt.installerPending || buildCheckoutReserved)) return { state: 'unknown' };
        return { state: 'applied', receipt: { ...receipt, buildCheckoutReserved } };
      } catch { return { state: 'unknown' }; }
    },
    async apply(step, input) {
      if (step !== 'jar-seal') throw new Error('XGESTION_BUILD_STEP_UNSUPPORTED');
      const scope = identity(input);
      const { developmentRoot } = await route(scope);
      const claim = claimPath(scope);
      const config = { ...paths, scope, claim, developmentRoot: absolute(developmentRoot) };
      const directory = location(scope);
      if (samePath(config.developmentRoot, state) || isWithin(config.developmentRoot, state))
        throw new Error('XGESTION_BUILD_STATE_INSIDE_CHECKOUT');
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (!samePath(await realpath(directory), directory)) throw new Error('XGESTION_BUILD_STATE_INVALID');
      const intent = join(directory, 'intent.json');
      try { await writeExclusive(intent, config); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const saved = await readJson(intent);
        if (JSON.stringify(saved) !== JSON.stringify(config)) throw new Error('XGESTION_BUILD_SCOPE_CHANGED');
      }
      await mkdir(claims, { recursive: true, mode: 0o700 });
      if (!samePath(await realpath(claims), claims)) throw new Error('XGESTION_BUILD_STATE_INVALID');
      try { await writeExclusive(claim, scope); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (JSON.stringify(await readJson(claim)) !== JSON.stringify(scope))
          throw new Error('XGESTION_BUILD_COMMIT_OWNED');
      }
      let active = await activeAttempt(directory, config);
      const claimed = await readJson(join(active, 'host-claim.json'));
      if (claimed) {
        if (await readJson(join(active, 'sealed.json'))) return;
        const next = await nextAttempt(directory, active, scope, claimed, config);
        if (!next) return;
        active = next;
        await mkdir(active, { recursive: true, mode: 0o700 });
        if (!samePath(await realpath(active), active)) throw new Error('XGESTION_BUILD_STATE_INVALID');
        try { await writeExclusive(join(active, 'intent.json'), attemptConfig(directory, active, config)); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        active = await activeAttempt(directory, config);
      }
      // Only the helper that creates the attempt's host claim can run FAT.
      if (await readJson(join(active, 'host-claim.json'))) return;
      const pid = await launch(attemptConfig(directory, active, config), active);
      if (Number.isSafeInteger(pid) && pid > 0)
        launching = { ...scope, phase: 'freeze', pid, recordedAt: new Date().toISOString() };
    },
  };
}

if (process.argv[1] && samePath(process.argv[1], modulePath) && process.argv[2] === '--build-host') {
  try {
    const directory = absolute(process.argv[3]);
    await runXGestionBuild(await readJson(join(directory, 'intent.json')), directory);
  } catch { process.exitCode = 1; }
}
