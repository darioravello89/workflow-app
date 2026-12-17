import { createHash } from 'node:crypto';
import { lstat, mkdtemp, readFile, realpath, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const sha = /^[a-f0-9]{40}$/;
const stageLine = /^([0-7]{6}) ([a-f0-9]{40}) ([123])\t(.+)$/;
const syncInputs = new Set([
  'src/Integraciones/Sincronizador/Sincronizacion/Sincronizacion.java',
  'scripts/drive/__pycache__/ftps_upload.cpython-313.pyc',
  'src/META-INF/xsoft/novedades.json',
]);
const reviewedCashClosePaths = new Set([
  'src/ModuloVentas/Vistas/FormCierreDeCaja.java',
  'src/META-INF/xsoft/novedades.json',
]);
const restobarCashClosePaths = new Set([
  'src/ModuloRestobar/Vistas/formTicket.java',
  'src/ModuloVentas/Entidades/VentaDetalle.java',
  'src/ModuloVentas/Vistas/FormCierreDeCaja.java',
  'src/Utilidades/Pickers/FormProductoOpcionesPicker.java',
]);
const saleDetailRegression = 'test/ModuloVentas/Entidades/TicketVentaEnvasePersistenciaTest.java';
const blindCashCloseForm = 'src/ModuloVentas/Vistas/FormCierreCajaCiego.java';
const blindCashClosePaths = new Set([
  blindCashCloseForm,
  'src/META-INF/xsoft/novedades.json',
  'test/ModuloVentas/Vistas/FormCierreCajaCiegoDiferenciaTest.java',
  'test/ModuloVentas/Servicios/CierreCajaCiegoTicketPrinterTest.java',
]);
const isSyncChange = path => /sincroniza|integrity|integridad|(?:^|[/_.-])sync/i.test(path);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const blobId = bytes => createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
const fail = () => { throw new Error('LIVE_XG_MERGE'); };

export function verifiedSyncControls(proof, baselineCommit) {
  if (proof?.checks?.v2 !== 'passed' || proof?.checks?.integrity !== 'passed') return false;
  if (proof.checks.v1 === 'passed') return true;
  const prior = proof.comparison?.v1;
  // The identical producer defect on the released SHA is a recorded baseline.
  // The exact candidate must still pass the independent receiver/retry path.
  return proof.checks.v1 === 'baseline-equivalent' && sha.test(baselineCommit ?? '') &&
    prior?.releasedCommit === baselineCommit && prior.recipient === 'passed' && prior.unchangedBackend === true &&
    Number.isSafeInteger(prior.expectedRows) && prior.expectedRows > 0 &&
    Number.isSafeInteger(prior.candidateRows) && prior.candidateRows > prior.expectedRows &&
    prior.candidateRows === prior.releasedRows;
}

function parseStages(output) {
  return output.split(/\r?\n/).flatMap(line => {
    const match = stageLine.exec(line);
    return match ? [{ path: match[4], mode: match[1], sha: match[2], stage: Number(match[3]) }] : [];
  });
}

function describe(files) {
  return files.flatMap(file => file.stages.map(stage => [file.path, stage.mode, stage.sha, Number(stage.stage)].join('\t'))).sort();
}

function observed(stages) {
  return stages.map(row => [row.path, row.mode, row.sha, row.stage].join('\t')).sort();
}

function isReviewedCashClose(proof, baselineCommit) {
  const review = proof?.reviewedCashClose;
  return review?.normalBase === baselineCommit && sha.test(baselineCommit ?? '') && Array.isArray(review.tests) &&
    review.tests.length > 0 && review.tests.every(test => test?.exitCode === 0 &&
      typeof test.name === 'string' && test.name.trim().length > 0 && test.name.length <= 200);
}

async function verifyReviewedCashCloseAncestry({ checkout, localCommit, baselineCommit, run }) {
  const parents = (await run(checkout, ['rev-list', '--parents', '-n', '1', localCommit])).trim();
  const changes = (await run(checkout, ['diff', '--name-only', baselineCommit, localCommit])).trim().split(/\r?\n/);
  if (parents !== `${localCommit} ${baselineCommit}` || !changes.every(path => blindCashClosePaths.has(path)) ||
      !changes.includes(blindCashCloseForm)) fail();
}

async function readReviewedCashCloseProof({ path, sha256 }) {
  if (!isAbsolute(path ?? '') || !/^[a-f0-9]{64}$/.test(sha256 ?? '')) fail();
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1 || info.size > 4 * 1024 * 1024 || relative(path, await realpath(path))) fail();
    const bytes = await readFile(path);
    if (digest(bytes) !== sha256) fail();
    return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  } catch { fail(); }
}

