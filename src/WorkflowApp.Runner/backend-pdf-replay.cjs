const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { lstat, mkdtemp, readFile, realpath, rename, rm, writeFile } = require('node:fs/promises');
const { createRequire, Module } = require('node:module');
const { dirname, isAbsolute, join, relative, resolve } = require('node:path');

const sha256 = value => createHash('sha256').update(value).digest('hex');
const sha = /^[a-f0-9]{64}$/;
const objectId = /^[a-f0-9]{24}$/;
const checkoutId = /^[a-f0-9]{40}$/;
const savedStates = new Set(['reproduced', 'reconciled', 'unavailable']);
const providerDetails = new Set(['verified-totals-and-rows', 'expected-values-differ', 'header-rejected',
  'other-validation-error', 'provider-unavailable']);
const checkNames = ['expectedTotal', 'expectedInternalTax', 'expectedVatWithholding', 'expectedRows',
  'expectedNet', 'expectedVat', 'expectedOtherTaxes',
  'expectedInternalTaxBeforeExpansion', 'expectedInternalTaxAfterExpansion', 'matchesOtherFields'];
const endpoint = 'https://api.openai.com/v1';
const orientationDegrees = 270;
const maxPdfBytes = 2_097_152;
const cents = value => Number.isFinite(value) ? Math.round(value * 100) : null;

function validPlan(plan) {
  const expected = plan?.expected;
  return plan?.schemaVersion === 1 && plan.ticket === 25849 &&
    objectId.test(plan.qaCommentId) && objectId.test(plan.attachmentId) && sha.test(plan.pdfSha256) &&
    typeof plan.pdfPath === 'string' && isAbsolute(plan.pdfPath) &&
    Number.isSafeInteger(plan.pdfSizeBytes) && plan.pdfSizeBytes > 0 && plan.pdfSizeBytes <= maxPdfBytes &&
    typeof plan.backendCheckout === 'string' && isAbsolute(plan.backendCheckout) && checkoutId.test(plan.backendSha) &&
    typeof plan.revisionIva === 'boolean' && typeof plan.revisionInteractiva === 'boolean' &&
    [expected?.totalCents, expected?.internalTaxCents, expected?.vatWithholdingCents, expected?.rowCount]
      .every(value => Number.isSafeInteger(value) && value > 0) && expected.rowCount <= 500 &&
    [expected.netCents, expected.vatCents, expected.otherTaxesCents].every(value =>
      value === undefined || (Number.isSafeInteger(value) && value >= 0));
}

async function privateFile(path, maxBytes) {
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || info.size === 0 || info.size > maxBytes ||
      relative(resolve(path), await realpath(path)) !== '') throw Error('unsafe-file');
  const bytes = await readFile(path);
  if (bytes.length !== info.size) throw Error('file-changed');
  return bytes;
}

