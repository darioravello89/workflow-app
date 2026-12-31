import { createHash } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { openLiveJournal, workerId } from './live-journal.mjs';
import { withRecoveryLease } from './recovery.mjs';
import { readXGestionDelivery } from './live-delivery.mjs';
import { isBlockedQaGuide, isExitedQaGuide, parkBlockedQaGuide, parkExitedQaGuide } from './live-exited-qa-guide.mjs';
import { isExitedPartialCheckout } from './live-worker.mjs';

const waitFor = (phase, reason, next) => ({ phase, reason, next });
const importing = 'adopting';
const retained = new Set(['running', 'uncertain', 'prepared', importing]);
const qaKinds = new Set(['qa-correction', 'qa-diagnostic']);
const finishedDiagnosis = new Set(['blocked', 'diagnosed']);
const queuePhases = new Set(['queued', 'waiting', 'retry_wait']);
const workPhases = new Set(['prepared', 'approval_wait', ...finishedDiagnosis]);
const approvalResults = new Set(['approval_pending', 'approval_approved', 'approval_changes', 'approval_blocked']);
const approvalPhases = new Set(['approval_wait', 'approval_sending', ...approvalResults]);
const backgroundDelivery = new Set(['delivery-checking', 'delivery-building', 'delivery-chrome',
  'delivery-publishing', 'post-qa-installer']);
const code = (error) => [error?.code, error?.message].find(value => /^(?:LIVE|WORKER)_[A-Z0-9_]+$/.test(value))
  ?? 'LIVE_EXECUTION_UNAVAILABLE';
const sameAdmission = (left, right) => left.cardId === right.cardId && left.entryActionId === right.entryActionId;
const checkoutKey = path => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
const noChanges = receipt => Array.isArray(receipt?.files) && receipt.files.length === 0;
const hasEvidence = input => typeof input === 'string' ? Boolean(input.trim()) :
  Boolean(input && !Array.isArray(input) && typeof input === 'object' && Object.keys(input).length);
const hasQaEvidence = card => qaKinds.has(card.kind) && /^[a-f0-9]{24}$/i.test(card.pendingQaCommentId ?? '') &&
  hasEvidence(card.qaEvidence);
const eligible = card => card.kind === 'first-iteration' || card.kind === 'qa-correction' || hasQaEvidence(card);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hasLabel = (job, id) => typeof id === 'string' && Array.isArray(job?.card?.labels) &&
  job.card.labels.some(label => label?.id === id);

function hasFreshEvidence(job) {
  const { card, prepared, receipt } = job;
  if (!job.inLane || !prepared || prepared.approvedDefinition || receipt?.approval) return false;
  if (card.kind === 'first-iteration' && prepared.readOnly && prepared.pendingQaCommentId === null) {
    const input = card.requirement ?? card.qaEvidence;
    return hasEvidence(input) && prepared.evidenceSha256 !== digest(input);
  }
  if (!hasQaEvidence(card) || !prepared.pendingQaCommentId) return false;
  return prepared.pendingQaCommentId !== card.pendingQaCommentId || prepared.evidenceSha256 !== digest(card.qaEvidence) ||
    Boolean(prepared.qaDiagnostic) !== (card.kind === 'qa-diagnostic') ||
    (prepared.qaPdfAttachmentId ?? null) !== (card.qaPdfAttachmentId ?? null) ||
    digest(prepared.qaImageAttachments ?? []) !== digest(card.qaImageAttachments ?? []) ||
    (prepared.qaHistorySha256 ?? null) !== (card.kind === 'qa-diagnostic' && card.qaHistory?.length ? digest(card.qaHistory) : null) ||
    (prepared.requirementSha256 && prepared.requirementSha256 !== digest(card.requirement ?? null));
}

function staleUnsentProposal(job) {
  return job.phase === 'approval_blocked' && job.resource === null &&
    job.card.kind === 'first-iteration' && job.prepared?.readOnly === true &&
    Boolean(job.receipt?.proposal) && hasFreshEvidence(job);
}
const ticketNumber = card => /^#?(\d{4,9})\b/.exec(String(card.ticket ?? card.name ?? ''))?.[1];
const nextCheck = (time, attempts) => new Date(Date.parse(time) + Math.min(300_000, 30_000 * 2 ** Math.min(attempts, 4))).toISOString();
const branchAheadReason = 'La rama tiene commits locales pendientes de publicación.';

async function snapshot(path, value) {
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(value), { mode: 0o600 });
  await rename(temp, path);
}

