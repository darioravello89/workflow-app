import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as qaEvidence from '../../src/WorkflowApp.Runner/live-qa-pdf.mjs';

const { qaImageExtension, readQaImage, renderQaGifFrames } = qaEvidence;

const card = 'a'.repeat(24);
const attachment = 'b'.repeat(24);
const authorization = 'OAuth fixture';
const endpoint = `https://api.trello.com/1/cards/${card}/attachments/${attachment}`;
const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
const jpg = Buffer.from('ffd8ffe00000000000000000', 'hex');
const webp = Buffer.from('524946460000000057454250', 'hex');
const gif = Buffer.from('R0lGODlhCAAGAIEAAP////8AAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQEDwAAACwAAAAACAAGAAAIDwADABhIsKDBgwgTKhwYEAAh+QQNRgACACwAAAAAAgABAIH///8AAP8AAAAAAAAIBQABBAgIACH5BAUeAAIALAAAAAACAAIAgf///wD/AAAAAAAAAAgHAAUACCAgIAA7', 'base64');
const invalid = /No se pudo verificar la captura/;

function provider({ metadata, download } = {}) {
  const calls = [];
  return { calls, authorize: async () => authorization, async fetchImpl(url, options) {
    calls.push({ url: String(url), options });
    if (calls.length === 1) return Response.json({ id: attachment, name: 'Captura de caja.png',
      bytes: png.length, mimeType: 'image/png', isUpload: true, ...metadata });
    return download ?? new Response(png);
  } };
}

test('downloads the verified original via authenticated Trello GETs, ignoring the supplied attachment URL', async () => {
  const source = provider({ metadata: { url: 'https://untrusted.example/imagen.png' } });
  assert.deepEqual(await readQaImage(card, attachment, source), { bytes: png, mimeType: 'image/png' });
  assert.deepEqual(source.calls.map(call => call.url), [
    `${endpoint}?fields=id,name,bytes,mimeType,isUpload`, `${endpoint}/download/Captura%20de%20caja.png`,
  ]);
  for (const { options } of source.calls) {
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.authorization, authorization);
    assert.ok(options.signal instanceof AbortSignal);
  }
});

test('rejects foreign, non-image, traversal and oversized attachment metadata before downloading', async () => {
  for (const metadata of [
    { id: 'c'.repeat(24) }, { isUpload: false }, { name: '../captura.png' },
    { mimeType: 'image/svg+xml' }, { mimeType: 'application/pdf' }, { bytes: 4 * 1024 * 1024 + 1 },
  ]) {
    const source = provider({ metadata });
    await assert.rejects(readQaImage(card, attachment, source), invalid);
    assert.equal(source.calls.length, 1);
  }
  const source = provider();
  await assert.rejects(readQaImage('../other-card', attachment, source), invalid);
  await assert.rejects(readQaImage(card, 'https://untrusted.example/capture', source), invalid);
  assert.equal(source.calls.length, 0);
});

test('requires a complete response and matching file signatures for PNG, JPEG, WebP and GIF', async () => {
  const formats = [[png, 'image/png', 'png'], [jpg, 'image/jpeg', 'jpg'], [webp, 'image/webp', 'webp'], [gif, 'image/gif', 'gif']];
  for (const [bytes, mimeType, extension] of formats) {
    assert.equal(qaImageExtension(bytes, mimeType), extension);
    const source = provider({ metadata: { bytes: bytes.length, mimeType }, download: new Response(bytes) });
    assert.deepEqual(await readQaImage(card, attachment, source), { bytes, mimeType });
  }
  for (const download of [
    Response.redirect('https://untrusted.example/img.png'), new Response(png, { status: 206 }),
    new Response(png.subarray(0, -1)), new Response(Buffer.concat([png, Buffer.from('!')])), new Response(webp),
  ]) {
    const source = provider({ download });
    await assert.rejects(readQaImage(card, attachment, source), invalid);
    assert.equal(source.calls.length, 2);
  }
});

test('decodes distinct GIF frames in playback order with their timestamps', { skip: process.platform !== 'win32' }, async () => {
  const frames = await renderQaGifFrames(gif);
  assert.deepEqual(frames.map(({ index, atMs }) => [index, atMs]), [[0, 0], [1, 150], [2, 850]]);
  assert.ok(frames.every(({ bytes }) => qaImageExtension(bytes, 'image/png') === 'png'));
  assert.equal(new Set(frames.map(({ bytes }) => bytes.toString('base64'))).size, frames.length);
  const broken = Buffer.from(gif);
  broken.writeUInt16LE(65535, 6);
  await assert.rejects(renderQaGifFrames(broken), /GIF/);
});
