import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { portalQaPriority, qaPlanFingerprint, xGestionQaGuide } from './live-qa.mjs';
import { preparedBaseline } from './live-portal-publish.mjs';

const catalogue = 'src/META-INF/xsoft/novedades.json';
const sha = data => createHash('sha256').update(data).digest('hex');
const digest = /^[a-f0-9]{64}$/;
const id = /^[a-f0-9]{24}$/;
const same = (a, b) => a.cardId === b?.cardId && a.entryActionId === b.entryActionId && a.branch === b.branch;
const needsSync = path => /sincroniza|integrity|integridad|(?:^|[/_.-])sync|\.sql$|VerificadorDeBaseDeDatos|DatabaseMigration/i.test(path);
class MissingProof extends Error {}
function requireProof(ok, why) { if (!ok) throw new MissingProof(why); }

export function matchesPlanEvidence(plan, prepared, card, stage) {
  if (plan.preparationEvidence && (plan.preparationEvidence !== prepared?.evidenceSha256 ||
      plan.qaReturnId !== prepared.pendingQaCommentId)) return false;
  // Only the move follows a verified managed comment. The lane scan may now
  // show no pending feedback. A new or edited return still blocks the move.
  if (card.pendingQaCommentId !== plan.qaReturnId)
    return stage === 'qa-move' && card.pendingQaCommentId === null && card.qaEvidence == null;
  if (!plan.preparationEvidence) return true;
  const evidence = plan.qaReturnId ? card.qaEvidence : card.requirement;
  return Boolean(evidence) && plan.preparationEvidence === sha(JSON.stringify(evidence));
}

