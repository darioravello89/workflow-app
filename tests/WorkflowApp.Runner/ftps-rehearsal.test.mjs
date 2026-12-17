import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openFtpsRehearsalProvider } from '../../src/WorkflowApp.Runner/ftps-rehearsal.mjs';

const pythonExecutable = process.env.WORKFLOWAPP_FTPS_PYTHON;
const openssl = process.env.WORKFLOWAPP_FTPS_OPENSSL;
const fixtureUrl = new URL('./fixtures/ftps-server.py', import.meta.url);
const operation = { id: 'fixture:cycle-0001:installer-ftps', kind: 'installer-ftps' };
const filename = 'rehearsal-installer.exe';
const payload = randomBytes(131_075);
const sha256 = createHash('sha256').update(payload).digest('hex');
const skipLive = !pythonExecutable || !openssl ? 'Set WORKFLOWAPP_FTPS_PYTHON and WORKFLOWAPP_FTPS_OPENSSL to absolute executable paths' : false;

function certificate(directory, prefix, ip) {
  const cert = join(directory, `${prefix}.pem`);
  const key = join(directory, `${prefix}.key`);
  execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=workflow-ftps-fixture',
    '-addext', `subjectAltName=IP:${ip}`, '-keyout', key, '-out', cert], { windowsHide: true, stdio: 'ignore' });
  return { cert, key };
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'workflow-ftps-'));
  const servers = [];
  t.after(async () => {
    for (const server of servers) {
      if (server.child.exitCode === null && server.child.signalCode === null) server.child.kill();
    }
    await Promise.allSettled(servers.map(server => server.closed));
    await rm(directory, { recursive: true, force: true });
  });
  const user = 'fixture';
  const password = randomBytes(24).toString('hex');
  const artifactPath = join(directory, 'input.exe');
  await writeFile(artifactPath, payload);

  async function start(name, { ip = '127.0.0.1', mode = 'safe' } = {}) {
    const remote = join(directory, name);
    await mkdir(remote);
    const { cert, key } = certificate(directory, name, ip);
    const child = spawn(pythonExecutable, ['-I', fileURLToPath(fixtureUrl), cert, key, remote, mode], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const closed = once(child, 'close');
    servers.push({ child, closed });
    const lines = createInterface({ input: child.stdout });
    const portLine = once(lines, 'line');
    child.stdin.end(JSON.stringify({ user, password }));
    const port = await Promise.race([
      portLine.then(([line]) => Number(line)),
      closed.then(([code]) => { throw new Error(`FTPS fixture stopped before binding (${code}).`); }),
    ]);
    assert.ok(Number.isInteger(port) && port > 1024);
    const options = { pythonExecutable, port, username: user, password, caPath: cert, operationId: operation.id,
      artifactPath, filename, sha256, sizeBytes: payload.length };
    return { remote, options };
  }
  return { start, artifactPath };
}

test('FTPS sandbox rejects outbound hosts and unsafe filename metadata before connecting', () => {
  const executable = isAbsolute(process.execPath) ? process.execPath : join(tmpdir(), 'fixture.exe');
  const options = { pythonExecutable: executable, port: 29999, username: 'fixture', password: 'synthetic',
    caPath: join(tmpdir(), 'fixture.pem'), operationId: operation.id, artifactPath: join(tmpdir(), 'fixture.exe'),
    filename, sha256, sizeBytes: payload.length };
  assert.throws(() => openFtpsRehearsalProvider({ ...options, host: 'localhost' }), /loopback|unsupported/i);
  assert.throws(() => openFtpsRehearsalProvider({ ...options, filename: '../../outside.exe' }), /filename/i);
  assert.throws(() => openFtpsRehearsalProvider({ ...options, username: 'name\r\ncommand' }), /credentials/i);
});

