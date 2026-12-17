import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { openDeliverySandbox } from '../../src/WorkflowApp.Runner/delivery-sandbox.mjs';
import { importCapture } from '../../src/WorkflowApp.Runner/journal.mjs';
import { loadRecoveryPlan } from '../../src/WorkflowApp.Runner/recovery-plan.mjs';
import { runRecovery } from '../../src/WorkflowApp.Runner/recovery.mjs';

const python = process.env.WORKFLOWAPP_FTPS_PYTHON;
const openssl = process.env.WORKFLOWAPP_FTPS_OPENSSL;
const pinnedPolicy = process.env.WORKFLOWAPP_REHEARSAL_POLICY;
const exec = promisify(execFile);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const scope = { cycleId: 'cycle-fixture', cardId: 'a'.repeat(24), commit: 'b'.repeat(40), branch: 'release/189-lts' };
const steps = ['jar-seal', 'jar-drive', 'jar-ftps', 'qa-comment', 'qa-move', 'installer-seal', 'installer-drive', 'installer-ftps'];
const attempts = [0, 1, 1, 1, 1, 0, 1, 1];
const boardId = 'c'.repeat(24);
const sourceListId = 'd'.repeat(24);
const qaListId = 'e'.repeat(24);
const folderId = 'workflow-fixture-folder';
const sandboxKey = 'workflow-transport-local';
const runId = 'transport-fixture';
const skip = !python || !openssl ? 'Set WORKFLOWAPP_FTPS_PYTHON and WORKFLOWAPP_FTPS_OPENSSL to absolute executable paths' : false;

function makeCapture(journal) {
  const id = randomUUID();
  const prefix = `${scope.cycleId}:${scope.cardId}`;
  const reservation = {
    kind: 'reservation', key: `${prefix}:${scope.branch}`, state: 'released-local',
    details: { ...scope, sourceReserved: false, buildCheckoutReserved: false },
  };
  const proofs = steps.map(step => ({
    kind: 'delivery-proof', key: `${prefix}:${scope.commit}:${step}`,
    state: step === 'installer-ftps' ? 'uncertain' : 'verified-local',
    details: { step, branch: scope.branch, commit: scope.commit, providerReadback: 'required' },
  }));
  const capture = { id, capturedAt: '2026-01-01T00:00:00Z', files: [{ name: 'setup-state.json', sha256: 'f'.repeat(64), bytes: 1 }] };
  importCapture(journal, capture, { records: [reservation, ...proofs], blockers: [], summary: {} });
  return id;
}

