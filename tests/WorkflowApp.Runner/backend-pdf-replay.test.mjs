import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import replay from '../../src/WorkflowApp.Runner/backend-pdf-replay.cjs';

const plan = { schemaVersion: 1, ticket: 25849, qaCommentId: '0'.repeat(24), attachmentId: '1'.repeat(24),
  pdfPath: resolve('sealed.pdf'), pdfSha256: 'a'.repeat(64), pdfSizeBytes: 1024, backendCheckout: resolve('backend'),
  backendSha: '2'.repeat(40), revisionIva: true, revisionInteractiva: true,
  expected: { totalCents: 300000, internalTaxCents: 15000, vatWithholdingCents: 5000, rowCount: 2 } };

test('requires the sealed PDF and precise QA expectations', () => {
  assert.equal(replay.validPlan(plan), true);
  assert.equal(replay.validPlan({ ...plan, pdfPath: 'relative.pdf' }), false);
  assert.equal(replay.validPlan({ ...plan, expected: { ...plan.expected, rowCount: 0 } }), false);
  assert.equal(replay.validPlan({ ...plan, backendSha: 'upstream' }), false);
});

test('matches the Backend credential precedence and keeps an explicitly empty value', () => {
  assert.equal(replay.providerSettings({ OPENAI_API_KEY: 'masked' }, { OPENAI_API_KEY: '' }).apiKey, undefined);
  assert.equal(replay.providerSettings({ OPENAI_API_KEY: '', OPENAI_APIKEY: 'configured' }, {}).apiKey, 'configured');
  assert.equal(replay.providerSettings({}, {}).baseURL, 'https://api.openai.com/v1');
});

test('an accepted PDF only counts when the Backend normalization and expected amounts agree', async () => {
  const result = { total: 3000, impuestos_internos: 150, percepcion_iva: 50,
    items: [{ privateSupplierData: 'omit' }, { privateSupplierData: 'omit' }] };
  const backend = { leerDocumentoProveedor: async () => result, normalizarDocumentoProveedor() {} };
  const input = { backend, file: {}, client: {}, plan };
  const verified = await replay.readProvider(input);
  assert.equal(verified.state, 'reconciled');
  assert.equal(JSON.stringify(verified).includes('omit'), false);
  result.impuestos_internos = 151;
  assert.equal((await replay.readProvider(input)).state, 'unavailable');
});

test('a captured failure identifies omitted tax without exposing amounts, row contents or error messages', async () => {
  class LecturaProveedorError extends Error { status = 422; }
  const backend = { LecturaProveedorError, async leerDocumentoProveedor(client, files, metrics, options, capture) {
    assert.deepEqual(options, { revisionIva: true, revisionInteractiva: true });
    capture({ antes: { tributos: [{ tipo: 'impuesto_interno', importe: 150 }] },
      despues: { total: 3000, percepcionIva: 50, internos: null, renglones: [{ private: 'omit' }, { private: 'omit' }] } });
    throw new LecturaProveedorError('omit');
  } };
  const result = await replay.readProvider({ backend, file: {}, client: {}, plan });
  assert.deepEqual(result, { state: 'reproduced', detail: 'header-rejected',
    checks: { expectedInternalTaxBeforeExpansion: true, expectedInternalTaxAfterExpansion: false, matchesOtherFields: true } });
});

test('a durable request intent blocks another provider call and reuses the exact verified result', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-pdf-replay-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sha256 = input => createHash('sha256').update(input).digest('hex');
  const pdf = Buffer.from('test pdf');
  const pdfPath = join(dir, 'proof.pdf');
  const path = join(dir, 'plan.json');
  const current = { ...plan, pdfPath, pdfSha256: sha256(pdf), pdfSizeBytes: pdf.length };
  const json = JSON.stringify(current);
  const planSha256 = sha256(json);
  const stamp = { planSha256, ticket: plan.ticket, qaCommentId: plan.qaCommentId, attachmentId: plan.attachmentId,
    pdfSha256: current.pdfSha256, backendSha: plan.backendSha };
  await writeFile(pdfPath, pdf);
  await writeFile(path, json);
  await writeFile(`${path}.${planSha256}.intent.json`, JSON.stringify(stamp));
  assert.deepEqual(await replay.replay(path), { ...stamp, state: 'unavailable', detail: 'provider-result-uncertain' });
  const resultPath = `${path}.${planSha256}.result.json`;
  const saved = { ...stamp, state: 'reconciled', detail: 'verified-totals-and-rows', pages: 1,
    checks: { expectedTotal: true, expectedInternalTax: true, expectedVatWithholding: true } };
  await writeFile(resultPath, JSON.stringify(saved));
  await assert.rejects(replay.replay(path), /previous-result-invalid/);
  saved.checks.expectedRows = true;
  await writeFile(resultPath, JSON.stringify({ ...saved, unsanitized_extra: 'omit' }));
  assert.deepEqual(await replay.replay(path), saved);
});

