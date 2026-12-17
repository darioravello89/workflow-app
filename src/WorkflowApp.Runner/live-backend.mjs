import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { isQaPdf } from './live-qa-pdf.mjs';

const command = promisify(execFile);
const id = /^[a-f0-9]{24}$/;
const sha = /^[a-f0-9]{40}$/;
const fingerprint = /^[a-f0-9]{64}$/;
const repository = 'darioravello89/xgestionbackend';
const remoteUrl = `https://github.com/${repository}.git`;
const master = 'refs/heads/master';
const ping = 'https://backend.xsoft-sistemas.com/api/utils/ping';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const status = (phase, reason, next) => ({ phase, reason, next });
const blocked = (reason, next = 'Workflow App vuelve a verificar la misma entrega.') => status('delivery-blocked', reason, next);
const polling = (next) => status('delivery-publishing', null, next);
const maxPdfBytes = 10 * 1024 * 1024;

async function fixedCommand(file, args, timeout = 45_000) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return (await command(file, args, { windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024,
    env: { ...env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' } })).stdout.trim();
}

export async function readBackendPlan(stateDir, folder, name) {
  if (!/^[a-z0-9_-]{1,80}\.json$/.test(name)) throw new Error('LIVE_BACKEND_PLAN_NAME');
  const root = join(stateDir, folder);
  const path = join(root, name);
  const file = await lstat(path);
  if (!file.isFile() || file.nlink !== 1 || file.size > 128 * 1024 || relative(root, await realpath(path)) !== name)
    throw new Error('LIVE_BACKEND_PLAN_FILE');
  return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
}

function cleanReturn(job, plan, afterPublication = false) {
  const { card, prepared, receipt } = job;
  const sameReport = card.pendingQaCommentId === plan.qaReturnId && digest(card.qaEvidence) === plan.evidenceSha256;
  const publishedGuide = afterPublication && card.pendingQaCommentId == null && prepared?.pendingQaCommentId === plan.qaReturnId;
  return ['blocked', 'diagnosed'].includes(job.phase) && job.resource === null && card.kind.startsWith('qa-') &&
    card.cardId === plan.cardId && card.entryActionId === plan.entryActionId && (sameReport || publishedGuide) &&
    card.branch === plan.branch &&
    prepared?.pin === plan.workerPin && receipt?.pin === plan.workerPin && !prepared.approvedDefinition &&
    !receipt.approval && typeof receipt.sessionId === 'string' && Array.isArray(receipt.files) && receipt.files.length === 0;
}

function verifiedScope(plan) {
  return [plan.cardId, plan.entryActionId, plan.qaReturnId].every(value => id.test(value ?? '')) &&
    /^release\/\d+(?:-lts)?$/.test(plan.branch ?? '') && [plan.evidenceSha256, plan.workerPin].every(value => fingerprint.test(value ?? ''));
}

async function save(path, receipt) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(receipt) + '\n', { flag: 'wx', mode: 0o600, flush: true });
  try { await rename(temporary, path); }
  finally { await rm(temporary, { force: true }); }
}

async function load(path, scope) {
  let state;
  try {
    const file = await lstat(path);
    if (!file.isFile() || file.nlink !== 1 || file.size > 128 * 1024) throw new Error('LIVE_BACKEND_RECEIPT');
    state = JSON.parse(await readFile(path, 'utf8'));
  }
  catch (error) { if (error.code === 'ENOENT') return { scope }; throw error; }
  if (state.scope !== scope) throw new Error('LIVE_BACKEND_SCOPE_CHANGED');
  return state;
}

async function verifyLocalCommit(plan, git) {
  const [top, root, common, branch, fetchUrl, pushUrl, parents, paths, title] = await Promise.all([
    git('rev-parse', '--show-toplevel'), git('rev-parse', '--path-format=absolute', '--git-dir'),
    git('rev-parse', '--path-format=absolute', '--git-common-dir'), git('symbolic-ref', '--short', 'HEAD'),
    git('remote', 'get-url', '--all', 'origin'), git('remote', 'get-url', '--push', '--all', 'origin'),
    git('show', '-s', '--format=%P', plan.commit), git('diff-tree', '--no-commit-id', '--name-only', '-r', plan.commit),
    git('show', '-s', '--format=%s', plan.commit),
  ]);
  await git('merge-base', '--is-ancestor', plan.commit, master);
  return relative(top, plan.checkout) === '' && relative(root, common) === '' && branch === 'master' &&
    fetchUrl === remoteUrl && pushUrl === remoteUrl && parents === plan.parent && title === plan.noveltyTitle &&
    paths.split(/\r?\n/).sort().join('\n') === [...plan.files].sort().join('\n');
}

export function createLiveBackend({ stateDir, plan, tools, qa, verifyAuthority, isCurrent,
  run = fixedCommand, fetchImpl = fetch }) {
  if (!verifiedScope(plan) || ![plan.commit, plan.parent].every(value => sha.test(value ?? '')) ||
      !isAbsolute(plan.checkout ?? '') || !isAbsolute(tools.git ?? '') || !isAbsolute(tools.github ?? '') ||
      !Array.isArray(plan.files) || !plan.files.length || new Set(plan.files).size !== plan.files.length ||
      !plan.files.every(path => typeof path === 'string' && /^([a-z0-9_-]+\/)+[a-z0-9._-]+$/i.test(path)) ||
      !Array.isArray(plan.allowedEffects) || !plan.allowedEffects.every(effect => ['push', 'qa-comment', 'qa-move'].includes(effect)) ||
      plan.qa?.cardId !== plan.cardId || plan.qa.entryActionId !== plan.entryActionId || plan.qa.qaReturnId !== plan.qaReturnId ||
      plan.qa.branch !== plan.branch || plan.deliveryKey !== `backend:${plan.commit}:qa-${plan.qaReturnId}`)
    throw new Error('LIVE_BACKEND_PLAN_SCOPE');
  const dir = join(stateDir, 'backend-deliveries');
  const path = join(dir, `${plan.entryActionId}-${plan.commit}.json`);
  const scope = digest(plan);
  const git = (...args) => run(tools.git, ['-C', plan.checkout, ...args]);
  const remote = async () => /^(?<sha>[a-f0-9]{40})\s+refs\/heads\/master$/.exec(
    await git('ls-remote', '--exit-code', 'origin', master))?.groups.sha;
  async function active() {
    const response = await fetchImpl(ping, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(12_000) });
    return response.ok && response.headers.get('X-XSoft-Release-Sha') === plan.commit && (await response.text()).trim() === 'true';
  }
  const authorize = async (effect, scope) => plan.allowedEffects.includes(effect === 'qa-baseline' ? 'qa-comment' : effect) && await verifyAuthority() &&
    await isCurrent(effect, scope) && (effect === 'push' || await active());
  const qaSteps = qa({ plan, authorize });

  async function deployment() {
    const query = new URLSearchParams({ branch: 'master', event: 'push', head_sha: plan.commit, per_page: '10' });
    const runs = JSON.parse(await run(tools.github,
      ['api', `repos/${repository}/actions/workflows/main.yml/runs?${query}`])).workflow_runs;
    const latest = runs?.find(row => row.head_sha === plan.commit && row.event === 'push' && row.head_branch === 'master');
    if (!Number.isSafeInteger(latest?.id) || latest.status !== 'completed') return null;
    if (latest.conclusion !== 'success') return { failed: true, runId: latest.id };
    const { jobs } = JSON.parse(await run(tools.github, ['api', `repos/${repository}/actions/runs/${latest.id}/jobs?filter=latest`]));
    if (!jobs?.some(job => job.conclusion === 'success' && job.steps?.some(step =>
      step.name === 'Deploy to current VPS via SSH' && step.conclusion === 'success'))) return { failed: true, runId: latest.id };
    if (!await active()) return null;
    return { sha: plan.commit, runId: latest.id, verifiedAt: new Date().toISOString() };
  }

  return {
    matches: job => cleanReturn(job, plan, true),
    acceptsClosedPreparation: true,
    async step(job, report) {
      if (!cleanReturn(job, plan, true)) return blocked('El plan perdió su vínculo con la devolución de QA.');
      await mkdir(dir, { mode: 0o700, recursive: true });
      const receipt = await load(path, scope);
      const put = () => save(path, receipt);
      try {
        if (!receipt.deploy && !cleanReturn(job, plan)) return blocked('La devolución de QA cambió antes del despliegue.');
        if (!receipt.push) {
          if (!job.inLane || !await isCurrent() || !await verifyLocalCommit(plan, git))
            return blocked('La devolución o el commit exacto del Backend cambiaron.');
          const before = await remote();
          if (![plan.parent, plan.commit].includes(before)) return blocked('La rama remota del Backend cambió de base.');
          if (before === plan.parent) {
            if (qaSteps.canPrepareQa === false) return blocked('La guía del correctivo todavía no permite preparar la matriz de retest.',
              'Completar los casos, resultados y tiempos estimados antes de publicar este SHA.');
            report(polling('Publicar sólo el commit verificado del Backend mediante el pipeline habitual.'));
            if (!await authorize('push')) return blocked('Falta acreditar la autorización para publicar el Backend.');
            receipt.pushIntent = { sha: plan.commit, recordedAt: new Date().toISOString() };
            await put();
            try { await git('push', '--porcelain', '--no-follow-tags', 'origin', `${plan.commit}:${master}`); }
            catch { /* Only remote read-back verifies the exact outcome. */ }
          }
          if (await remote() !== plan.commit) return blocked('El push del Backend todavía no está confirmado.');
          receipt.push = { sha: plan.commit, verifiedAt: new Date().toISOString() };
          await put();
        }
        if (!receipt.deploy) {
          report(polling('Esperar el pipeline de Backend y verificar el SHA activo por HTTPS.'));
          const proof = await deployment();
          if (proof?.failed) return blocked(`Falló el despliegue del Backend en la ejecución ${proof.runId}.`,
            'Revisar el pipeline de ese mismo commit.');
          if (!proof) return polling('Esperar el pipeline de Backend y verificar el SHA activo por HTTPS.');
          receipt.deploy = proof;
          await put();
        }
        report(status('delivery-checking', null, 'Verificar la guía administrada y el pase a QA.'));
        for (const [key, observe, apply] of [
          ['comment', qaSteps.observeQaComment, qaSteps.applyQaComment], ['move', qaSteps.observeQaMove, qaSteps.applyQaMove],
        ]) {
          if (receipt[key]) continue;
          let result = await observe();
          if (result.state === 'absent') result = await apply();
          if (key === 'comment' && result.reason === 'faltan-casos-y-estimacion-del-retest')
            return blocked('La entrega necesita casos de retest con pasos, resultados y tiempos estimados.',
              'Completar la guía del correctivo con la evidencia del último informe de QA.');
          if (key === 'comment' && result.reason === 'creacion-matriz-enviada-sin-confirmacion')
            return blocked('Se envió la matriz y la respuesta quedó pendiente de confirmar.',
              'Workflow App vuelve a consultar la misma matriz en Trello y XPortal.');
          if (key === 'comment' && result.reason === 'puntos-historicos-distintos')
            return blocked('Trello conserva un puntaje histórico distinto de la estimación del retest.',
              'Conciliar el puntaje histórico antes de registrar la matriz administrada.');
          if (result.state !== 'applied' || result.receipt?.commit !== plan.commit)
            return blocked(`El Backend está desplegado. Falta verificar ${key === 'comment' ? 'la guía administrada' : 'el pase a QA'}.`);
          receipt[key] = result.receipt;
          await put();
        }
        return { ...status('delivered', null, 'Backend activo y tarjeta en QA verificados.'), backendDelivery: receipt };
      } catch {
        return blocked('No se pudo verificar un paso del Backend o de QA.', 'Conciliar los recibos y volver a comprobar el mismo paso.');
      }
    },
  };
}

