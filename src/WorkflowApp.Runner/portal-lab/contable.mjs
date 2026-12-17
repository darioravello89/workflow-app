import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const command = promisify(execFile);
const fixture = fileURLToPath(new URL('contable-fixture.php', import.meta.url));
const launchScript = new URL('contable-lab.sh', import.meta.url);
const runId = /^[a-f0-9]{32}$/;
const digest = /^[a-f0-9]{64}$/;
const linuxPath = /^\/opt(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)+$/;
export const contablePort = 33732;
export const contableTests = Object.freeze([
  'tests/acceso_contable_db_role_mariadb_test.php',
  'tests/acceso_contable_entitlement_mariadb_test.php',
  'tests/acceso_contable_linux_mariadb_test.php',
  'tests/acceso_contable_mariadb_test.php',
]);

function rejected(code) {
  return Object.assign(new Error(code), { code });
}

function windowsMount(path) {
  if (!/^[A-Za-z]:[\\/](?!.*(?:^|[\\/])\.{1,2}(?:[\\/]|$))[^\r\n\0]+$/.test(path))
    throw rejected('PORTAL_CONTABLE_WINDOWS_PATH');
  return `/mnt/${path[0].toLowerCase()}/${path.slice(3).replaceAll('\\', '/')}`;
}

async function verifiedSource(repoRoot, commit) {
  if (!isAbsolute(repoRoot) || !/^[a-f0-9]{40}$/.test(commit)) throw rejected('PORTAL_CONTABLE_SOURCE');
  const git = async (...args) => (await command('git', ['-C', repoRoot, ...args], {
    windowsHide: true, timeout: 20_000,
  })).stdout.trim();
  if (await git('branch', '--show-current') !== 'master' || await git('rev-parse', 'HEAD') !== commit ||
      await git('rev-parse', '--git-dir') !== '.git' || await git('status', '--porcelain=v1'))
    throw rejected('PORTAL_CONTABLE_SOURCE');
}

async function launcher(tools) {
  if (process.platform !== 'win32' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,59}$/.test(tools?.distro ?? '') ||
      !linuxPath.test(tools.runtimeRoot ?? '') || !linuxPath.test(tools.schemaFile ?? '') ||
      !digest.test(tools.schemaSha256 ?? '') || !digest.test(tools.mariaServerSha256 ?? '') ||
      !process.env.SystemRoot) throw rejected('PORTAL_CONTABLE_RUNTIME');
  const script = (await readFile(launchScript, 'utf8')).replace(/\r\n/g, '\n');
  return (action, id, args = []) => new Promise((resolve, reject) => {
    if (!runId.test(id)) return reject(rejected('PORTAL_CONTABLE_OWNER'));
    const child = spawn(join(process.env.SystemRoot, 'System32', 'wsl.exe'), [
      '--distribution', tools.distro, '--user', 'root', '--exec', '/bin/bash', '-s', '--',
      action, id, tools.runtimeRoot, tools.schemaFile, tools.schemaSha256, tools.mariaServerSha256, ...args,
    ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout = [];
    const stderr = [];
    let length = 0;
    let limit = false;
    const collect = output => bytes => {
      length += bytes.length;
      if (length <= 2_000_000) output.push(bytes);
      else if (!limit) { limit = true; child.kill(); }
    };
    child.stdout.on('data', collect(stdout));
    child.stderr.on('data', collect(stderr));
    let expired = false;
    const timeout = setTimeout(() => { expired = true; child.kill(); }, 180_000);
    child.once('error', error => { clearTimeout(timeout); reject(error); });
    child.once('close', code => {
      clearTimeout(timeout);
      resolve({ code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'),
        expired: expired || limit });
    });
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
    child.stdin.end(script);
  });
}

function proof(result, code) {
  if (result.code !== 0 || result.expired) throw rejected(code);
  try { return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)); }
  catch { throw rejected(code); }
}

// Cleanup is idempotent and checks both the owned process and its SQL marker.
export async function verifyContableClosed({ tools, contable }) {
  const launch = await launcher(tools);
  if (contable?.port !== contablePort || !runId.test(contable.id ?? '')) throw rejected('PORTAL_CONTABLE_OWNER');
  const stopped = proof(await launch('stop', contable.id), 'PORTAL_CONTABLE_CLEANUP');
  if (stopped.id !== contable.id || stopped.stopped !== true || stopped.portReleased !== true)
    throw rejected('PORTAL_CONTABLE_CLEANUP');
  return stopped;
}

export async function startContable({ tools, repoRoot, commit, runDir, onState }) {
  await verifiedSource(repoRoot, commit);
  if (!isAbsolute(runDir) || typeof onState !== 'function') throw rejected('PORTAL_CONTABLE_OWNER');
  const lab = { id: randomBytes(16).toString('hex'), port: contablePort };
  const launch = await launcher(tools);
  const fixturePath = windowsMount(fixture);
  const sourcePath = windowsMount(repoRoot);
  const args = [sourcePath, fixturePath, commit];
  const close = async () => {
    const stopped = await verifyContableClosed({ tools, contable: lab });
    await onState({ ...lab, phase: 'stopped', ...stopped });
    return stopped;
  };
  await onState({ ...lab, phase: 'starting' });
  let neverStarted = false;
  try {
    const result = await launch('start', lab.id, args);
    await writeFile(join(runDir, 'contable-start.log'), result.stdout + result.stderr, { flag: 'wx' });
    if (result.code === 75 && !result.expired) {
      try {
        const busy = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
        neverStarted = busy.id === lab.id && busy.port === contablePort && busy.started === false;
      } catch { /* Unverified startup requires reconciliation. */ }
    }
    if (neverStarted) await onState({ ...lab, phase: 'stopped', started: false });
    const ready = proof(result, result.code === 75 ? 'PORTAL_CONTABLE_PORT_BUSY' : 'PORTAL_CONTABLE_START');
    if (ready.id !== lab.id || ready.commit !== commit || ready.port !== contablePort || ready.ready !== true)
      throw rejected('PORTAL_CONTABLE_START');
    await onState({ ...lab, phase: 'ready', pid: ready.pid, commit });
  } catch (error) {
    if (!neverStarted) try { await close(); } catch (cleanupError) { error.cleanupError = cleanupError; }
    throw error;
  }
  return {
    async test(file, log) {
      if (!contableTests.includes(file)) throw rejected('PORTAL_CONTABLE_TEST');
      const within = relative(runDir, log);
      if (!within || within.startsWith('..') || isAbsolute(within)) throw rejected('PORTAL_CONTABLE_LOG');
      await verifiedSource(repoRoot, commit);
      const result = await launch('test', lab.id, [...args, file]);
      await writeFile(log, result.stdout + result.stderr, { flag: 'wx' });
      const checked = proof(result, 'PORTAL_CONTABLE_TEST');
      if (checked.id !== lab.id || checked.commit !== commit || checked.file !== file || checked.passed !== true ||
          !Number.isSafeInteger(checked.checks) || checked.checks < 1) throw rejected('PORTAL_CONTABLE_TEST');
      await verifiedSource(repoRoot, commit);
      return checked;
    },
    close,
  };
}