async function startFtps(t, root) {
  const directory = join(root, 'ftps');
  const caPath = join(root, 'fixture.pem');
  const key = join(root, 'fixture.key');
  await mkdir(directory);
  execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj',
    '/CN=workflow-transport-fixture', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', caPath],
  { windowsHide: true, stdio: 'ignore' });
  const username = 'fixture';
  const password = randomBytes(18).toString('hex');
  const server = spawn(python, ['-I', fileURLToPath(new URL('./fixtures/ftps-server.py', import.meta.url)),
    caPath, key, directory, 'safe'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = once(server, 'close');
  t.after(async () => {
    if (server.exitCode === null && server.signalCode === null) server.kill();
    await closed;
  });
  const lines = createInterface({ input: server.stdout });
  const listening = once(lines, 'line');
  server.stdin.end(JSON.stringify({ user: username, password }));
  const [line] = await Promise.race([listening, closed.then(() => { throw new Error('FTPS fixture closed before listening.'); })]);
  const port = Number(line);
  assert.ok(Number.isInteger(port) && port > 1024);
  return { directory, options: { pythonExecutable: python, port, caPath, username, password,
    files: { jar: 'fixture.jar', installer: 'fixture.exe' } } };
}

async function startHttp(t) {
  const drive = new Map();
  const driveWrites = [];
  const trelloWrites = [];
  const actions = [];
  const card = { id: scope.cardId, idBoard: boardId, idList: sourceListId, pos: 2048, closed: false };
  const cardPath = `/1/cards/${scope.cardId}`;
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const path = url.pathname;
      const json = (status, data) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      if (path.startsWith('/drive/') || path.startsWith('/upload/drive/')) {
        res.setHeader('x-workflow-drive-sandbox', sandboxKey);
        if (req.headers['x-workflow-drive-sandbox'] !== sandboxKey) return json(403, {});
        const id = path.split('/').at(-1);
        if (req.method === 'GET' && id === folderId) return json(200, { id: folderId, trashed: false,
          mimeType: 'application/vnd.google-apps.folder', appProperties: { workflowSandbox: sandboxKey } });
        if (req.method === 'GET') {
          const stored = drive.get(id);
          if (!stored) return json(404, { error: { errors: [{ reason: 'notFound' }] } });
          res.setHeader('etag', '"v1"');
          if (url.searchParams.get('alt') === 'media') return res.end(stored.bytes);
          return json(200, stored.metadata);
        }
        assert.equal(req.method, 'POST');
        assert.equal(path, '/upload/drive/v3/files');
        assert.equal(url.searchParams.get('uploadType'), 'multipart');
        const parts = [];
        for await (const chunk of req) parts.push(chunk);
        const boundary = req.headers['content-type'].split('boundary=')[1];
        const form = Buffer.concat(parts).toString('latin1').split('--' + boundary);
        const metadata = JSON.parse(form[1].split('\r\n\r\n')[1].trim());
        const bytes = Buffer.from(form[2].split('\r\n\r\n')[1].slice(0, -2), 'latin1');
        driveWrites.push(metadata.id);
        if (drive.has(metadata.id)) return json(409, {});
        assert.deepEqual(metadata.parents, [folderId]);
        drive.set(metadata.id, { bytes, metadata: { ...metadata, version: '1', size: String(bytes.length),
          sha256Checksum: sha(bytes), mimeType: 'application/octet-stream', trashed: false } });
        if (driveWrites.length === 1) return res.destroy();
        return json(200, {});
      }
      const tag = `"${actions.length}"`;
      res.setHeader('X-WorkflowApp-Sandbox', 'trello-v1');
      res.setHeader('ETag', tag);
      if (req.method === 'GET' && [`/1/lists/${sourceListId}`, `/1/lists/${qaListId}`].includes(path))
        return json(200, { id: path.split('/').at(-1), idBoard: boardId, closed: false });
      if (req.method === 'GET' && path === cardPath) return json(200, card);
      if (req.method === 'GET' && path === cardPath + '/actions') return json(200, actions);
      const comment = req.method === 'POST' && path === cardPath + '/actions/comments';
      if (!comment && (req.method !== 'PUT' || path !== cardPath)) return json(404, {});
      trelloWrites.push(comment ? 'comment' : 'move');
      if (req.headers['if-match'] !== tag) return json(412, {});
      const previous = card.idList;
      if (!comment) {
        card.idList = url.searchParams.get('idList');
        card.pos = Number(url.searchParams.get('pos'));
      }
      const sequence = actions.length + 1;
      actions.unshift({ id: sequence.toString(16).padStart(24, '0'), type: comment ? 'commentCard' : 'updateCard',
        date: new Date(Date.UTC(2026, 0, 1, 0, 0, sequence)).toISOString(), data: {
          card: { id: scope.cardId, pos: card.pos }, board: { id: boardId },
          ...(comment ? { text: url.searchParams.get('text') } : { listBefore: { id: previous }, listAfter: { id: card.idList } }),
        } });
      return json(200, {});
    } catch (error) {
      if (res.headersSent) res.destroy(error);
      else res.writeHead(500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { origin: 'http://127.0.0.1:' + server.address().port, drive, driveWrites, trelloWrites, actions, card };
}

function testTransition({ state, event }) {
  if (event.type === 'delivered') return { state: { ...state, active: { ...state.active, phase: 'post-qa-installer' } } };
  if (event.type === 'installer-published') return { state: { ...state, active: null }, completedCycle: { phase: 'delivered' } };
  return { state };
}

async function runner({ state, captureId, imported, workspace, config }) {
  const journalPath = join(workspace, runId, 'recovery.sqlite');
  if (pinnedPolicy) {
    const configPath = join(state, 'fixture-config.json');
    await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
    const args = ['--state-dir', state, '--run-id', runId, '--capture', captureId, '--cycle', scope.cycleId,
      '--card', scope.cardId, '--commit', scope.commit, '--policy', pinnedPolicy, '--sandbox-config', configPath];
    const cli = fileURLToPath(new URL('../../src/WorkflowApp.Runner/migration.mjs', import.meta.url));
    const call = async command => JSON.parse((await exec(process.execPath, [cli, command, ...args], { windowsHide: true })).stdout);
    return {
      journalPath,
      inspect: () => call('rehearse-inspect'),
      run: () => call('rehearse-transports'),
      async verifyRejectedInterpreter() {
        const otherInterpreter = { ...config, ftps: { ...config.ftps, pythonExecutable: process.execPath } };
        await writeFile(configPath, JSON.stringify(otherInterpreter));
        try {
          await assert.rejects(call('rehearse-inspect'), error =>
            /debe coincidir con WORKFLOWAPP_FTPS_PYTHON/.test(error.stderr));
        } finally {
          await writeFile(configPath, JSON.stringify(config));
        }
      },
    };
  }

  const archived = loadRecoveryPlan(imported, captureId, scope);
  const plan = { ...archived, scenario: 'fixture-loopback', operations: archived.operations.map(op =>
    ({ ...op, archivedEvidenceStatus: op.evidenceStatus, evidenceStatus: 'uncertain' })) };
  return {
    journalPath,
    async inspect() {
      const provider = await openDeliverySandbox({ scope, config });
      const operations = [];
      for (const op of archived.operations) operations.push({ kind: op.kind, state: (await provider.observe(op)).state });
      return { inspectionOnly: true, executionAuthorized: false, operations };
    },
    async run() {
      const provider = await openDeliverySandbox({ scope, config });
      await mkdir(join(workspace, runId), { recursive: true });
      return runRecovery({ lockPath: join(workspace, 'authority.sqlite'), journalPath, plan, provider, advanceCycle: testTransition });
    },
  };
}

async function remoteIdentity(file) {
  const { ino, size, mtimeNs } = await stat(file, { bigint: true });
  return { ino, size, mtimeNs, digest: sha(await readFile(file)) };
}

test('runs all eight loopback delivery steps once and keeps inspection read-only', { skip, timeout: 55_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'workflow-transport-flow-'));
  const state = join(await realpath(root), 'state');
  await mkdir(state);
  const ftps = await startFtps(t, root);
  const http = await startHttp(t);
  t.after(() => rm(root, { recursive: true, force: true }));
  const jars = Buffer.from('sealed fixture JAR');
  const installer = Buffer.from('sealed fixture installer referencing that JAR');
  const pathJar = join(root, 'fixture.jar');
  const pathExe = join(root, 'fixture.exe');
  await Promise.all([writeFile(pathJar, jars), writeFile(pathExe, installer)]);
  const config = {
    artifacts: {
      jar: { path: pathJar, sizeBytes: jars.length, sha256: sha(jars) },
      installer: { path: pathExe, sizeBytes: installer.length, sha256: sha(installer), sourceJarSha256: sha(jars) },
    },
    drive: { origin: http.origin, folderId, sandboxKey, files: {
      jar: { fileId: 'workflow-drive-jar', name: 'fixture.jar', mode: 'create' },
      installer: { fileId: 'workflow-drive-exe', name: 'fixture.exe', mode: 'create' },
    } },
    ftps: ftps.options,
    trello: { baseUrl: http.origin, boardId, sourceListId, qaListId, position: 1024, commentText: 'QA Manual. Datos sintéticos.' },
  };
  const imported = join(state, 'migration.sqlite');
  const workspace = join(state, 'isolated-recovery');
  const captureId = makeCapture(imported);
  const transport = await runner({ state, captureId, imported, workspace, config });
  const importDigest = sha(await readFile(imported));
  await transport.verifyRejectedInterpreter?.();
  const before = await transport.inspect();
  assert.equal(before.inspectionOnly, true);
  assert.equal(before.executionAuthorized, false);
  assert.deepEqual(before.operations.map(op => [op.kind, op.state]), steps.map(step => [step,
    step.endsWith('-seal') ? 'applied' : step === 'qa-move' ? 'unknown' : 'absent']));
  assert.deepEqual([...http.driveWrites, ...http.trelloWrites], []);
  assert.deepEqual(await readdir(ftps.directory), []);
  await assert.rejects(stat(workspace), { code: 'ENOENT' });
  assert.equal(sha(await readFile(imported)), importDigest);

  const first = await transport.run();
  assert.equal(first.outcome, 'completed');
  assert.equal(first.phase, 'delivered');
  const afterFirst = sha(await readFile(transport.journalPath));
  const remotePaths = ['fixture.jar', 'fixture.exe'].map(name => join(ftps.directory, name));
  const remoteBeforeRestart = await Promise.all(remotePaths.map(remoteIdentity));
  const after = await transport.inspect();
  assert.equal(after.inspectionOnly, true);
  assert.ok(after.operations.every(op => op.state === 'applied'));
  assert.equal(sha(await readFile(transport.journalPath)), afterFirst);
  assert.equal(sha(await readFile(imported)), importDigest);
  assert.deepEqual(http.driveWrites, ['workflow-drive-jar', 'workflow-drive-exe']);
  assert.deepEqual(http.trelloWrites, ['comment', 'move']);
  assert.deepEqual(await Promise.all(remotePaths.map(remoteIdentity)), remoteBeforeRestart);

  const resumed = await transport.run();
  assert.equal(resumed.phase, 'delivered');
  assert.equal(resumed.executionAuthorized, false);
  assert.deepEqual(resumed.operations.map(op => [op.kind, op.state, op.attempts]),
    steps.map((step, index) => [step, 'verified', attempts[index]]));
  assert.deepEqual(http.driveWrites, ['workflow-drive-jar', 'workflow-drive-exe']);
  assert.deepEqual(http.drive.get('workflow-drive-jar').bytes, jars);
  assert.deepEqual(http.drive.get('workflow-drive-exe').bytes, installer);
  assert.deepEqual(http.trelloWrites, ['comment', 'move']);
  assert.match(http.actions[1].data.text, /^```text\nQA Manual/);
  assert.equal(http.card.idList, qaListId);
  assert.equal(http.card.pos, 1024);
  assert.deepEqual((await readdir(ftps.directory)).sort(), ['fixture.exe', 'fixture.jar']);
  assert.deepEqual(await Promise.all(remotePaths.map(remoteIdentity)), remoteBeforeRestart);
  assert.deepEqual(await Promise.all(remotePaths.map(path => readFile(path))), [jars, installer]);
});