test('the rotated comparison is gated by a verified original mismatch and uses a separate durable journal', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-pdf-orientation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const digest = input => createHash('sha256').update(input).digest('hex');
  const pdf = Buffer.from('sealed A');
  const rotated = Buffer.from('sealed B');
  const pdfPath = join(dir, 'original.pdf');
  const derivativePath = join(dir, 'rotated.pdf');
  const evidencePath = join(dir, 'ocr.json');
  const path = join(dir, 'plan.json');
  const current = { ...plan, pdfPath, pdfSha256: digest(pdf), pdfSizeBytes: pdf.length };
  const json = JSON.stringify(current);
  const planSha256 = digest(json);
  const stamp = { planSha256, ticket: plan.ticket, qaCommentId: plan.qaCommentId, attachmentId: plan.attachmentId,
    pdfSha256: current.pdfSha256, backendSha: plan.backendSha };
  const receipts = ['PDF raster rotated 270 degrees', 'JPEG support rotated 270 degrees']
    .map(variant => ({ variant, internalTaxConfirmed: true, vatWithholdingConfirmed: true,
      totalConfirmed: true, internalLabel: true, perceptionLabel: true }));
  const proof = JSON.stringify({ documentSha256: current.pdfSha256, qaReturnId: plan.qaCommentId,
    providerRequestPerformed: false, sources: receipts });
  const sidecar = { schemaVersion: 1, planSha256, originalPdfSha256: current.pdfSha256, rotationDegrees: 270,
    derivativePdfPath: derivativePath, derivativePdfSha256: digest(rotated), derivativePdfSizeBytes: rotated.length,
    evidencePath, evidenceSha256: digest(proof) };
  await writeFile(pdfPath, pdf);
  await writeFile(path, json);
  await writeFile(derivativePath, rotated);
  await writeFile(evidencePath, proof);
  await writeFile(path + '.orientation.json', JSON.stringify(sidecar));
  const calls = [];
  const execute = async request => {
    calls.push(request);
    return { ...request.stamp, state: 'missing-credential', detail: 'company-provider-not-configured' };
  };
  const verifyDerivative = async (sourcePlan, original, derivative) => sourcePlan.backendSha === plan.backendSha &&
    original.equals(pdf) && derivative.equals(rotated);
  const options = { execute, verifyDerivative };

  const initial = await replay.replay(path, options);
  assert.equal(initial.state, 'missing-credential');
  assert.equal(initial.orientationReady, true);
  assert.equal(initial.orientationComparison, undefined);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].buffer, pdf);
  assert.equal(calls[0].journal.intent, `${path}.${planSha256}.intent.json`);

  const originalIntent = { ...stamp, pages: 1 };
  await writeFile(`${path}.${planSha256}.intent.json`, JSON.stringify(originalIntent));
  assert.equal((await replay.replay(path, options)).detail, 'provider-result-uncertain');
  assert.equal(calls.length, 1);
  const original = { ...originalIntent, state: 'reproduced', detail: 'header-rejected',
    checks: { expectedInternalTaxAfterExpansion: false, matchesOtherFields: true } };
  await writeFile(`${path}.${planSha256}.result.json`, JSON.stringify(original));
  const comparison = await replay.replay(path, options);
  assert.equal(comparison.state, 'reproduced');
  assert.equal(comparison.orientationComparison.state, 'missing-credential');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].buffer, rotated);
  assert.deepEqual(calls[1].originalPdf, pdf);
  assert.equal(calls[1].journal.intent, `${path}.${planSha256}.orientation-270.intent.json`);
  assert.equal(calls[1].stamp.derivativePdfSha256, sidecar.derivativePdfSha256);

  const comparisonIntent = { ...calls[1].stamp, pages: 1 };
  await writeFile(calls[1].journal.intent, JSON.stringify(comparisonIntent));
  const uncertain = await replay.replay(path, options);
  assert.equal(uncertain.orientationComparison.detail, 'provider-result-uncertain');
  assert.equal(calls.length, 2);
  const received = { ...comparisonIntent, state: 'reconciled', detail: 'verified-totals-and-rows',
    checks: { expectedTotal: true, expectedInternalTax: true, expectedVatWithholding: true, expectedRows: true } };
  await writeFile(calls[1].journal.result, JSON.stringify({ ...received, unsanitized_extra: 'omit' }));
  const reconciled = await replay.replay(path, options);
  assert.equal(reconciled.state, 'reproduced');
  assert.equal(reconciled.orientationComparison.state, 'reconciled');
  assert.equal(JSON.stringify(reconciled).includes('omit'), false);
  assert.equal(calls.length, 2);

  await writeFile(derivativePath, Buffer.from('changed'));
  const invalid = await replay.replay(path, options);
  assert.equal(invalid.orientationComparison.detail, 'orientation-plan-invalid');
  assert.equal(invalid.orientationReady, undefined);
  assert.equal(calls.length, 2);
});