function verifiedCheckout(checkout, commit) {
  const readGit = (...args) => execFileSync('git', ['-C', checkout, ...args], {
    windowsHide: true, encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
  return relative(checkout, readGit('rev-parse', '--show-toplevel')) === '' &&
    relative(join(checkout, '.git'), readGit('rev-parse', '--path-format=absolute', '--git-common-dir')) === '' &&
    readGit('rev-parse', '--abbrev-ref', 'HEAD') === 'master' && readGit('rev-parse', 'HEAD') === commit &&
    !readGit('status', '--porcelain=v1', '--untracked-files=all', '--', 'src', 'prisma', 'package.json', 'tsconfig.json');
}

function providerSettings(file, environment = process.env) {
  const value = name => (environment[name] ?? file[name])?.trim();
  const baseURL = value('OPENAI_BASE_URL') || endpoint;
  return { baseURL, apiKey: ['OPENAI_API_KEY', 'OPENAI_APIKEY', 'CHATGPT_API_KEY'].map(value).find(Boolean),
    organization: value('OPENAI_ORG_ID'), project: value('OPENAI_PROJECT_ID') };
}

function matchesExpected(document, expected) {
  return { expectedTotal: cents(document.total) === expected.totalCents,
    expectedInternalTax: cents(document.impuestos_internos) === expected.internalTaxCents,
    expectedVatWithholding: cents(document.percepcion_iva) === expected.vatWithholdingCents,
    expectedRows: Array.isArray(document.items) && document.items.length === expected.rowCount,
    ...(expected.netCents !== undefined && { expectedNet: cents(document.neto) === expected.netCents }),
    ...(expected.vatCents !== undefined && { expectedVat: cents(document.iva) === expected.vatCents }),
    ...(expected.otherTaxesCents !== undefined && { expectedOtherTaxes: cents(document.otros_impuestos) === expected.otherTaxesCents }) };
}

async function readProvider({ backend, file, client, plan }) {
  const options = { revisionIva: plan.revisionIva, revisionInteractiva: plan.revisionInteractiva };
  let rejected;
  try {
    const document = await backend.leerDocumentoProveedor(client, [file], undefined, options, data => { rejected = data; });
    backend.normalizarDocumentoProveedor(document, options);
    const checks = matchesExpected(document, plan.expected);
    return { state: Object.values(checks).every(Boolean) ? 'reconciled' : 'unavailable',
      detail: Object.values(checks).every(Boolean) ? 'verified-totals-and-rows' : 'expected-values-differ', checks };
  } catch (error) {
    if (rejected && error instanceof backend.LecturaProveedorError && error.status === 422) {
      const before = rejected.antes.tributos.some(item => item.tipo === 'impuesto_interno' &&
        cents(item.importe) === plan.expected.internalTaxCents);
      const after = cents(rejected.despues.internos) === plan.expected.internalTaxCents;
      const matchesOtherFields = cents(rejected.despues.total) === plan.expected.totalCents &&
        cents(rejected.despues.percepcionIva) === plan.expected.vatWithholdingCents &&
        rejected.despues.renglones.length === plan.expected.rowCount &&
        (plan.expected.netCents === undefined || cents(rejected.despues.neto) === plan.expected.netCents) &&
        (plan.expected.vatCents === undefined || cents(rejected.despues.iva) === plan.expected.vatCents);
      return { state: !after && matchesOtherFields ? 'reproduced' : 'unavailable', detail: 'header-rejected',
        checks: { expectedInternalTaxBeforeExpansion: before, expectedInternalTaxAfterExpansion: after, matchesOtherFields } };
    }
    const status = Number.isSafeInteger(error?.status) ? error.status : null;
    return { state: 'unavailable', detail: status === 422 ? 'other-validation-error' : 'provider-unavailable', status };
  }
}

async function readSaved(path, stamp, expected) {
  try {
    const value = JSON.parse(await privateFile(path, 4096));
    if (!Object.entries(stamp).every(([key, expected]) => value[key] === expected) ||
        !savedStates.has(value.state) || !providerDetails.has(value.detail) ||
        !Number.isSafeInteger(value.pages) || value.pages < 1 || value.pages > 10) throw Error('previous-result-invalid');
    const checks = Object.fromEntries(checkNames.filter(key => typeof value.checks?.[key] === 'boolean')
      .map(key => [key, value.checks[key]]));
    if (value.state === 'reconciled' && (value.detail !== 'verified-totals-and-rows' ||
        !Object.keys(matchesExpected({}, expected)).every(key => checks[key] === true))) throw Error('previous-result-invalid');
    if (value.state === 'reproduced' && (value.detail !== 'header-rejected' ||
        checks.expectedInternalTaxAfterExpansion !== false || checks.matchesOtherFields !== true)) throw Error('previous-result-invalid');
    return { ...stamp, state: value.state, detail: value.detail, pages: value.pages,
      ...(Object.keys(checks).length && { checks }), ...(Number.isSafeInteger(value.status) && { status: value.status }) };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function journalFor(prefix) {
  return { intent: prefix + '.intent.json', result: prefix + '.result.json' };
}

async function previousExperiment(journal, stamp, expected) {
  const saved = await readSaved(journal.result, stamp, expected);
  if (saved) return saved;
  try {
    await lstat(journal.intent);
    return { ...stamp, state: 'unavailable', detail: 'provider-result-uncertain' };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function rotateForComparison(pdf, { PDFDocument, degrees }) {
  const doc = await PDFDocument.load(pdf, { ignoreEncryption: false, updateMetadata: false, throwOnInvalidObject: true });
  if (doc.isEncrypted || doc.getPageCount() !== 1 || doc.getPage(0).getRotation().angle !== 0)
    throw Error('orientation-source-unverified');
  doc.getPage(0).setRotation(degrees(orientationDegrees));
  return Buffer.from(await doc.save({ addDefaultPage: false, useObjectStreams: false, updateFieldAppearances: false }));
}

async function executeIsolated({ planPath, plan, buffer, originalPdf, stamp, journal }) {
  const checkout = await realpath(plan.backendCheckout);
  if (relative(checkout, plan.backendCheckout) !== '' || !verifiedCheckout(checkout, plan.backendSha))
    return { ...stamp, state: 'unavailable', detail: 'backend-sha-unverified' };
  const fromBackend = createRequire(join(checkout, 'package.json'));
  const { parse } = fromBackend('dotenv');
  const env = await readFile(join(checkout, '.env')).then(parse, error => {
    if (error.code === 'ENOENT') return {};
    throw error;
  });
  const provider = providerSettings(env);
  if (provider.baseURL.replace(/\/$/, '') !== endpoint)
    return { ...stamp, state: 'unavailable', detail: 'provider-target-unverified' };
  if (!provider.apiKey) return { ...stamp, state: 'missing-credential', detail: 'company-provider-not-configured' };
  if (originalPdf && !(await rotateForComparison(originalPdf, fromBackend('pdf-lib'))).equals(buffer))
    return { ...stamp, state: 'unavailable', detail: 'orientation-derivative-unverified' };

  const parent = await realpath(dirname(planPath));
  const build = await mkdtemp(join(parent, 'backend-pdf-build-'));
  try {
    execFileSync(process.execPath, [fromBackend.resolve('typescript/bin/tsc'), '-p', join(checkout, 'tsconfig.json'),
      '--outDir', build], { cwd: checkout, windowsHide: true, timeout: 90_000, stdio: 'ignore' });
    if (!verifiedCheckout(checkout, plan.backendSha)) return { ...stamp, state: 'unavailable', detail: 'backend-sha-unverified' };
    process.env.NODE_PATH = join(checkout, 'node_modules');
    Module._initPaths();
    const { validarArchivosProveedor } = require(join(build, 'services/ia/remito-imagen.js'));
    const [file] = await validarArchivosProveedor([{ buffer, mimetype: 'application/pdf' }]);
    const evidence = { ...stamp, pages: file.paginas };

    // The installed OpenAI SDK enables HTTP dumps through DEBUG=true.
    process.env.DEBUG = 'false';
    const OpenAI = fromBackend('openai');
    const client = new OpenAI({ ...provider, baseURL: endpoint, timeout: 90_000, maxRetries: 0 });
    const backend = require(join(build, 'services/ia/remito-documento.service.js'));
    try {
      await writeFile(journal.intent, JSON.stringify(evidence), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code === 'EEXIST') return { ...evidence, state: 'unavailable', detail: 'provider-result-uncertain' };
      throw error;
    }
    const result = { ...evidence, ...await readProvider({ backend, file, client, plan }) };
    const temporary = `${journal.result}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(result), { flag: 'wx', mode: 0o600 });
    await rename(temporary, journal.result);
    return result;
  } finally {
    const actual = await realpath(build);
    if (relative(build, actual) === '' && dirname(actual) === parent) await rm(actual, { recursive: true, force: true });
  }
}

async function orientationPlan(planPath, baseStamp) {
  let sidecar;
  try {
    sidecar = JSON.parse((await privateFile(planPath + '.orientation.json', 4096)).toString('utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
  if (sidecar?.schemaVersion !== 1 || sidecar.planSha256 !== baseStamp.planSha256 ||
      sidecar.originalPdfSha256 !== baseStamp.pdfSha256 || sidecar.rotationDegrees !== orientationDegrees ||
      !sha.test(sidecar.derivativePdfSha256) || sidecar.derivativePdfSha256 === baseStamp.pdfSha256 ||
      !isAbsolute(sidecar.derivativePdfPath ?? '') || !Number.isSafeInteger(sidecar.derivativePdfSizeBytes) ||
      sidecar.derivativePdfSizeBytes <= 0 || sidecar.derivativePdfSizeBytes > maxPdfBytes ||
      !sha.test(sidecar.evidenceSha256) || !isAbsolute(sidecar.evidencePath ?? '')) throw Error('orientation-plan-invalid');
  const proofBytes = await privateFile(sidecar.evidencePath, 16_384);
  if (sha256(proofBytes) !== sidecar.evidenceSha256) throw Error('orientation-plan-invalid');
  const proof = JSON.parse(proofBytes.toString('utf8').replace(/^\uFEFF/, ''));
  const supports = kind => {
    const observed = proof.sources?.find(source => source.variant === kind);
    return observed?.internalTaxConfirmed === true && observed?.vatWithholdingConfirmed === true &&
      observed?.totalConfirmed === true && observed?.internalLabel === true && observed?.perceptionLabel === true;
  };
  if (proof.documentSha256 !== baseStamp.pdfSha256 || proof.qaReturnId !== baseStamp.qaCommentId ||
      proof.providerRequestPerformed !== false || !supports('PDF raster rotated 270 degrees') ||
      !supports('JPEG support rotated 270 degrees')) throw Error('orientation-plan-invalid');
  const buffer = await privateFile(sidecar.derivativePdfPath, sidecar.derivativePdfSizeBytes);
  if (buffer.length !== sidecar.derivativePdfSizeBytes || sha256(buffer) !== sidecar.derivativePdfSha256)
    throw Error('orientation-plan-invalid');
  return { buffer, stamp: { ...baseStamp, rotationDegrees: orientationDegrees,
    derivativePdfSha256: sidecar.derivativePdfSha256, orientationEvidenceSha256: sidecar.evidenceSha256 } };
}

async function verifyOrientation(plan, original, derived) {
  const checkout = await realpath(plan.backendCheckout);
  if (relative(checkout, plan.backendCheckout) !== '' || !verifiedCheckout(checkout, plan.backendSha)) return false;
  const fromBackend = createRequire(join(checkout, 'package.json'));
  return (await rotateForComparison(original, fromBackend('pdf-lib'))).equals(derived);
}

async function replay(planPath, { execute = executeIsolated, verifyDerivative = verifyOrientation } = {}) {
  if (typeof planPath !== 'string' || !isAbsolute(planPath)) return { state: 'unavailable', detail: 'invalid-plan' };
  const bytes = await privateFile(planPath, 16_384);
  const plan = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  if (!validPlan(plan)) return { state: 'unavailable', detail: 'invalid-plan' };
  const planSha256 = sha256(bytes);
  const stamp = { planSha256, ticket: plan.ticket, qaCommentId: plan.qaCommentId, attachmentId: plan.attachmentId,
    pdfSha256: plan.pdfSha256, backendSha: plan.backendSha };
  const buffer = await privateFile(plan.pdfPath, plan.pdfSizeBytes);
  if (buffer.length !== plan.pdfSizeBytes || sha256(buffer) !== plan.pdfSha256)
    return { ...stamp, state: 'unavailable', detail: 'pdf-integrity' };
  const prefix = `${planPath}.${planSha256}`;
  const journal = journalFor(prefix);
  const actual = await previousExperiment(journal, stamp, plan.expected);

  let comparison;
  let orientationInvalid = false;
  try {
    comparison = await orientationPlan(planPath, stamp);
    if (comparison && !await verifyDerivative(plan, buffer, comparison.buffer)) throw Error('orientation-derivative-unverified');
  } catch {
    comparison = null;
    orientationInvalid = true;
  }
  const base = { ...(actual ?? await execute({ planPath, plan, buffer, stamp, journal })),
    ...(comparison && { orientationReady: true }) };
  if (!actual || base.state !== 'reproduced') return base;
  if (orientationInvalid) return { ...base, orientationComparison: { state: 'unavailable', detail: 'orientation-plan-invalid' } };
  if (!comparison) return base;
  // A corrected orientation never substitutes for the original outcome.
  // B's stable journal prevents another call if the comparison changes or is interrupted.
  const comparisonJournal = journalFor(prefix + '.orientation-270');
  try {
    const previous = await previousExperiment(comparisonJournal, comparison.stamp, plan.expected);
    const result = previous ?? await execute({ planPath, plan, ...comparison, originalPdf: buffer, journal: comparisonJournal });
    return { ...base, orientationComparison: result };
  } catch {
    return { ...base, orientationComparison: { state: 'unavailable', detail: 'orientation-result-unverified' } };
  }
}

if (require.main === module) {
  replay(process.argv[2]).catch(() => ({ state: 'unavailable', detail: 'isolated-replay-failed' }))
    .then(result => process.stdout.write(`${JSON.stringify(result)}\n`));
}

module.exports = { providerSettings, readProvider, replay, rotateForComparison, validPlan };
