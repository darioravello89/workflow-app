import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as liveFtps from '../../src/WorkflowApp.Runner/live-ftps.mjs';
const { createLiveFtps, readLiveFtpsProfile } = liveFtps;

const pythonExecutable = process.env.WORKFLOWAPP_FTPS_PYTHON;
const openssl = process.env.WORKFLOWAPP_FTPS_OPENSSL;
const publisherPath = process.env.WORKFLOWAPP_LEGACY_FTPS_PUBLISHER;
const skip = !pythonExecutable || !openssl || !publisherPath ? 'Set the FTPS Python, OpenSSL and deployed publisher paths' : false;
const fixturePath = fileURLToPath(new URL('./fixtures/ftps-server.py', import.meta.url));
const operation = { id: 'ftps:qa-fixture:jar', kind: 'jar-ftps' };
const filename = 'workflow-proof.jar';
const payload = randomBytes(32_777);
const sha256 = createHash('sha256').update(payload).digest('hex');

function configFor(directory, target, options = {}) {
  return { pythonExecutable, publisherPath, envPath: join(directory, 'private.env'), caPath: join(directory, 'ca.pem'),
    operationId: operation.id, kind: operation.kind, artifactPath: join(directory, 'seal.jar'), filename,
    sha256, sizeBytes: payload.length, target, absentReply: '550 WORKFLOW_ABSENT', ...options };
}