async function verifySealedPdf(root, name, sha256, expectedSize) {
  if (!fingerprint.test(sha256 ?? '')) return false;
  try {
    const path = join(root, name);
    const file = await lstat(path);
    if (!file.isFile() || file.nlink !== 1 || file.size > maxPdfBytes ||
        (expectedSize !== undefined && file.size !== expectedSize) ||
        relative(root, await realpath(path)) !== relative(root, path)) return false;
    const bytes = await readFile(path);
    return bytes.length === file.size && isQaPdf(bytes) && createHash('sha256').update(bytes).digest('hex') === sha256;
  } catch {
    return false;
  }
}

const desktopQaStations = new Map([
  [2, { number: 5, name: 'PC Tano' }],
  [3, { number: 6, name: 'PC Ale' }],
  [4, { number: 9, name: 'PC9' }],
]);

function desktopQaStatus(job, plan, assignment) {
  if (assignment.schemaVersion !== 1 ||
      ![assignment.requestCommentId, assignment.requestAuthorId].every(value => id.test(value ?? '')) ||
      !fingerprint.test(assignment.jarSha256 ?? '') || !sha.test(assignment.backendSha ?? '') ||
      !Array.isArray(assignment.stations) || assignment.stations.length < 1 || assignment.stations.length > desktopQaStations.size ||
      !assignment.stations.every(station => id.test(station?.memberId ?? '') && station.memberId !== assignment.requestAuthorId &&
        Number.isSafeInteger(station.station) && desktopQaStations.get(station.site)?.number === station.station))
    return blocked('La asignación de evidencia de XGestión no es verificable.');
  const events = job.card.desktopQaEvents ?? [];
  const request = events.find(event => event.kind === 'request' && event.id === assignment.requestCommentId &&
    event.author === assignment.requestAuthorId && event.entryActionId === plan.entryActionId &&
    event.qaReturnId === plan.qaReturnId);
  if (!request)
    return blocked('Falta comprobar el pedido de evidencia de XGestión en Trello.',
      'Verificar el comentario del pedido y su vínculo con esta devolución.');
  const reply = events.findLast(event => event.kind === 'result' && event.requestCommentId === request.id &&
    assignment.stations.some(station => station.memberId === event.author &&
      station.site === event.site && station.station === event.station));
  const requestedAt = Date.parse(request.at);
  const executedAt = Date.parse(reply?.executedAt);
  const reportedAt = Date.parse(reply?.at);
  const answerMatches = reply && [requestedAt, executedAt, reportedAt].every(Number.isFinite) &&
    executedAt >= Math.floor(requestedAt / 1000) * 1000 && reportedAt > requestedAt && executedAt <= reportedAt &&
    reply.company === 1 && reply.pdfSha256 === plan.pdfSha256 && reply.jarSha256 === assignment.jarSha256 &&
    reply.backendSha === assignment.backendSha && reply.saved === false &&
    reply.vatWithholding === 5094778 && reply.total === 232636657;
  const environment = reply?.site === 4 ? 'XGestión Empresa 1 (PC9, prueba de Desarrollo)' : 'XGestión Empresa 1';
  if (answerMatches && reply.result === 'CONCILIADO' && reply.internalTaxes === 22052513)
    return { ...blocked(`El PDF real concilió en ${environment}. Está verificado el resultado sobre la revisión informada.`,
      'Confirmar un correctivo entregable y su validación antes del pase a QA.'), responsible: 'Desarrollo' };
  if (answerMatches && reply.result === 'REPRODUCIDO' && reply.internalTaxes === 0)
    return { ...blocked(`La lectura del PDF real reprodujo la omisión de Impuestos Internos en ${environment}.`,
      'Corregir la extracción o la conciliación y validar la revisión entregable.'), responsible: 'Desarrollo' };
  const stations = [...new Set(assignment.stations.map(({ site }) => desktopQaStations.get(site).name))];
  if (stations.includes('PC9'))
    return { ...status('waiting', 'Falta un resultado de XGestión verificable para este pedido.',
      'Reproducir el PDF real en PC9 y registrar el resultado de Desarrollo en Trello.'), responsible: 'Desarrollo' };
  return { ...status('waiting', 'Falta un resultado de XGestión verificable para este pedido.',
    `Esperar el resultado del PDF real en Trello desde ${stations.join(' o ')}.`), responsible: 'QA' };
}