export async function withLiveExecutor({ stateDir, trello, worker, routes = {}, adoptions = [],
  inspectAdoption, verifyAuthority, releases = [], approvals, backendEvidenceResumes = [], localRepairAdoptions = [],
  preparationDeferrals = new Set(), planFallback,
  queuePolicy = {},
  archiveExitedGuide = parkExitedQaGuide,
  archiveBlockedGuide = parkBlockedQaGuide,
  clock = () => new Date().toISOString(), action }) {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  return withRecoveryLease(join(stateDir, 'authority.sqlite'), async () => {
    const journal = openLiveJournal(join(stateDir, 'jobs.sqlite'));
    const pending = new Map();
    const releasing = new Map();
    const checkingApprovals = new Map();
    const followingEvidence = new Map();
    const starting = new Map();
    const releaseProgress = new Map();
    let observedAt = null;
    let boardWarning = null;
    let authorityWarning = null;
    let ticking = false;

    const paused = job => job?.inLane && (Boolean(job.card.pendingValidation) || hasLabel(job, queuePolicy.pauseLabelId));
    const rank = job => queuePolicy.urgentEntries?.has(job.id) ? 0 :
      hasLabel(job, queuePolicy.criticalLabelId) ? 1 : 2;
    const admittedForDispatch = id => {
      const job = journal.get(id);
      return !boardWarning && !authorityWarning && job?.inLane && !paused(job) ? job : null;
    };

    const save = (job, change) => journal.transitions(job.id, change, clock());
    const begin = (job, execute) => {
      const task = Promise.resolve().then(execute)
        .catch(() => save(job, waitFor('uncertain', 'El resultado de la preparación requiere verificación.',
          'Buscar el recibo y el trabajo existente antes de repetir.')))
        .finally(() => pending.delete(job.id));
      pending.set(job.id, task);
    };
    const complete = (job, result) => {
      if (!workPhases.has(result?.phase)) throw new Error('LIVE_INVALID_RESULT');
      const receipt = job.prepared?.approvedDefinition && result.receipt
        ? { ...result.receipt, approval: job.receipt.approval }
        : result.receipt ?? null;
      save(job, { ...waitFor(result.phase, result.reason ?? null, result.next ?? null), receipt,
        ...(result.phase === 'approval_wait' ? { resource: null } : {}) });
    };

    function currentApproved(job, route) {
      const current = journal.get(job.id);
      if (boardWarning || authorityWarning || !current?.inLane || paused(current) || current.phase !== 'approval_approved' ||
          current.card.branch !== route.branch ||
          current.prepared?.branch !== route.branch || current.prepared.pin !== job.prepared?.pin ||
          JSON.stringify(current.card.requirement ?? current.card.qaEvidence) !==
            JSON.stringify(job.card.requirement ?? job.card.qaEvidence)) return null;
      return current;
    }

    function checkApproval(job, route) {
      if (!approvals || checkingApprovals.has(job.id) || !job.inLane || paused(job)) return;
      const hasPlannedDecision = job.phase === 'blocked' && !job.resource && approvals.hasDecision?.(job);
      if (!hasPlannedDecision && !approvalPhases.has(job.phase)) return;
      const submitted = hasPlannedDecision || job.phase === 'approval_wait'
        ? save(job, { ...waitFor('approval_sending', null, 'Enviar la propuesta y confirmar su revisión en la bandeja móvil.'),
          receipt: { ...job.receipt, approvalSummary: job.reason } })
        : job;
      const check = Promise.resolve().then(() => approvals.check(submitted))
        .then(async result => {
          if (!approvalResults.has(result?.phase)) throw new Error('LIVE_APPROVAL_RESULT_INVALID');
          const waitingForPush = result.phase === 'approval_approved' && submitted.phase === result.phase &&
            submitted.reason === branchAheadReason && !result.reason;
          const updated = save(submitted, { ...waitFor(result.phase,
            waitingForPush ? submitted.reason : result.reason ?? null, waitingForPush ? submitted.next : result.next ?? null),
            ...(result.approval && { receipt: { ...submitted.receipt, approval: result.approval } }) });
          if (route && result.phase === 'approval_approved' && result.approvedDefinition?.branch === route.branch &&
              await verifyAuthority()) {
            const current = currentApproved(updated, route);
            if (current) await dispatch(current, route, result.approvedDefinition);
          }
        })
        .catch(() => save(submitted, waitFor('approval_blocked', 'No se pudo verificar la propuesta en la bandeja móvil.',
          'Workflow App vuelve a comprobar el envío automáticamente.')))
        .finally(() => { checkingApprovals.delete(job.id); if (route) starting.delete(job.id); });
      checkingApprovals.set(job.id, check);
      if (route) starting.set(job.id, { checkout: route.checkout, task: check });
    }

    function waitingForPreparedReview(job) {
      if (job.phase !== 'prepared' || !job.inLane || paused(job) || !approvals?.hasPreparedDecision?.(job) ||
          approvals.hasVerifiedPreparedApproval(job)) return false;
      if (checkingApprovals.has(job.id)) return true;
      if (!releaseProgress.has(job.id)) releaseProgress.set(job.id, {
        ...waitFor('approval_sending', null, 'Verificar el prototipo de este correctivo en la bandeja móvil.'),
        updatedAt: clock(),
      });
      const check = Promise.resolve().then(() => approvals.check(job)).then(result => {
        if (!approvalResults.has(result?.phase)) throw new Error('LIVE_APPROVAL_RESULT_INVALID');
        const current = journal.get(job.id);
        if (!current?.inLane || current.phase !== 'prepared' || current.prepared?.pin !== job.prepared?.pin ||
            JSON.stringify(current.receipt?.files) !== JSON.stringify(job.receipt?.files) ||
            JSON.stringify(current.card.qaEvidence) !== JSON.stringify(job.card.qaEvidence)) return;
        if (result.approval) save(current, { receipt: { ...current.receipt, approval: result.approval } });
        const updatedAt = releaseProgress.get(job.id)?.phase === result.phase
          ? releaseProgress.get(job.id).updatedAt : clock();
        releaseProgress.set(job.id, { ...waitFor(result.phase, result.reason ?? null, result.next ?? null), updatedAt });
      }).catch(() => releaseProgress.set(job.id, {
        ...waitFor('approval_blocked', 'No se pudo verificar el prototipo en la bandeja móvil.',
          'Workflow App vuelve a comprobar la misma revisión.'), updatedAt: clock(),
      })).finally(() => checkingApprovals.delete(job.id));
      checkingApprovals.set(job.id, check);
      return true;
    }

    async function recover(job, adoption, retry) {
      if (job.phase === importing) {
        const result = await inspectAdoption(adoption);
        if (result.state === 'verified') {
          save(job, { ...waitFor('prepared', 'El correctivo previo y su recibo están verificados.',
            'Conciliar los destinos y habilitar la entrega de esta revisión.'), receipt: result });
        } else {
          const running = result.code === 'incumbent-turn-active';
          save(job, waitFor(importing, running ? 'La tarea ya asignada sigue en curso.' :
            'Falta evidencia del trabajo previo.', 'Releer la misma asignación y verificar su recibo de cierre.'));
        }
        return;
      }

      const result = await worker.inspect({ jobId: workerId(job.id, job.attempts), prepared: job.prepared });
      const { card, prepared, resource } = job;
      const initialProposal = prepared?.readOnly === true && !prepared.qaDiagnostic && prepared.pendingQaCommentId === null;
      if (result.state === 'applied') complete(job, result.result);
      else if (initialProposal && job.phase === 'uncertain' && resource === null) return;
      else if (result.state === 'closed-read-only' && initialProposal && !boardWarning && !authorityWarning && job.inLane &&
          card.kind === 'first-iteration' && sameAdmission(prepared, card) && prepared.branch === card.branch &&
          !hasFreshEvidence(job) && isAbsolute(resource ?? '') && isAbsolute(prepared.checkout ?? '') &&
          relative(resource, prepared.checkout) === '') {
        save(job, { ...waitFor('uncertain', 'El intento de sólo lectura terminó y liberó el checkout.',
          'Conciliar la propuesta guardada antes de que se pueda enviar a revisión.'), resource: null });
      } else if (result.state === 'absent') {
        const approved = job.prepared?.approvedDefinition;
        const proposalPrepared = job.receipt?.proposalPrepared;
        if (approved && !proposalPrepared) {
          save(job, waitFor('uncertain', 'Falta el comprobante local de la propuesta aprobada.',
            'Conciliar la aprobación original antes de reintentar.'));
          return;
        }
        save(job, { ...waitFor(approved ? 'approval_approved' : 'retry_wait',
          retry?.retryable ? retry.reason : 'El intento anterior no dejó cambios.',
          retry?.retryable ? retry.next : 'Reintentar la preparación de forma automática.'), prepared: proposalPrepared ?? null, resource: null,
          retryAt: nextCheck(clock(), job.attempts) });
      }
      else if (result.state === 'running') save(job, waitFor('running', 'El proceso anterior sigue activo.',
        'Esperar su recibo de salida antes de iniciar otro.'));
      else save(job, waitFor('uncertain', 'El intento anterior no tiene un resultado verificable.',
        'Conciliar el proceso y su recibo antes de repetir la operación.'));
    }

    function reconcileFinishedDiagnosis(job) {
      const { resource, prepared, receipt } = job;
      const archivedGuide = receipt?.archivedPreparation;
      if (resource === null && receipt?.partial === true && archivedGuide && prepared?.pin === archivedGuide.pin &&
          prepared.pendingQaCommentId === archivedGuide.qaReturnId &&
          sameAdmission(archivedGuide, job.card) && hasFreshEvidence(job)) {
        const current = admittedForDispatch(job.id);
        if (current && hasFreshEvidence(current)) save(current, {
          ...waitFor('queued', null, 'Retomar el trabajo con la evidencia nueva de Trello.'),
          prepared: null, receipt: null, retryAt: null,
        });
        return;
      }
      if (!noChanges(receipt) || typeof receipt.pin !== 'string' || prepared?.pin !== receipt.pin ||
          !sameAdmission(prepared, job.card) || !isAbsolute(prepared.checkout ?? '') ||
          (resource !== null && (!isAbsolute(resource) || relative(resource, prepared.checkout) !== ''))) return;
      const freshEvidence = hasFreshEvidence(job);
      if (!resource && !freshEvidence) return;
      const expectedPhase = staleUnsentProposal(job) ? 'approval_wait' : job.phase;

      // Only a retained reservation still needs the original checkout to verify closure.
      begin(job, async () => {
        let observed;
        try { observed = await worker.inspect({ jobId: workerId(job.id, job.attempts), prepared,
          ...(resource === null && { releasedNoChanges: true }) }); }
        catch { return; }
        const confirmed = observed?.result;
        if (observed?.state !== 'applied' || confirmed?.phase !== expectedPhase || !noChanges(confirmed.receipt) ||
            confirmed.receipt.pin !== receipt.pin || confirmed.receipt.sessionId !== receipt.sessionId) return;
        const current = journal.get(job.id);
        if (expectedPhase === 'approval_wait' && (!current || current.prepared?.pin !== prepared.pin || !staleUnsentProposal(current))) return;
        save(current, { resource: null, ...(admittedForDispatch(job.id) && hasFreshEvidence(current) && {
          ...waitFor('queued', null, 'Retomar el trabajo con la evidencia nueva de Trello.'),
          prepared: null, receipt: null, retryAt: null,
        }) });
      });
    }

    function reconcileClosedDelivery(job) {
      const { card, prepared, receipt, resource } = job;
      const unsealed = job.phase === 'uncertain' && receipt === null;
      if (job.inLane || !(job.phase === 'prepared' || unsealed) || !worker.verifyCompletedDelivery ||
          !prepared || !sameAdmission(prepared, card) || !/^[a-f0-9]{64}$/.test(prepared.pin ?? '') ||
          (!unsealed && prepared.pin !== receipt?.pin) ||
          (card.pendingQaCommentId != null && card.pendingQaCommentId !== prepared.pendingQaCommentId) ||
          !isAbsolute(resource ?? '') || !isAbsolute(prepared.checkout ?? '') ||
          relative(resource, prepared.checkout) !== '') return false;
      const delivery = readXGestionDelivery(stateDir, { ...card, pendingQaCommentId: prepared.pendingQaCommentId });
      if (!delivery?.closed || (receipt?.commit && receipt.commit !== delivery.commit) ||
          (unsealed && prepared.jobId !== workerId(job.id, job.attempts))) return false;
      begin(job, async () => {
        const stillOwns = current => current && !current.inLane && current.phase === job.phase &&
          current.resource === resource && current.prepared?.pin === prepared.pin &&
          (!unsealed || current.receipt === null);
        const authorize = async () => !boardWarning && !authorityWarning && await verifyAuthority() &&
          stillOwns(journal.get(job.id));
        let confirmed;
        try { confirmed = await worker.verifyCompletedDelivery(job, delivery, authorize); } catch { confirmed = false; }
        const current = journal.get(job.id);
        if (!stillOwns(current)) return;
        if (!confirmed) {
          journal.recordBlock(job.id, 'delivery-blocked',
            'La entrega cerró. Falta verificar el checkout reservado o resguardar la preparación local.', clock());
          return;
        }
        const { commit, branch, sha256, commentId, listId } = delivery;
        save(current, { ...waitFor('delivered', 'Entrega verificada y reserva de desarrollo liberada.',
          'QA debe verificar la entrega.'), resource: null,
          receipt: { ...current.receipt, xgestionDelivery: { commit, branch, sha256, commentId, listId },
            ...(confirmed !== true && { archivedPreparation: confirmed }) } });
      });
      return true;
    }

    function archiveFinishedGuide(job) {
      const blocked = isBlockedQaGuide(job);
      if (!blocked && !isExitedQaGuide(job)) return false;
      if ((blocked && (paused(job) || releases.some(release => release.matches(job)))) ||
          readXGestionDelivery(stateDir, { ...job.card,
        pendingQaCommentId: job.prepared.pendingQaCommentId })) return false;
      const stillOwns = current => current && (blocked ? isBlockedQaGuide(current) && !paused(current) : isExitedQaGuide(current)) &&
        current.resource === job.resource && current.prepared?.pin === job.prepared.pin;
      begin(job, async () => {
        const authorize = async () => !boardWarning && !authorityWarning && await verifyAuthority() &&
          stillOwns(journal.get(job.id));
        const archive = blocked ? archiveBlockedGuide : archiveExitedGuide;
        let proof;
        try { proof = await archive({ stateDir, job, inspect: input => worker.inspect(input), authorize }); }
        catch { return; }
        const current = journal.get(job.id);
        if (proof && stillOwns(current)) save(current, {
          ...(!blocked && waitFor('prepared', 'La guía del retest salió de Desarrollo y se archivó con su recibo.',
            'La reserva de desarrollo está libre.')), resource: null,
          receipt: { ...current.receipt, archivedPreparation: proof },
        });
      });
      return true;
    }

    function archiveExitedPartial(job) {
      if (!worker.archiveExitedPartial || !isExitedPartialCheckout(job) || releases.some(release => release.matches(job)))
        return false;
      const stillOwns = current => current && isExitedPartialCheckout(current) &&
        current.resource === job.resource && current.prepared.pin === job.prepared.pin;
      begin(job, async () => {
        const authorize = async () => !boardWarning && !authorityWarning && await verifyAuthority() && stillOwns(journal.get(job.id));
        let proof;
        try { proof = await worker.archiveExitedPartial(job, authorize); }
        catch { return; }
        const current = journal.get(job.id);
        if (proof && await authorize() && stillOwns(current)) save(current, { resource: null,
          receipt: { ...current.receipt, archivedPreparation: proof } });
      });
      return true;
    }

    function followBackendEvidence(job, resume) {
      if (followingEvidence.has(job.id)) return;
      function report(state) {
        const previous = releaseProgress.get(job.id);
        const same = previous?.phase === state.phase && previous?.reason === state.reason && previous?.next === state.next;
        releaseProgress.set(job.id, { ...state, updatedAt: same ? previous.updatedAt : clock() });
      }
      const poll = Promise.resolve().then(() => resume.step(job, report)).then(report)
        .catch(() => report({ ...waitFor('blocked', 'No se pudo verificar la reanudación con la evidencia del Backend.',
          'Comprobar la respuesta y el recibo del diagnóstico sin repetir el intento anterior.'), responsible: 'Ejecutor de Workflow App' }))
        .finally(() => followingEvidence.delete(job.id));
      followingEvidence.set(job.id, poll);
    }

    async function dispatch(job, route, approvedDefinition) {
      const current = () => {
        if (approvedDefinition) return currentApproved(job, route);
        const candidate = admittedForDispatch(job.id);
        return candidate?.phase === job.phase && digest(candidate.card) === digest(job.card) ? candidate : null;
      };
      if (!current()) return;
      const attempts = job.attempts + 1;
      const jobId = workerId(job.id, attempts);
      let prepared;
      try {
        prepared = await worker.prepare({ card: job.card, route, jobId, approvedDefinition, refreshUpstream: true });
      } catch (error) {
        if (!current()) return;
        const reason = code(error);
        const waitingForPush = reason === 'WORKER_BRANCH_AHEAD';
        const now = clock();
        save(job, { ...waitFor(approvedDefinition ? 'approval_approved' : 'retry_wait', waitingForPush ? branchAheadReason : reason,
          waitingForPush ? `${branchAheadReason} Workflow App retoma automáticamente cuando estén en el remoto.` :
            'Volver a comprobar automáticamente la rama y el entorno local.'),
          retryAt: waitingForPush ? new Date(Date.parse(now) + 30_000).toISOString() : nextCheck(now, attempts), attempts });
        return;
      }
      if (!current()) return;
      const claimed = save(job, { ...waitFor('running', null, job.card.kind === 'qa-diagnostic'
        ? 'Diagnosticar en sólo lectura la última devolución de QA.' : approvedDefinition
          ? 'Implementar y validar el cambio aprobado.' : 'Preparar y validar el cambio local.'),
        resource: route.checkout, attempts, prepared, retryAt: null,
        ...(approvedDefinition && { receipt: { ...job.receipt, proposalPrepared: job.prepared } }) });
      begin(claimed, async () => {
        const result = await worker.run({ card: job.card, route, jobId, prepared, approvedDefinition });
        if (result?.phase === 'blocked' && !result.receipt) await recover(claimed, undefined, result);
        else complete(claimed, result);
      });
    }

    function startPreparation(job, route) {
      const task = Promise.resolve().then(() => dispatch(job, route))
        .catch(() => save(job, { ...waitFor('retry_wait', 'No se pudo registrar la preparación del checkout.',
          'Volver a comprobar la rama y la admisión de esta tarjeta.'), retryAt: nextCheck(clock(), job.attempts) }))
        .finally(() => starting.delete(job.id));
      starting.set(job.id, { checkout: route.checkout, task });
    }

    function reportRelease(job, state) {
      const prior = releaseProgress.get(job.id);
      const same = prior?.phase === state.phase && prior?.reason === state.reason;
      let updatedAt = state.updatedAt ?? (same ? prior.updatedAt : clock());
      if (!same && state.reason && ['delivery-blocked', 'waiting'].includes(state.phase))
        updatedAt = journal.recordBlock(job.id, state.phase, state.reason, updatedAt);
      releaseProgress.set(job.id, { ...state, updatedAt });
    }

    function visibleProgress(job) {
      const explicitState = backgroundDelivery.has(job.phase) || approvalPhases.has(job.phase);
      const progress = starting.has(job.id) && ['queued', 'waiting', 'retry_wait'].includes(job.phase)
        ? { ...waitFor('queued', null, 'Verificar el worktree y el SHA publicado de esta rama.'), updatedAt: job.updatedAt }
        : explicitState ? job : releaseProgress.get(job.id) ?? job;
      if (!paused(job) || ['delivered', 'qa-evidence-requested'].includes(job.phase)) return progress;
      if (pending.has(job.id) || starting.has(job.id) || checkingApprovals.has(job.id) || releasing.has(job.id) || followingEvidence.has(job.id) ||
          ['running', importing].includes(job.phase) || backgroundDelivery.has(progress.phase)) {
        // Packaging and Chrome can keep running after the adapter's current poll returns.
        return { ...progress, reason: progress.reason ?? job.card.pendingValidation?.reason ??
          'Pausa solicitada. Se conserva la operación ya iniciada.' };
      }
      if (job.card.pendingValidation) {
        const { reason, next } = job.card.pendingValidation;
        return { ...waitFor('waiting', reason, next), responsible: 'QA' };
      }
      const reason = job.resource
        ? 'Pausa explícita de esta tarjeta. Su reserva sigue asignada.'
        : 'Pausa explícita de esta tarjeta.';
      return { ...waitFor('paused', reason, 'Quitar la etiqueta Pausa Workflow para reanudar.'), responsible: 'Operador' };
    }

    async function tick() {
      if (ticking) return;
      ticking = true;
      try {
        let freshScan = false;
        try {
          const scan = await trello.scan();
          journal.observe(scan);
          observedAt = scan.observedAt;
          boardWarning = null;
          freshScan = true;
        } catch {
          boardWarning = 'No se pudo verificar Trello. Se conserva la cola anterior.';
        }
        try {
          authorityWarning = await verifyAuthority() ? null : 'La exclusión del coordinador anterior no está verificada.';
        } catch {
          authorityWarning = 'La exclusión del coordinador anterior no está verificada.';
        }
        for (const job of journal.all()) {
          if (pending.has(job.id) || starting.has(job.id) || releasing.has(job.id)) continue;
          if (freshScan && !authorityWarning && reconcileClosedDelivery(job)) continue;
          if (freshScan && !authorityWarning && archiveFinishedGuide(job)) continue;
          if (freshScan && !authorityWarning && archiveExitedPartial(job)) continue;
          const localRepair = localRepairAdoptions.find(adoption => adoption.matches(job));
          if (localRepair) {
            if (freshScan && !authorityWarning && !paused(job)) {
              begin(job, async () => {
                try {
                  const receipt = await localRepair.verify(job);
                  save(job, { ...waitFor('prepared', 'El commit del correctivo se verificó con sus pruebas locales.',
                    'Retomar la publicación desde el commit verificado.'), receipt, retryAt: null });
                } catch {
                  save(job, waitFor('uncertain', 'Falta conciliar el commit local y sus comprobantes.',
                    'Volver a comprobar el checkout, las pruebas y el ingreso de Trello.'));
                }
              });
            }
            continue;
          }
          const resume = backendEvidenceResumes.find(plan => plan.matches(job));
          if (resume) {
            if (freshScan && !authorityWarning && !paused(job)) followBackendEvidence(job, resume);
            continue;
          }
          const adoption = adoptions.find(item => sameAdmission(item, job.card));
          const checked = adoption && !paused(job) && ['queued', 'waiting'].includes(job.phase)
            ? save(job, { ...waitFor(importing, 'Esta devolución ya tiene una asignación.',
              'Adoptar el trabajo vigente y verificar su cierre.'), resource: adoption.checkout }) : job;
          if (['running', 'uncertain', importing].includes(checked.phase)) {
            begin(checked, async () => {
              try { await recover(checked, adoption); }
              catch {
                save(checked, waitFor(checked.phase === importing ? importing : 'uncertain',
                  'No se pudo verificar el trabajo de esta tarjeta.', 'Reintentar la lectura del mismo recibo.'));
              }
            });
          }
          if ((finishedDiagnosis.has(checked.phase) || staleUnsentProposal(checked)) && freshScan && !authorityWarning && !paused(checked))
            reconcileFinishedDiagnosis(checked);
        }
        if (!authorityWarning && freshScan) {
          // Journal order provides the same FIFO tie-break within every priority.
          const jobs = journal.all().sort((left, right) => rank(left) - rank(right));
          const resources = new Map(jobs.filter(job => job.resource && (retained.has(job.phase) || finishedDiagnosis.has(job.phase)))
            .map(job => [checkoutKey(job.resource), job]));
          for (const [id, { checkout }] of starting) resources.set(checkoutKey(checkout), journal.get(id));
          for (const adoption of adoptions) {
            const job = jobs.find(job => sameAdmission(adoption, job.card));
            const key = checkoutKey(adoption.checkout);
            if (!resources.has(key) && (!job || paused(job) && ['queued', 'waiting'].includes(job.phase)))
              resources.set(key, { card: adoption, inLane: job?.inLane });
          }
          for (const job of jobs) {
            if (paused(job) || starting.has(job.id) || pending.has(job.id)) continue;
            const candidate = Object.hasOwn(routes, job.card.branch) ? routes[job.card.branch] : null;
            const route = candidate && (!candidate.source || candidate.source === job.card.source) ? candidate : null;
            const key = route ? checkoutKey(route.checkout) : null;
            const backoff = job.retryAt && Date.parse(job.retryAt) > Date.parse(clock());
            if (waitingForPreparedReview(job)) continue;
            if (job.inLane && job.phase === 'approval_approved' && !backoff && !checkingApprovals.has(job.id) &&
                route && !resources.has(key) && approvals) {
              checkApproval(job, route);
              resources.set(key, job);
            } else if (job.phase !== 'approval_approved' || !backoff) checkApproval(job);
            if ((job.phase === 'prepared' || finishedDiagnosis.has(job.phase)) && !releasing.has(job.id)) {
              const matching = releases.filter(release => (job.phase === 'prepared' || release.acceptsClosedPreparation === true) &&
                release.matches(job));
              if (!matching.length && planFallback && route && job.phase === 'prepared' && job.card.source === 'xgestion' &&
                  job.receipt?.files?.length && !preparationDeferrals.has(job.id)) matching.push(planFallback);
              if (matching.length === 1) {
                const reportProgress = state => reportRelease(job, state);
                if (!releaseProgress.has(job.id))
                  reportProgress(waitFor('delivery-checking', null, 'Verificar el plan de entrega y sus recibos.'));
                const poll = matching[0].step(job, reportProgress,
                  scope => journal.get(scope.cardId + ':' + scope.entryActionId), () => journal.all()).then(state => {
                  reportProgress(state);
                  if (state.phase === 'qa-evidence-requested' && state.qaEvidenceRequest) {
                    save(job, { phase: state.phase, resource: null, reason: null, next: state.next,
                      receipt: { ...job.receipt, qaEvidenceRequest: state.qaEvidenceRequest } });
                    return;
                  }
                  if (state.phase === 'delivered' && (state.portalDelivery || state.xgestionDelivery || state.backendDelivery)) {
                    save(job, { phase: 'delivered', resource: null, reason: null, next: state.next,
                      receipt: { ...job.receipt, ...(state.portalDelivery && { delivery: state.portalDelivery }),
                        ...(state.xgestionDelivery && { xgestionDelivery: state.xgestionDelivery }),
                        ...(state.backendDelivery && { backendDelivery: state.backendDelivery }) } });
                    return;
                  }
                  const proof = state.developmentRelease;
                  const expectedCommit = state.preparedCommit ?? job.receipt?.commit;
                   const update = state.stage || state.preparedCommit && job.receipt?.commit !== state.preparedCommit
                     ? { receipt: { ...job.receipt, commit: state.preparedCommit, ...(state.stage && { ltsStage: state.stage }) } } : {};
                  if (proof && isAbsolute(proof.developmentRoot ?? '') && isAbsolute(job.resource ?? '') &&
                      proof.commit === expectedCommit && relative(job.resource, proof.developmentRoot) === '') update.resource = null;
                  if (Object.keys(update).length) save(job, update);
                })
                  .catch(() => reportProgress(waitFor('delivery-blocked', 'No se pudo verificar la entrega.',
                    'Conciliar los recibos antes de repetir algún paso.')))
                  .finally(() => releasing.delete(job.id));
                releasing.set(job.id, poll);
              } else if (job.phase === 'prepared' && job.card.source === 'xgestion' && job.receipt?.files?.length) {
                reportRelease(job, waitFor('delivery-blocked', matching.length ?
                  'Hay más de un plan de entrega de XGestión para este ingreso.' :
                  'Falta un plan de entrega de XGestión para este ingreso.',
                  'Conciliar el commit y los recibos de este ingreso para continuar la entrega.'));
              }
            }
            if (!job.inLane || !queuePhases.has(job.phase) || backoff) continue;
            if (readXGestionDelivery(stateDir, job.card)) {
              save(job, waitFor('waiting', 'Este ingreso ya tiene una entrega registrada en el diario.',
                'Conciliar sus destinos y el pase a QA antes de considerar una nueva preparación.'));
            } else if (!eligible(job.card)) {
              const qa = qaKinds.has(job.card.kind);
              save(job, waitFor('waiting', qa ? 'El movimiento desde QA está verificado. Falta un informe atribuible a este ingreso.' :
                'Falta un historial de Trello que identifique este ingreso y su alcance.', qa
                ? 'Vincular el informe del retest o el resultado pendiente con esta vuelta de QA.'
                : 'Verificar el movimiento a Desarrollo y el requerimiento vigente en Trello.'));
            } else if (!route) {
              save(job, waitFor('waiting', 'El checkout de esta rama aún no está identificado.',
                'Comparar la etiqueta de Trello con la configuración de repositorios.'));
            } else if (preparationDeferrals.has(job.id)) {
              save(job, waitFor('waiting', 'Esta devolución espera el cierre de la publicación anterior.',
                'Workflow App retoma la preparación cuando se verifique la base de publicación de este ingreso.'));
            } else if (resources.has(key)) {
              const reservation = resources.get(key);
              const ticket = ticketNumber(reservation.card);
              const owner = ticket ? `la tarjeta #${ticket}` : 'otra tarjeta';
              const historical = reservation.inLane === false;
              save(job, waitFor('waiting', `El checkout de esta rama está reservado por ${owner}${historical ? ', fuera de Desarrollo' : ''}.`,
                historical ? 'Conciliar los recibos y los cambios del ingreso que conserva el checkout.' :
                  'Workflow App vuelve a comprobar automáticamente si la rama quedó libre.'));
            } else {
              startPreparation(job, route);
              resources.set(key, job);
            }
          }
        }
      } finally {
        ticking = false;
        await snapshot(join(stateDir, 'status.json'), {
          schemaVersion: 1, heartbeatAt: clock(), observedAt, boardWarning, authorityWarning,
          publicationAuthorized: false,
          cards: journal.all().filter(job => job.inLane).map(job => {
            const progress = visibleProgress(job);
            const phase = progress.phase === 'running' && job.prepared?.qaDiagnostic ? 'diagnosing' : progress.phase;
            const responsible = progress.responsible ?? (phase === 'diagnosed' || phase === 'blocked' && qaKinds.has(job.card.kind) ? 'Desarrollo' :
              phase === 'waiting' && qaKinds.has(job.card.kind) && !hasQaEvidence(job.card) ? 'QA' : null);
            return { cardId: job.card.cardId, entryActionId: job.card.entryActionId, phase,
              reason: progress.reason, next: progress.next, updatedAt: progress.updatedAt ?? job.updatedAt,
              ...(responsible && { responsible }) };
          }),
        });
      }
    }
    try { return await action({ tick, read: () => journal.all() }); }
    finally {
      await Promise.allSettled([...releasing.values(), ...checkingApprovals.values(), ...followingEvidence.values(),
        ...[...starting.values()].map(({ task }) => task)]);
      await Promise.allSettled(pending.values());
      journal.close();
    }
  });
}
