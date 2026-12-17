import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readQaPdf } from '../../src/WorkflowApp.Runner/live-qa-pdf.mjs';

const cardId = 'a'.repeat(24);
const attachmentId = 'b'.repeat(24);
const authorization = 'OAuth fixture';
const pdf = Buffer.from('%PDF-1.7\nContenido de prueba\n%%EOF');
const origin = `https://api.trello.com/1/cards/${cardId}/attachments/${attachmentId}`;
const metadata = { id: attachmentId, name: 'Factura de prueba.pdf', bytes: pdf.length,
  mimeType: 'application/pdf', isUpload: true };

function fixture(options = {}) {
  const calls = [];
  const authorize = async () => authorization;
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    if (calls.length === 1) return options.metadataResponse ?? Response.json({ ...metadata, ...options.metadata });
    return options.downloadResponse ?? new Response(pdf, { headers: { 'Content-Type': 'application/octet-stream' } });
  };
  return { calls, authorize, fetchImpl };
}

test('reads the exact uploaded PDF from the card using authenticated fixed-host GET requests', async () => {
  const provider = fixture({ metadata: { url: 'https://untrusted.example/externo.pdf' } });
  assert.deepEqual(await readQaPdf(cardId, attachmentId, provider), pdf);
  assert.deepEqual(provider.calls.map(call => call.url), [
    `${origin}?fields=id,name,bytes,mimeType,isUpload`,
    `${origin}/download/Factura%20de%20prueba.pdf`,
  ]);
  for (const { init } of provider.calls) {
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.authorization, authorization);
    assert.ok(init.signal instanceof AbortSignal);
  }
});

test('rejects malformed identities, mismatched metadata and external links before downloading', async t => {
  for (const [name, patch] of [
    ['another attachment', { id: 'c'.repeat(24) }],
    ['link-only attachment', { isUpload: false }],
    ['image attachment', { mimeType: 'image/png' }],
    ['path in file name', { name: '../factura.pdf' }],
    ['oversized attachment', { bytes: 10 * 1024 * 1024 + 1 }],
  ]) {
    await t.test(name, async () => {
      const provider = fixture({ metadata: patch });
      await assert.rejects(readQaPdf(cardId, attachmentId, provider), /No se pudo verificar el PDF/);
      assert.equal(provider.calls.length, 1);
    });
  }
  const provider = fixture();
  await assert.rejects(readQaPdf('../other-card', attachmentId, provider), /No se pudo verificar el PDF/);
  await assert.rejects(readQaPdf(cardId, 'https://untrusted.example/adjunto', provider), /No se pudo verificar el PDF/);
  assert.equal(provider.calls.length, 0);
});

test('rejects redirected, partial or invalid PDF downloads without requesting another host', async t => {
  for (const [name, response] of [
    ['redirect', Response.redirect('https://untrusted.example/invoice.pdf')],
    ['partial HTTP response', new Response(pdf, { status: 206 })],
    ['truncated file', new Response(pdf.subarray(0, -1))],
    ['unrecognized contents', new Response(Buffer.alloc(pdf.length, 0x61))],
    ['stream exceeds the reported size', new Response(Buffer.concat([pdf, Buffer.from('!')]))],
  ]) {
    await t.test(name, async () => {
      const provider = fixture({ downloadResponse: response });
      await assert.rejects(readQaPdf(cardId, attachmentId, provider), /No se pudo verificar el PDF/);
      assert.equal(provider.calls.length, 2);
      assert.ok(provider.calls.every(call => call.url.startsWith(`${origin}`) && call.init.redirect === 'error'));
    });
  }
});