export function createBackendPdfRecovery(options) {
  const { stateDir, plan, verifyAuthority, isCurrent } = options;
  if (plan.ticket !== 25849) return createBackendPdfReplay(options);
  if (!verifiedScope(plan) || plan.qaCommentId !== plan.qaReturnId || !id.test(plan.attachmentId ?? '') ||
      !isAbsolute(plan.pdfPath ?? '') || !Number.isSafeInteger(plan.pdfSizeBytes) || plan.pdfSizeBytes < 1 ||
      plan.pdfSizeBytes > maxPdfBytes || !fingerprint.test(plan.pdfSha256 ?? '')) throw new Error('LIVE_XG_QA_PDF_SCOPE');
  const runs = join(stateDir, 'runs');
  const original = relative(runs, plan.pdfPath);
  if (!/^[a-f0-9]{64}[/\\]qa-evidence\.pdf$/.test(original)) throw new Error('LIVE_XG_QA_PDF_PATH');
  const labs = join(stateDir, '..', 'qa-local');
  const labName = String(plan.ticket);
  const matches = job => cleanReturn(job, plan) &&
    (!job.card.qaPdfAttachmentId || job.card.qaPdfAttachmentId === plan.attachmentId);

  return {
    matches,
    acceptsClosedPreparation: true,
    async step(job) {
      if (!job.inLane || !matches(job) || !await verifyAuthority() || !await isCurrent())
        return blocked('La devolución de QA no está confirmada en Trello.');
      if (!await verifySealedPdf(runs, original, plan.pdfSha256, plan.pdfSizeBytes))
        return blocked('No se pudo comprobar el sello del PDF de Trello.', 'Recuperar el adjunto de esta devolución.');
      const context = await readBackendPlan(labs, labName, 'contexto-manual-empresa-1.json').catch(() => null);
      const fixture = context?.fixture;
      if (context?.schemaVersion !== 1 || context.ticket !== plan.ticket || context.qaReturnId !== plan.qaReturnId ||
          context.product !== 'XGestión escritorio' || context.companyId !== 1 || fixture?.synthetic !== true ||
          !/^(?:[a-z0-9-]+\/)?[a-z0-9-]+\.pdf$/.test(fixture.file ?? '') ||
          !await verifySealedPdf(join(labs, labName), fixture.file, fixture.sha256))
        return blocked('El PDF de Trello está verificado. Falta verificar el contexto de Compras de Empresa 1.',
          'Preparar el caso con un PDF sintético ligado a esta devolución.');
      let assignment = plan.desktopQa;
      if (assignment === undefined) {
        try { assignment = await readBackendPlan(labs, labName, 'contexto-recibo-xgestion.json'); }
        catch (error) {
          if (error.code !== 'ENOENT') return blocked('No se pudo leer la asignación de evidencia de XGestión.');
        }
      }
      if (assignment) return desktopQaStatus(job, plan, assignment);
      return { ...blocked('Falta verificar un puesto de Empresa 1 con acceso autorizado a Cargar con IA, incluida PC9 para Desarrollo.',
        'Abrir XGestión con el contexto de Compras y el PDF sintético verificado. Registrar el resultado antes de preparar la entrega.'),
        responsible: 'Administrador del laboratorio' };
    },
  };
}

