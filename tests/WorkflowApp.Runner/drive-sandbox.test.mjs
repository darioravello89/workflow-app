import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { openDriveSandbox } from '../../src/WorkflowApp.Runner/drive-sandbox.mjs';

const scope = 'workflow-sandbox-test';
const folderId = 'sandbox-folder-123';
const fileId = 'artifact-file-123';
const accessToken = 'workflow-fixture-test';
const operation = { id: 'fixture:r2:jar-drive', kind: 'jar-drive', evidenceStatus: 'verified-local' };
const baselineBytes = Buffer.from([0, 1, 2, 3]);
const newBytes = Buffer.from([1, 5, 0, 4, 2, 6]);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const markerHeader = 'x-workflow-drive-sandbox';

function representation(bytes, metadata = {}) {
  return {
    bytes,
    metadata: {
      id: fileId, name: 'fixture.jar', version: '6',
      mimeType: 'application/octet-stream', trashed: false,
      parents: [folderId], size: String(bytes.length), sha256Checksum: sha256(bytes),
      appProperties: { workflowSandbox: scope },
      ...metadata,
    },
  };
}

async function serve(t, options = {}) {
  const fixture = {
    record: options.create ? null : representation(baselineBytes),
    uploadAttempts: 0, requests: [],
    scope: options.responseScope ?? scope,
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    fixture.requests.push([request.method, url.pathname]);
    response.setHeader(markerHeader, fixture.scope);
    const json = (status, body) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(body));
    };

    if (request.headers.authorization !== 'Bearer ' + accessToken)
      return json(403, { error: 'invalid fixture credentials' });
    if (request.method === 'GET' && url.pathname === '/drive/v3/files/' + folderId)
      return json(200, {
        id: folderId, mimeType: 'application/vnd.google-apps.folder', trashed: false,
        appProperties: { workflowSandbox: options.folderScope ?? scope },
      });
    if (request.method === 'GET' && url.pathname === '/drive/v3/files/' + fileId) {
      if (options.redirect) {
        response.writeHead(302, { Location: options.redirect });
        return response.end();
      }
      const record = fixture.record;
      if (!record) return json(404, { error: { errors: [{ reason: 'notFound' }] } });
      response.setHeader('etag', '"v' + record.metadata.version + '"');
      if (url.searchParams.get('alt') === 'media') {
        response.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        return response.end(options.downloadBytes ?? record.bytes);
      }
      return json(200, record.metadata);
    }

    if (['PATCH', 'POST'].includes(request.method)) {
      fixture.uploadAttempts++;
      const create = request.method === 'POST';
      const uploadPath = '/upload/drive/v3/files' + (create ? '' : '/' + fileId);
      if (url.pathname !== uploadPath || url.searchParams.get('uploadType') !== 'multipart')
        return json(400, { error: 'invalid upload route' });
      if (options.concurrentMutation && fixture.record)
        fixture.record.metadata.version = '7';
      if (create ? fixture.record : request.headers['if-match'] !== '"v' + fixture.record?.metadata.version + '"')
        return json(create ? 409 : 412, { error: 'conditional upload rejected' });

      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const boundary = request.headers['content-type']?.split('boundary=')[1];
      const lines = body.toString('latin1').split('--' + boundary);
      const metadata = JSON.parse(lines[1].split('\r\n\r\n')[1].trim());
      const bytes = Buffer.from(lines[2].split('\r\n\r\n')[1].slice(0, -2), 'latin1');
      if (metadata.appProperties?.workflowSandbox !== scope || (create &&
          (metadata.id !== fileId || metadata.name !== 'fixture.jar' || metadata.parents?.[0] !== folderId)))
        return json(400, { error: 'unsafe placement' });
      fixture.record = representation(bytes, { version: create ? '1' : '7', appProperties: metadata.appProperties });
      if (options.loseResponse) return response.destroy();
      return json(200, fixture.record.metadata);
    }
    json(404, { error: 'unexpected fixture request' });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  fixture.origin = 'http://127.0.0.1:' + server.address().port;
  return fixture;
}