test('FTPS sandbox proves the final RETR, rejects invalid TLS and requires no-clobber commit',
  { skip: skipLive, timeout: 25_000 }, async t => {
    const { start, artifactPath } = await fixture(t);
    const { remote, options } = await start('main');
    const finalPath = join(remote, filename);
    const provider = openFtpsRehearsalProvider(options);
    assert.throws(() => provider.apply({ ...operation, id: 'other' }), /operation/i);
    assert.deepEqual(await provider.observe(operation), { state: 'absent' });
    assert.deepEqual(await readdir(remote), []);
    await provider.apply(operation);
    assert.deepEqual(await readFile(finalPath), payload);
    assert.deepEqual(await readdir(remote), [filename]);
    assert.deepEqual(await provider.observe(operation), { state: 'applied', receipt: { operationId: operation.id, digest: sha256 } });

    const different = Buffer.from(payload);
    different[different.length - 1] ^= 1;
    await writeFile(finalPath, different);
    assert.equal((await provider.observe(operation)).state, 'unknown');
    await assert.rejects(provider.apply(operation), /different/i);
    assert.deepEqual(await readFile(finalPath), different);
    assert.deepEqual(await readdir(remote), [filename]);

    const badHost = await start('bad-host', { ip: '127.0.0.2' });
    const wrongHost = openFtpsRehearsalProvider(badHost.options);
    assert.equal((await wrongHost.observe(operation)).state, 'unknown');
    await assert.rejects(wrongHost.apply(operation), /verification/i);
    assert.deepEqual(await readdir(badHost.remote), []);
    const untrusted = openFtpsRehearsalProvider({ ...options, caPath: badHost.options.caPath });
    assert.equal((await untrusted.observe(operation)).state, 'unknown');

    const unsupported = await start('unsupported', { mode: 'no-feature' });
    const plainCommit = openFtpsRehearsalProvider(unsupported.options);
    await assert.rejects(plainCommit.apply(operation), /no-clobber/i);
    assert.deepEqual(await readdir(unsupported.remote), []);

    const wrongLocal = await start('wrong-local');
    await writeFile(artifactPath, different);
    await assert.rejects(openFtpsRehearsalProvider(wrongLocal.options).apply(operation), /local artifact/i);
    assert.deepEqual(await readdir(wrongLocal.remote), []);
    assert.deepEqual(await readFile(finalPath), different);
  });

test('FTPS sandbox reconciles a committed file when the reply was lost',
  { skip: skipLive, timeout: 15_000 }, async t => {
    const { start, artifactPath } = await fixture(t);
    const { remote, options } = await start('lost-reply', { mode: 'lost-rnto' });
    const first = openFtpsRehearsalProvider(options);
    await assert.rejects(first.apply(operation), /could not be verified/i);
    assert.deepEqual(await readFile(join(remote, filename)), payload);
    await unlink(artifactPath);

    const retry = openFtpsRehearsalProvider(options);
    assert.deepEqual(await retry.observe(operation), { state: 'applied', receipt: { operationId: operation.id, digest: sha256 } });
    await retry.apply(operation);
    assert.deepEqual(await readdir(remote), [filename]);
  });

test('FTPS sandbox verifies the JAR and installer as separate destinations with the same seal',
  { skip: skipLive, timeout: 15_000 }, async t => {
    const { start } = await fixture(t);
    const { remote, options } = await start('jar-and-installer');
    const jar = { id: 'fixture:cycle-0001:jar-ftps', kind: 'jar-ftps' };
    const jarName = 'rehearsal-artifact.jar';
    const jarProvider = openFtpsRehearsalProvider({ ...options, operationId: jar.id, kind: jar.kind, filename: jarName });
    const installerProvider = openFtpsRehearsalProvider(options);

    assert.deepEqual(await jarProvider.observe(jar), { state: 'absent' });
    await jarProvider.apply(jar);
    assert.deepEqual(await readdir(remote), [jarName]);
    assert.deepEqual(await installerProvider.observe(operation), { state: 'absent' });
    assert.throws(() => jarProvider.apply({ ...jar, kind: operation.kind }), /operation/i);
    await installerProvider.apply(operation);

    assert.deepEqual(await readdir(remote), [jarName, filename]);
    assert.deepEqual(await readFile(join(remote, jarName)), payload);
    assert.deepEqual(await readFile(join(remote, filename)), payload);
    assert.deepEqual(await jarProvider.observe(jar), { state: 'applied', receipt: { operationId: jar.id, digest: sha256 } });
    assert.deepEqual(await installerProvider.observe(operation), { state: 'applied', receipt: { operationId: operation.id, digest: sha256 } });

    await unlink(join(remote, jarName));
    assert.deepEqual(await jarProvider.observe(jar), { state: 'absent' });
    assert.deepEqual(await installerProvider.observe(operation), { state: 'applied', receipt: { operationId: operation.id, digest: sha256 } });
  });

test('FTPS sandbox preserves a competing file created between staging and commit',
  { skip: skipLive, timeout: 15_000 }, async t => {
    const { start } = await fixture(t);
    const { remote, options } = await start('racing', { mode: 'racing' });
    const provider = openFtpsRehearsalProvider(options);
    assert.deepEqual(await provider.observe(operation), { state: 'absent' });
    await assert.rejects(provider.apply(operation), /conflict/i);
    assert.equal(await readFile(join(remote, filename), 'utf8'), 'competing fixture bytes');
    assert.equal((await provider.observe(operation)).state, 'unknown');
    assert.deepEqual(await readdir(remote), [filename, `${filename}.workflow-${createHash('sha256').update(operation.id).digest('hex').slice(0, 24)}.partial`]);
  });