async function localJson(path) {
  try {
    const info = await lstat(path);
    requireProof(info.isFile() && info.nlink === 1 && info.size < 2 ** 21 && !relative(path, await realpath(path)),
      'No se pudo verificar la ruta del plan.');
    return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

// The worker pin and its receipt are historical evidence. Project the verified
// restoration onto the delivery only, without rewriting the worker journal.
export function effectivePreparation(job) {
  const { receipt, prepared } = job;
  const parked = receipt.parkedPreparation, restored = receipt.restoredPreparation;
  if (!parked && !restored) return job;
  requireProof(parked && restored && parked.originalCommit === prepared.head && restored.copiedFrom === prepared.head &&
    parked.archive && parked.archive === restored.archive && restored.branch === prepared.branch &&
    /^[a-f0-9]{40}$/.test(restored.base) && digest.test(restored.noveltySha256) &&
    restored.files?.length === receipt.files.length && receipt.files.every(f => restored.files.includes(f.path)),
    'Falta verificar la restitución de los archivos sobre la nueva base.');
  return { ...job, prepared: { ...prepared, head: restored.base, upstream: restored.base },
    receipt: { ...receipt, files: receipt.files.map(f => f.path === catalogue ? { ...f, sha256: restored.noveltySha256 } : f) } };
}

async function qaScope(provider, card, qa, delivery) {
  const scope = { ...qa, cardId: card.cardId, entryActionId: card.entryActionId, qaReturnId: card.pendingQaCommentId };
  const [current, context] = await Promise.all([provider.inspectCard(scope), provider.inspectQa(scope)]);
  const history = context.comments?.filter(c => c.iteration > 0).sort((a, b) => b.iteration - a.iteration);
  requireProof(current.id === card.cardId && current.entryActionId === card.entryActionId && current.closed === false &&
    current.listId === qa.sourceListId && current.boardId === qa.boardId && current.qaReturnId === scope.qaReturnId &&
    Array.isArray(history), 'El ingreso o la devolución cambió en Trello.');
  const managed = context.qa;
  if (managed) requireProof(context.complete && managed.cardId === card.cardId && managed.ticketId === card.ticket &&
    managed.baseline && managed.currentPlan, 'Falta conciliar la matriz administrada de QA.');
  if (scope.qaReturnId) {
    const last = history[0];
    requireProof(managed && last && last.trelloStatus === 'SINCRONIZADO' && last.iteration !== history[1]?.iteration &&
      current.comments.some(c => c.id === last.trelloCommentId) && current.comments.some(c => c.id === scope.qaReturnId),
      'Falta verificar la entrega anterior y la devolución de QA.');
    return { qaId: managed.id, qaRevision: managed.revision, qaPlanHash: qaPlanFingerprint(managed),
      priorIteration: last.iteration, priorCommentId: last.trelloCommentId };
  }
  const baseline = managed?.baseline ?? preparedBaseline(delivery.qaBaseline);
  requireProof(!history.length && baseline && !current.pointsLabels?.some(n => n !== baseline.points) &&
    (managed || context.cardId === card.cardId && !context.comments.length && context.candidates?.length === 1 &&
      context.candidates[0].ID_Ticket === card.ticket), 'Verificar la matriz inicial y el vínculo con el ticket.');
  return { baseline };
}

async function buildPlan(stateDir, directory, job, provider) {
  const { card, prepared, receipt } = job;
  const version = /^release\/(\d{3}(?:-lts)?)$/.exec(card.branch)?.[1];
  const profile = version && await localJson(join(stateDir, 'xgestion-profiles', version + '.json'));
  requireProof(profile?.branch === card.branch && profile.qa && profile.release?.scope,
    `Falta configurar los destinos verificados de ${card.branch}.`);
  requireProof(job.inLane && job.resource && !relative(job.resource, prepared.checkout),
    'Falta la reserva verificada del checkout para integrar el correctivo.');
  const { priorityKind, branch } = portalQaPriority(card.labels ?? [], card.name);
  const initial = card.kind === 'first-iteration' && card.pendingQaCommentId === null;
  const approval = receipt.approval;
  requireProof(priorityKind && branch === card.branch && prepared.pendingQaCommentId === card.pendingQaCommentId &&
    (initial ? approval?.decision === 'approve' && ['id', 'hash', 'revision'].every(k =>
      approval[k] === prepared.approvedDefinition?.approval?.[k]) : card.kind === 'qa-correction' && id.test(card.pendingQaCommentId)),
    'Verificar la aprobación, la versión y la prioridad de la tarjeta.');
  const review = await localJson(join(directory, 'review.json'));
  if (review) requireProof(same(card, review) && review.pin === prepared.pin && review.base === prepared.head &&
    review.filesSha256 === sha(JSON.stringify(receipt.files)), 'La revisión corresponde a otra preparación.');
  if (receipt.files.some(f => needsSync(f.path)) || /\bsync\b|sincroniz/i.test(card.name ?? '')) {
    requireProof(review && ['v1', 'v2', 'integrity', 'independent'].every(k => digest.test(review.checks?.[k] ?? '')),
      'Falta acreditar los controles de Sync y la revisión independiente.');
    for (const key of ['v1', 'v2', 'integrity', 'independent'])
      requireProof(sha(await readFile(join(directory, key + '.json'))) === review.checks[key],
        'Cambió un comprobante de Sync.');
  }
  const delivery = review?.delivery ?? receipt.xgestion;
  requireProof(receipt.tests?.length && delivery?.qaManual && typeof delivery.qaManual === 'string',
    'Falta la guía de QA o la evidencia de las pruebas focales.');
  const guide = xGestionQaGuide(delivery.qaManual);
  const catalogFile = join(prepared.checkout, catalogue);
  const bytes = await readFile(catalogFile);
  requireProof(sha(bytes) === receipt.files.find(f => f.path === catalogue)?.sha256,
    'El catálogo de novedades cambió desde la preparación.');
  const entries = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  const matches = entries.filter(e => String(e.referencia) === String(card.ticket) && e.titulo && guide.includes(e.titulo));
  requireProof(matches.length === 1 && guide.length <= 12000 && !guide.includes('```') && !/^QA Manual\b/i.test(guide) &&
    !/^Referencia:\s*XSOFT-QA:/im.test(guide) &&
    /Novedades para verificar/i.test(guide), 'Verificar en la guía el título literal de la novedad del ticket.');
  const record = matches[0];
  const { qa, release } = profile;
  const owner = 'workflowapp-' + card.ticket + '-' + card.entryActionId;
  const type = priorityKind === 'bugfix' || !initial ? 'fix' : 'feat';
  const title = '[' + type + '] [' + card.ticket + '] - ' + record.titulo;
  const body = String(record.detalle ?? '').trim().replace(/\s+/g, ' ');
  requireProof(title.length <= 110 && body && body.length <= 400, 'Verificar el título y la descripción de la novedad.');
  return { cardId: card.cardId, entryActionId: card.entryActionId, branch, ticket: card.ticket, baseCommit: prepared.head,
    title, body, noveltyTitle: record.titulo, qaReturnId: card.pendingQaCommentId, preparationEvidence: prepared.evidenceSha256,
    ...(initial && { approval: { id: approval.id, revision: approval.revision, hash: approval.hash } }),
    qa: { ...qa, ...await qaScope(provider, card, qa, delivery), guide, priorityKind },
    release: { ...release, scope: { ...release.scope, owner, qaListId: qa.qaListId,
      ...(!branch.endsWith('-lts') && { qaFirst: true }) },
      directory: join(directory, 'artifacts') } };
}

// Only used when no configured plan matches. The executor owns the exclusive
// lease. Persist before the first effect so a restart reuses the same scope.
export function createPlanFallback({ stateDir, provider, prepare }) {
  const active = new Map();
  return { async step(original, ...args) {
    try {
      const job = effectivePreparation(original);
      const { card, prepared, receipt } = job;
      requireProof(job.phase === 'prepared' && card.source === 'xgestion' && id.test(card.cardId) && id.test(card.entryActionId) &&
        same(card, prepared) && prepared.readOnly === false && prepared.repository === 'darioravello89/xgestion2' &&
        digest.test(prepared.pin) && prepared.pin === receipt.pin && receipt.files?.length,
        'Falta verificar la identidad del trabajo preparado.');
      requireProof(card.pendingQaCommentId === prepared.pendingQaCommentId ||
        card.pendingQaCommentId === null && id.test(prepared.pendingQaCommentId),
        'Cambió la devolución de QA de este ingreso.');
      const directory = join(stateDir, 'xgestion-operations', sha(card.cardId + ':' + card.entryActionId));
      const path = join(directory, 'delivery-plan.json');
      const hash = sha(JSON.stringify([prepared.pin, prepared.head, receipt.files, prepared.pendingQaCommentId]));
      let cached = active.get(directory);
      if (!cached) {
        const saved = await localJson(path);
        if (!saved) {
          const evidence = card.kind === 'first-iteration' ? card.requirement : card.qaEvidence;
          requireProof(evidence && sha(JSON.stringify(evidence)) === prepared.evidenceSha256,
            'El requerimiento o la devolución cambió después de preparar el correctivo.');
          const plan = await buildPlan(stateDir, directory, job, provider);
          const { release } = prepare(plan);
          await mkdir(directory, { recursive: true, mode: 0o700 });
          const temp = join(directory, randomUUID() + '.tmp');
          await writeFile(temp, JSON.stringify({ hash, plan, planSha256: sha(JSON.stringify(plan)) }) + '\n',
            { flag: 'wx', flush: true, mode: 0o600 });
          await rename(temp, path);
          cached = { hash, release };
        } else {
          requireProof(saved.hash === hash && same(card, saved.plan) && saved.plan.baseCommit === prepared.head &&
            saved.plan.qaReturnId === prepared.pendingQaCommentId && saved.plan.preparationEvidence === prepared.evidenceSha256 &&
            saved.planSha256 === sha(JSON.stringify(saved.plan)),
            'El plan guardado no corresponde al ingreso actual.');
          cached = { hash, release: prepare(saved.plan).release };
        }
        active.set(directory, cached);
      }
      requireProof(cached.hash === hash, 'La preparación cambió después de registrar el plan.');
      return await cached.release.step(job, ...args);
    } catch (error) {
      return { phase: 'delivery-blocked', reason: error instanceof MissingProof ? error.message :
        'No se pudo verificar el plan automático de XGestión.',
        next: 'Conciliar la evidencia de este ingreso. Workflow App vuelve a comprobarla sin repetir la preparación.' };
    }
  } };
}