function config(fixture, mode = 'replace') {
  const baseline = mode === 'replace' ? {
    version: '6', etag: '"v6"', sha256: sha256(baselineBytes), sizeBytes: baselineBytes.length,
  } : undefined;
  return {
    origin: fixture.origin, folderId, sandboxKey: scope, accessToken,
    targets: [{
      operationId: operation.id, kind: operation.kind, fileId, name: 'fixture.jar', mode, baseline,
      bytes: newBytes, sha256: sha256(newBytes), sizeBytes: newBytes.length,
    }],
  };
}

test('reads a replacement baseline, writes exactly once, and reconciles a lost upload response', async t => {
  const fixture = await serve(t, { loseResponse: true });
  const provider = openDriveSandbox(config(fixture));
  assert.deepEqual(await provider.observe(operation), { state: 'absent' });
  assert.equal(fixture.uploadAttempts, 0);
  await assert.rejects(provider.apply(operation));
  const proof = await provider.observe(operation);
  assert.equal(proof.state, 'applied');
  assert.equal(proof.receipt.operationId, operation.id);
  assert.match(proof.receipt.digest, /^[a-f0-9]{64}$/);
  assert.deepEqual(fixture.record.bytes, newBytes);
  await assert.rejects(provider.apply(operation), /verified absent/i);
  assert.equal(fixture.uploadAttempts, 1);
});

test('creates a file only at the fixed generated ID and verifies its readback', async t => {
  const fixture = await serve(t, { create: true });
  const provider = openDriveSandbox(config(fixture, 'create'));
  assert.deepEqual(await provider.observe(operation), { state: 'absent' });
  assert.equal(await provider.apply(operation), undefined);
  assert.equal((await provider.observe(operation)).state, 'applied');
  assert.equal(fixture.record.metadata.id, fileId);
  assert.equal(fixture.uploadAttempts, 1);
});

test('a concurrent replacement or changed bytes stay unknown and cannot replay the upload', async t => {
  const race = await serve(t, { concurrentMutation: true });
  const provider = openDriveSandbox(config(race));
  await assert.rejects(provider.apply(operation));
  assert.deepEqual(await provider.observe(operation), { state: 'unknown' });
  await assert.rejects(provider.apply(operation), /verified absent/i);
  assert.equal(race.uploadAttempts, 1);
  assert.deepEqual(race.record.bytes, baselineBytes);

  const mismatch = await serve(t, { downloadBytes: newBytes });
  const mismatched = openDriveSandbox(config(mismatch));
  assert.deepEqual(await mismatched.observe(operation), { state: 'unknown' });
  await assert.rejects(mismatched.apply(operation), /verified absent/i);
  assert.equal(mismatch.uploadAttempts, 0);
});

test('redirects are not followed, and sandbox scope and opaque placement are required', async t => {
  const destination = await serve(t);
  const redirected = await serve(t, { redirect: destination.origin + '/redirected' });
  const provider = openDriveSandbox(config(redirected));
  assert.deepEqual(await provider.observe(operation), { state: 'unknown' });
  await assert.rejects(provider.apply(operation), /verified absent/i);
  assert.deepEqual(destination.requests, []);

  const different = await serve(t, { folderScope: 'different-sandbox' });
  const wrongScope = openDriveSandbox(config(different));
  assert.deepEqual(await wrongScope.observe(operation), { state: 'unknown' });
  await assert.rejects(wrongScope.apply(operation), /verified absent/i);
  assert.equal(different.uploadAttempts, 0);
  assert.ok(different.requests.every(([, path]) => path.endsWith(folderId)));

  const unmarked = await serve(t, { responseScope: 'different-sandbox' });
  assert.deepEqual(await openDriveSandbox(config(unmarked)).observe(operation), { state: 'unknown' });
  assert.throws(() => openDriveSandbox({ ...config(redirected), origin: 'https://www.googleapis.com' }), /loopback/i);
  assert.throws(() => openDriveSandbox({ ...config(redirected), accessToken: 'ya29.production-token' }), /fixture credential/i);
  const unsafe = config(redirected);
  unsafe.targets[0].fileId = '../production';
  assert.throws(() => openDriveSandbox(unsafe), /target/i);
});
