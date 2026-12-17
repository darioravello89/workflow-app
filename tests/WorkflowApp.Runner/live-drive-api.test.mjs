import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createDriveReadTransport } from '../../src/WorkflowApp.Runner/live-drive-api.mjs';
import { createLiveDrive } from '../../src/WorkflowApp.Runner/live-drive.mjs';

const fileId = 'fixture-file-identifier';
const content = Buffer.from('abcdefghi');
const media = data => Readable.from([data]);
const limits = { rangeThresholdBytes: 4, rangeBytes: 2, rangeTimeoutMs: 1000 };

function fixture(respond, options = limits) {
  const get = async (params, request) => {
    assert.equal(params.fileId, fileId);
    assert.equal(params.supportsAllDrives, true);
    if (!params.alt) return { data: { size: String(content.length) } };
    return respond(request);
  };
  return createDriveReadTransport(get, options);
}

function range(request) {
  assert.equal(request.headers['Accept-Encoding'], 'identity');
  assert.equal(request.responseType, 'stream');
  assert.ok(request.signal instanceof AbortSignal);
  const [, startText, endText] = /^bytes=(\d+)-(\d+)$/.exec(request.headers.Range);
  const start = Number(startText);
  const end = Number(endText);
  return { start, end, headers: new Headers({ 'Content-Range': `bytes ${start}-${end}/${content.length}` }),
    data: media(content.subarray(start, end + 1)), status: 206 };
}

async function download(reader) {
  await reader.metadata(fileId);
  const chunks = [];
  for await (const bytes of await reader.media(fileId)) chunks.push(bytes);
  return Buffer.concat(chunks);
}

test('assembles out-of-order responses in byte order with at most three requests at a time', async () => {
  const completed = [];
  let concurrent = 0;
  let peak = 0;
  const reader = fixture(async request => {
    const response = range(request);
    concurrent++;
    peak = Math.max(peak, concurrent);
    await Promise.resolve();
    if (response.start === 0) await delay(20);
    completed.push(response.start);
    concurrent--;
    return response;
  });
  assert.deepEqual(await download(reader), content);
  assert.equal(peak, 3);
  assert.deepEqual(completed, [2, 4, 0, 6, 8]);
});

test('rejects responses that ignore the range, report a different file, or return encoded bytes', async () => {
  for (const change of [response => { response.status = 200; },
    response => response.headers.set('Content-Range', 'bytes 0-1/10'),
    response => response.headers.set('Content-Encoding', 'gzip')]) {
    const reader = fixture(async request => {
      const response = range(request);
      if (response.start === 0) change(response);
      return response;
    });
    await assert.rejects(download(reader), /LIVE_DRIVE_RANGE_RESPONSE/);
  }
});

test('rejects both a truncated stream and a stream longer than its claimed range', async () => {
  for (const data of [Buffer.from('a'), Buffer.from('abc')]) {
    const reader = fixture(async request => {
      const response = range(request);
      if (response.start === 0) response.data = media(data);
      return response;
    });
    await assert.rejects(download(reader), /LIVE_DRIVE_RANGE_SIZE/);
  }
});

test('the range deadline covers a body that stalls after headers have arrived', async () => {
  const keepProcessAlive = delay(100);
  let stalled;
  const reader = fixture(async request => {
    const response = range(request);
    if (response.start === 0) stalled = response.data = new PassThrough();
    return response;
  }, { ...limits, rangeTimeoutMs: 20 });
  await assert.rejects(download(reader), { name: 'AbortError' });
  assert.equal(stalled.destroyed, true);
  await keepProcessAlive;
});

test('a small file continues through a single streaming download', async () => {
  let requests = 0;
  const reader = fixture(async request => {
    requests++;
    assert.deepEqual(request, { responseType: 'stream', timeout: 240_000 });
    return { data: media(content) };
  }, { rangeThresholdBytes: content.length });
  assert.deepEqual(await download(reader), content);
  assert.equal(requests, 1);
});

test('a complete range stream still requires the sealed hash and stable Drive version', async () => {
  const sha256 = createHash('sha256').update(content).digest('hex');
  const target = { id: fileId, folderId: 'fixture-folder-identifier', name: 'installer.exe', baselineSha256: 'a'.repeat(64) };
  const scope = { commit: 'b'.repeat(40), targets: { 'installer-drive': fileId } };
  for (const { corrupt, changedVersion, expected } of [
    { corrupt: true, expected: 'unknown' }, { changedVersion: true, expected: 'unknown' }, { expected: 'applied' },
  ]) {
    let metadataReads = 0;
    const reader = createDriveReadTransport(async (params, request) => {
      if (!params.alt) return { data: { id: fileId, parents: [target.folderId], name: target.name,
        version: changedVersion ? String(++metadataReads) : '1', size: String(content.length), sha256Checksum: sha256 } };
      const response = range(request);
      if (corrupt && response.start === 0) response.data = media(Buffer.from('xy'));
      return response;
    }, limits);
    const drive = createLiveDrive({ reader, targets: { 'installer-drive': target } });
    const result = await drive.observe('installer-drive', scope, { sha256, sizeBytes: content.length });
    assert.equal(result.state, expected);
    assert.equal(result.receipt?.readBackVerified, expected === 'applied' ? true : undefined);
  }
});