export async function loadVerifiedIntegration({ checkout, localCommit, predecessor, baselineCommit, reviewedCashCloseProof,
  directory, readProof, run }) {
  let output;
  try {
    const tree = (await run(checkout, ['merge-tree', '--write-tree', localCommit, predecessor])).trim();
    if (!sha.test(tree)) fail();
    return { tree, files: [] };
  } catch (error) {
    if (error.code !== 1) throw error;
    output = String(error.stdout ?? '');
  }

  const proof = reviewedCashCloseProof ? await readReviewedCashCloseProof(reviewedCashCloseProof) : await readProof();
  const initialTree = output.split(/\r?\n/, 1)[0];
  const stages = parseStages(output);
  if (!sha.test(initialTree) || !proof || proof.predecessor !== predecessor || proof.verified !== true ||
      !Array.isArray(proof.files) || !proof.files.length || new Set(proof.files.map(file => file.path)).size !== proof.files.length ||
      !proof.files.every(file => Array.isArray(file.stages)) ||
      JSON.stringify(observed(stages)) !== JSON.stringify(describe(proof.files))) fail();

  const reviewedCashClose = Boolean(reviewedCashCloseProof) && isReviewedCashClose(proof, baselineCommit);
  const productReview = proof.reviewedRestobarCashClose;
  if (productReview && (reviewedCashCloseProof || !verifiedSyncControls(proof, baselineCommit) ||
      proof.localCommit !== localCommit || !sha.test(proof.tree ?? '') ||
      !['restobar', 'saleDetail', 'cashClose'].every(circuit => productReview[circuit] === 'passed') ||
      proof.files.length !== restobarCashClosePaths.size ||
      !proof.files.every(file => restobarCashClosePaths.has(file.path) && file.action === 'replace') ||
      productReview.regression?.path !== saleDetailRegression || productReview.regression.action !== 'replace')) fail();
  if (reviewedCashClose) {
    if (!proof.files.every(file => reviewedCashClosePaths.has(file.path) && file.action === 'replace') ||
        proof.localCommit && proof.localCommit !== localCommit) fail();
    await verifyReviewedCashCloseAncestry({ checkout, localCommit, baselineCommit, run });
  } else if (!productReview && (proof.localCommit !== localCommit || !sha.test(proof.tree ?? '') ||
      !verifiedSyncControls(proof, baselineCommit) ||
      !proof.files.every(file => syncInputs.has(file.path) && (file.action === 'replace' || file.action === 'delete')))) {
    fail();
  }

  const helper = await mkdtemp(join(directory, 'integration-index-'));
  const index = join(helper, 'index');
  const env = { GIT_INDEX_FILE: index };
  const canonical = [];
  try {
    await run(checkout, ['read-tree', initialTree], env);
    const reviewedFiles = productReview ? [...proof.files, productReview.regression] : proof.files;
    for (const file of reviewedFiles) {
      if (file.action === 'delete') {
        await run(checkout, ['update-index', '--force-remove', '--', file.path], env);
      } else {
        if (!isAbsolute(file.source ?? '')) fail();
        const info = await lstat(file.source);
        if (!info.isFile() || info.nlink !== 1 || info.size > 25 * 1024 * 1024 ||
            relative(file.source, await realpath(file.source))) fail();
        const bytes = await readFile(file.source);
        if (digest(bytes) !== file.sha256) fail();
        const blob = (await run(checkout, ['hash-object', '-w', '--no-filters', file.source])).trim();
        if (blob !== blobId(bytes)) fail();
        await run(checkout, ['update-index', '--cacheinfo', '100644,' + blob + ',' + file.path], env);
        const staged = (await run(checkout, ['hash-object', '-w', '--path=' + file.path, file.source])).trim();
        if (staged !== blob) {
          // Allow Git's CRLF conversion while keeping the verified content exact.
          if (!/\.(java|json)$/.test(file.path) || bytes.includes(0)) fail();
          const lf = Buffer.from(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
          if (staged !== blobId(lf)) fail();
          canonical.push(['update-index', '--cacheinfo', '100644,' + staged + ',' + file.path]);
        }
      }
    }
    const tree = (await run(checkout, ['write-tree'], env)).trim();
    if (!sha.test(tree) || (proof.tree || !reviewedCashClose) && tree !== proof.tree) fail();
    if (reviewedCashClose) {
      const changes = (await run(checkout, ['diff', '--name-only', localCommit, tree])).trim().split(/\r?\n/);
      if (changes.some(isSyncChange)) fail();
    }
    for (const args of canonical) await run(checkout, args, env);
    const indexTree = canonical.length ? (await run(checkout, ['write-tree'], env)).trim() : tree;
    if (!sha.test(indexTree)) fail();
    return { tree, indexTree, files: proof.files, ...(productReview && { requiresStagedResolution: true }) };
  } finally {
    await rm(index, { force: true }); await rm(index + '.lock', { force: true }); await rmdir(helper);
  }
}

export async function applyVerifiedIntegration({ checkout, predecessor, integration, run }) {
  const currentMerge = async () => {
    try { return (await run(checkout, ['rev-parse', '--verify', 'MERGE_HEAD'])).trim(); }
    catch { return null; }
  };
  if (integration.requiresStagedResolution) {
    if (await currentMerge() !== predecessor || await run(checkout, ['ls-files', '-u']) ||
        (await run(checkout, ['write-tree'])).trim() !== integration.indexTree ||
        await run(checkout, ['diff', '--name-only']) ||
        await run(checkout, ['ls-files', '--others', '--exclude-standard'])) fail();
    return;
  }
  if (!await currentMerge()) {
    if (await run(checkout, ['status', '--porcelain=v1'])) fail();
    try { await run(checkout, ['merge', '--no-commit', '--no-ff', predecessor]); }
    catch (error) { if (error.code !== 1 || !integration.files.length) throw error; }
  }
  if (await currentMerge() !== predecessor) fail();
  const conflicts = observed(parseStages(await run(checkout, ['ls-files', '-u'])));
  const remaining = integration.files.filter(file => conflicts.some(line => line.startsWith(file.path + '\t')));
  if (JSON.stringify(conflicts) !== JSON.stringify(describe(remaining))) fail();
  for (const file of remaining) {
    if (file.action === 'delete') {
      await run(checkout, ['rm', '-f', '--', file.path]);
    } else {
      const path = resolve(checkout, file.path);
      const parent = dirname(path);
      const rel = relative(checkout, parent);
      if (rel === '..' || rel.startsWith('..' + sep) || relative(parent, await realpath(parent)) ||
          !(await lstat(path)).isFile()) fail();
      const bytes = await readFile(file.source);
      if (digest(bytes) !== file.sha256) fail();
      await writeFile(path, bytes);
      await run(checkout, ['add', '--', file.path]);
    }
  }
  if ((await run(checkout, ['write-tree'])).trim() !== (integration.indexTree ?? integration.tree) ||
      await run(checkout, ['diff', '--name-only']))
    fail();
}