async function fixture(t, mode) {
  const directory = await mkdtemp(join(tmpdir(), 'workflow-live-ftps-'));
  const remote = join(directory, 'remote');
  const cert = join(directory, 'ca.pem');
  const key = join(directory, 'key.pem');
  const password = randomBytes(16).toString('hex');
  const user = 'fixture';
  let child;
  let closed;
  t.after(async () => {
    if (child?.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    await rm(directory, { recursive: true, force: true });
  });
  await mkdir(remote);
  execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=workflow-ftps',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { windowsHide: true, stdio: 'ignore' });
  child = spawn(pythonExecutable, ['-I', fixturePath, cert, key, remote, mode],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  child.stdin.end(JSON.stringify({ user, password }));
  const port = await Promise.race([
    once(lines, 'line').then(([line]) => Number(line)),
    closed.then(() => { throw new Error('FTPS fixture could not listen.'); }),
  ]);
  const target = { host: '127.0.0.1', port, tlsServerName: '127.0.0.1', directory: '/' };
  const config = configFor(directory, target);
  await writeFile(config.artifactPath, payload);
  await writeFile(config.envPath, ['XSOFT_FTPS_HOST=127.0.0.1', `XSOFT_FTPS_PORT=${port}`,
    'XSOFT_FTPS_TLS_SERVER_NAME=127.0.0.1', `XSOFT_FTPS_JAR_USER=${user}`, `XSOFT_FTPS_JAR_PASSWORD=${password}`,
    'XSOFT_FTPS_JAR_DIR=/'].join('\n'));
  return { config, remote };
}

test('reserves time for installer upload and independent readback without lengthening probes or JAR writes', () => {
  const timeout = liveFtps.ftpsOperationTimeoutMs;
  assert.equal(typeof timeout, 'function');
  assert.equal(timeout({ kind: 'installer-ftps', action: 'replace-existing' }), 60 * 60_000);
  assert.equal(timeout({ kind: 'installer-ftps', action: 'apply' }), 60 * 60_000);
  assert.equal(timeout({ kind: 'installer-ftps', action: 'observe' }), 30 * 60_000);
  assert.equal(timeout({ kind: 'installer-ftps', action: 'profile' }), 30 * 60_000);
  assert.equal(timeout({ kind: 'jar-ftps', action: 'replace-existing' }), 30 * 60_000);
});

test('validates purpose, artifact and target profile before opening FTPS', () => {
  const executable = process.execPath;
  const config = configFor(tmpdir(), { host: '127.0.0.1', port: 39999, tlsServerName: '127.0.0.1', directory: '/' },
    { publisherPath: executable, pythonExecutable: executable });
  assert.throws(() => createLiveFtps({ ...config, filename: '../../outside.jar' }), /FTPS/i);
  assert.throws(() => createLiveFtps({ ...config, target: { ...config.target, relativeDirectory: 'qa/../real' } }), /FTPS/i);
  assert.throws(() => createLiveFtps({ ...config, absentReply: '550' }), /FTPS/i);
  const provider = createLiveFtps(config);
  assert.throws(() => provider.observe({ ...operation, id: 'other' }), /operaci[oó]n/i);
  assert.throws(() => provider.apply(operation), /lectura/i);
});

test('reuses the deployed publisher and independently proves the FTPS effect by RETR', { skip, timeout: 25_000 }, async t => {
  const { config, remote } = await fixture(t, 'legacy');
  assert.deepEqual(await readLiveFtpsProfile(config), { ...config.target, relativeDirectory: '' });
  const provider = createLiveFtps({ ...config, write: true });
  assert.deepEqual(await provider.observe(operation), { state: 'absent' });
  assert.deepEqual(await readdir(remote), []);
  await provider.apply(operation);
  assert.deepEqual(await readFile(join(remote, filename)), payload);
  assert.deepEqual(await readdir(remote), [filename]);
  const observed = await provider.observe(operation);
  assert.equal(observed.state, 'applied');
  assert.equal(observed.receipt.digest, sha256);
  assert.equal(observed.receipt.sizeBytes, payload.length);
  assert.equal(observed.receipt.path, `/${filename}`);
  await provider.apply(operation);
  assert.deepEqual(await readdir(remote), [filename]);
  await writeFile(join(remote, filename), Buffer.from('different'));
  assert.deepEqual(await provider.observe(operation), { state: 'unknown', reason: 'remote-different' });
  await assert.rejects(provider.apply(operation), /remote-different/);
  assert.equal(await readFile(join(remote, filename), 'utf8'), 'different');
});

test('distinguishes unverified absence and denied access from missing files', { skip, timeout: 20_000 }, async t => {
  const { config, remote } = await fixture(t, 'legacy-denied');
  assert.deepEqual(await createLiveFtps({ ...config, write: true }).observe(operation),
    { state: 'unknown', reason: 'access-denied' });
  assert.deepEqual(await readdir(remote), []);
  const available = await fixture(t, 'legacy');
  const { absentReply: ignored, ...withoutReceipt } = available.config;
  assert.deepEqual(await createLiveFtps(withoutReceipt).observe(operation),
    { state: 'unknown', reason: 'absence-unverified' });
  assert.deepEqual(await createLiveFtps({ ...available.config, target: { ...available.config.target, directory: '/other' } }).observe(operation),
    { state: 'unknown', reason: 'profile-mismatch' });
});

test('blocks writes without no-clobber and reconciles a lost reply by reading the named artifact',
  { skip, timeout: 30_000 }, async t => {
    const noFeature = await fixture(t, 'legacy-no-feature');
    const disabled = createLiveFtps({ ...noFeature.config, write: true });
    await assert.rejects(disabled.apply(operation), /no-clobber-unverified/);
    assert.deepEqual(await readdir(noFeature.remote), []);

    const lostReply = await fixture(t, 'legacy-lost-rnto');
    const recovery = createLiveFtps({ ...lostReply.config, write: true });
    await assert.rejects(recovery.apply(operation), /sin confirmación/u);
    const observed = await recovery.observe(operation);
    assert.equal(observed.state, 'applied');
    assert.equal(observed.receipt.digest, sha256);
    await recovery.apply(operation);
    assert.deepEqual(await readdir(lostReply.remote), [filename]);
  });

async function baselineFor(config, remote) {
  const priorBytes = Buffer.from('prior released artifact');
  const priorHash = createHash('sha256').update(priorBytes).digest('hex');
  await writeFile(join(remote, filename), priorBytes);
  const prior = await createLiveFtps({ ...config, sha256: priorHash, sizeBytes: priorBytes.length }).observe(operation);
  assert.equal(prior.state, 'applied');
  return prior.receipt;
}

test('replaces only the alias whose remote baseline and caller lease were verified', { skip, timeout: 25_000 }, async t => {
  const { config, remote } = await fixture(t, 'legacy-replace');
  const baseline = await baselineFor(config, remote);
  let leaseCalls = 0;
  const withAuthority = async (scope, perform) => {
    assert.equal(scope.targetKey, baseline.targetKey);
    assert.equal(scope.baseline.sha256, baseline.digest);
    leaseCalls++;
    return await perform();
  };
  const write = { mode: 'replace-existing', baseline, withAuthority };
  assert.throws(() => createLiveFtps({ ...config, write: { ...write, baseline: { ...baseline, targetKey: sha256 } } }), /alias/u);
  const final = join(remote, filename);
  const provider = createLiveFtps({ ...config, write });
  const receipt = await provider.apply(operation);
  assert.equal(receipt.digest, sha256);
  assert.deepEqual(await readFile(final), payload);
  assert.deepEqual(await readdir(remote), [filename]);
  assert.equal(leaseCalls, 1);
  await assert.rejects(provider.apply(operation), /ya tuvo un intento/u);

  await writeFile(final, Buffer.from('other released bytes'));
  await assert.rejects(createLiveFtps({ ...config, write }).apply(operation), /baseline-different/u);
  assert.equal(await readFile(final, 'utf8'), 'other released bytes');
  assert.deepEqual(await readdir(remote), [filename]);
});

test('a lost alias replacement is reconciled without another write under a new provider', { skip, timeout: 25_000 }, async t => {
  const { config, remote } = await fixture(t, 'legacy-replace-lost-rnto');
  const baseline = await baselineFor(config, remote);
  let uncertain = false;
  let writeAttempts = 0;
  const withAuthority = async (_scope, perform) => {
    if (uncertain) throw new Error('El diario tiene una escritura incierta.');
    writeAttempts++;
    try { return await perform(); }
    catch (error) {
      uncertain = true;
      throw error;
    }
  };
  const write = { mode: 'replace-existing', baseline, withAuthority };
  await assert.rejects(createLiveFtps({ ...config, write }).apply(operation), /sin confirmación/u);
  const recovered = createLiveFtps({ ...config, write });
  assert.equal((await recovered.observe(operation)).receipt.digest, sha256);
  await assert.rejects(recovered.apply(operation), /incierta/u);
  assert.equal(writeAttempts, 1);
  assert.deepEqual(await readdir(remote), [filename]);
});