export function createBackendPdfReplay({ plan, planPath, scriptPath, verifyAuthority, isCurrent, run = fixedCommand }) {
  if (!verifiedScope(plan) || plan.qaCommentId !== plan.qaReturnId || !isAbsolute(planPath) || !isAbsolute(scriptPath) ||
      !fingerprint.test(plan.pdfSha256 ?? '') || !sha.test(plan.backendSha ?? '')) throw new Error('LIVE_BACKEND_PDF_SCOPE');
  let until = 0;
  let last;

  return {
    matches: job => cleanReturn(job, plan),
    acceptsClosedPreparation: true,
    async step(job, report) {
      if (!job.inLane || !cleanReturn(job, plan))
        return blocked('El PDF perdió su vínculo con la devolución de QA.');
      if (last && Date.now() < until) return last;
      if (!await verifyAuthority() || !await isCurrent()) return blocked('La devolución de QA no está confirmada en Trello.');
      report(status('delivery-checking', null, 'Validar el PDF sellado en el laboratorio de Backend.'));
      let result;
      try { result = JSON.parse(await run(process.execPath, [scriptPath, planPath], 220_000)); }
      catch { result = null; } // The private replay receipt is reconciled by the laboratory before another call.
      switch (result?.state) {
      case 'missing-credential':
        last = { ...blocked('El PDF real está verificado. Falta la credencial de IA del laboratorio de Backend.',
          result.orientationReady === true
            ? 'Workflow App vuelve a comprobar la credencial. Quedó preparada la comparación del mismo PDF con su orientación corregida.'
            : 'Workflow App vuelve a comprobar la configuración y retoma la extracción cuando esté habilitada.'),
          responsible: 'Administrador del laboratorio' };
        break;
      case 'reproduced':
        last = result.orientationComparison?.state === 'reconciled'
          ? blocked('El PDF original reprodujo la omisión y el PDF con orientación corregida concilió en el laboratorio.',
            'Verificar un correctivo entregable del Backend antes del pase a QA.')
          : blocked('La prueba con el PDF real reprodujo la omisión de Impuestos Internos.',
            'Corregir la extracción o la conciliación según el recibo de diagnóstico y validar una nueva revisión.');
        break;
      case 'reconciled':
        last = blocked('La prueba aislada con el PDF real concilió los totales esperados.',
          'Confirmar el correctivo en una versión entregable antes del pase a QA.');
        break;
      default:
        last = blocked('El laboratorio todavía no pudo confirmar el resultado de la extracción del PDF.',
          'Releer el recibo privado del intento antes de volver a invocar al proveedor.');
        break;
      }
      until = Date.now() + 60_000;
      return last;
    },
  };
}
