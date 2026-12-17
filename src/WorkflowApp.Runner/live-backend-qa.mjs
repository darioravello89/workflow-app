import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { createManagedQaSteps, qaPlanFingerprint, readQaBaselineIntent, recordQaBaselineIntent,
  verifiedBaseline } from './live-qa.mjs';

const id = /^[a-f0-9]{24}$/;
const commitId = /^[a-f0-9]{40}$/;
const fingerprint = /^[a-f0-9]{64}$/;
const branchName = /^release\/\d{3,4}(?:-lts)?$/;
const priorities = new Set(['bugfix', 'client', 'internal']);
const unknown = reason => ({ state: 'unknown', reason });

function retestMatrix(manual, qa) {
  // The delivery guide is already bound to the exact commit and return. Its
  // effective minutes estimate this retest, never the work logged by QA1.
  const points = [225, 360, 450, 900, 1350, 2250, 3600].findIndex(limit => qa.retestEffortMinutes <= limit);
  if (!Number.isSafeInteger(qa.ticketId) || qa.ticketId <= 0 || !Number.isSafeInteger(qa.retestEffortMinutes) ||
      qa.retestEffortMinutes <= 0 || points < 0 || !manual.includes(qa.qaReturnId)) return null;
  const blocks = manual.split(/\n\s*\n/u);
  const prep = blocks.filter(block => /^Preparación(?: común)? [–—-] \d{1,3} min\n/iu.test(block));
  if (prep.length !== 1) return null;
  const [heading, ...setup] = prep[0].split('\n');
  const preconditions = setup.join('\n').trim();
  const preparation = Math.round(Number(heading.match(/\d+/)[0]) * 100 / 60);
  const scopes = new Set();
  const scenarios = [];
  let total = preparation;
  for (const block of blocks) {
    const [title, ...body] = block.split('\n');
    if (!/^E[1-9]\d*(?:\.\d+)* [–—-] /u.test(title)) continue;
    const match = /^(E[1-9]\d*(?:\.[1-9]\d*)*) [–—-] (.{1,195}), (\d{1,3}) min$/u.exec(title);
    if (!match || scopes.has(match[1])) return null;
    const [, caseId, rawLabel, minutes] = match;
    const label = rawLabel.trim();
    const steps = body.map(line => line.replace(/^\s*\d+\.\s+/, '').trim()).filter(Boolean);
    const results = steps.filter(line => /^Esperad[oa]:\s+\S/iu.test(line));
    const actions = steps.filter(line => !results.includes(line)).join('\n');
    const expected = results.map(line => line.replace(/^Esperad[oa]:\s*/iu, '')).join('\n');
    const duration = Math.round(Number(minutes) * 100 / 60);
    if (!duration || !label || !actions || !expected || actions.length > 1800 || expected.length > 1800) return null;
    scopes.add(caseId);
    total += duration;
    scenarios.push({ id: caseId, title: label, requirement: `Retest pendiente de la devolución ${qa.qaReturnId}.`,
      preconditions, data: label, actions, expected, hours: (duration / 100).toFixed(2) });
  }
  if (!scenarios.length || scenarios.length > 12 || !preparation || !preconditions || preconditions.length > 1800 ||
      scenarios.reduce((length, row) => length + JSON.stringify(row).length, 0) > 12_000) return null;
  return { preparationHours: (preparation / 100).toFixed(2), estimatedHours: (total / 100).toFixed(2),
    points: [1, 2, 3, 5, 8, 13, 21][points], scenarios };
}

export function createBackendQaSteps({ plan, provider, authorize, stateDir, clock = Date.now }) {
  const { commit, deliveryKey, qa } = plan;
  const branch = qa?.priorityBranch ?? qa?.branch;
  const qaManual = typeof qa?.qaManual === 'string' ? qa.qaManual.replace(/\r\n?/g, '\n').trim() : '';
  const recover = qa?.qaId == null && qa?.qaRevision == null && qa?.qaPlanHash == null &&
    qa?.priorIteration == null && qa?.priorCommentId == null;
  if (!qa || ![qa.cardId, qa.entryActionId, qa.qaReturnId, qa.boardId, qa.sourceListId, qa.qaListId]
    .every(value => id.test(value ?? '')) || qa.sourceListId === qa.qaListId ||
    qa.qaListName !== 'LISTO PARA QA (TANO/ALEJO)' || !branchName.test(branch ?? '') ||
    !priorities.has(qa.priorityKind) || (!recover && (!Number.isSafeInteger(qa.qaId) || qa.qaId <= 0 ||
      !Number.isSafeInteger(qa.qaRevision) || qa.qaRevision < 0 || !Number.isSafeInteger(qa.priorIteration) ||
      qa.priorIteration <= 0 || !id.test(qa.priorCommentId ?? '') || !fingerprint.test(qa.qaPlanHash ?? ''))) ||
    !commitId.test(commit ?? '') ||
    typeof deliveryKey !== 'string' || !/^[A-Za-z0-9_.:/-]{1,128}$/.test(deliveryKey) || !deliveryKey.includes(commit) ||
    !deliveryKey.includes(qa.qaReturnId) || !qaManual.startsWith('QA Manual\n') || qaManual.length > 14_500 ||
    qaManual.includes('```') || /^Referencia:\s*XSOFT-QA:/m.test(qaManual)) throw new Error('LIVE_BACKEND_QA_SCOPE');

  const scope = { cardId: qa.cardId, entryActionId: qa.entryActionId, commit };
  const qaScope = { ...qa, product: 'backend', branch, priorityBranch: branch };
  const authorizeStep = (effect, listId) => authorize(effect, { ...scope, listId });
  const baseline = recover ? retestMatrix(qaManual, qa) : null;
  const planned = qaPlanFingerprint({ baseline, currentPlan: baseline });
  const managedMarker = `XSOFT-QA:${qa.cardId}:ENTREGA:` +
    createHash('sha256').update(JSON.stringify(deliveryKey)).digest('hex').slice(0, 32);
  const intentPath = stateDir && join(stateDir, 'backend-deliveries', `${qa.entryActionId}-${commit}-qa-baseline.json`);

  async function inspectMatrix() {
    if (!baseline) return unknown('faltan-casos-y-estimacion-del-retest');
    const [card, context] = await Promise.all([provider.inspectCard(qaScope), provider.inspectQa(qaScope)]);
    const candidates = context.candidates;
    if (card.id !== qa.cardId || card.boardId !== qa.boardId || card.closed !== false ||
        ![qa.sourceListId, qa.qaListId].includes(card.listId) || card.entryActionId !== qa.entryActionId ||
        card.qaReturnId !== qa.qaReturnId || !card.comments.some(row => row.id === qa.qaReturnId) ||
        !Array.isArray(candidates) || candidates.length !== 1 || candidates[0].ID_Ticket !== qa.ticketId ||
        !Array.isArray(context.comments)) return unknown('alcance-matriz-no-verificado');
    const otherGuide = card.comments.some(row => {
      const body = row.text.replace(/^```text\s*/i, '');
      return /^\s*QA Manual\b/i.test(body) && !body.includes(managedMarker);
    });
    if (otherGuide) return unknown('guia-historica-pendiente-de-conciliar');
    if (!context.qa) {
      if (context.cardId !== qa.cardId || context.complete !== false || context.comments.length ||
          card.listId !== qa.sourceListId || card.comments.some(row => row.text.includes(`XSOFT-QA:${qa.cardId}:`)))
        return unknown('matriz-preexistente-o-incierta');
      if (card.pointsLabels?.some(points => points !== baseline.points)) return unknown('puntos-historicos-distintos');
      const intent = await readQaBaselineIntent(intentPath);
      if (intent && (intent.cardId !== qa.cardId || intent.entryActionId !== qa.entryActionId ||
          intent.commit !== commit || intent.deliveryKey !== deliveryKey || intent.planned !== planned))
        return unknown('intencion-matriz-distinta');
      if (intent && !(clock() >= intent.retryAt)) return unknown('creacion-matriz-enviada-sin-confirmacion');
      return { state: 'absent', stage: 'baseline', retry: Boolean(intent) };
    }
    const current = context.qa;
    if (!Number.isSafeInteger(current.id) || current.id <= 0 || current.cardId !== qa.cardId ||
        current.revision !== 0 || qaPlanFingerprint(current) !== planned ||
        context.comments.some(row => row.deliveryKey !== 'baseline' && row.deliveryKey !== deliveryKey))
      return unknown('matriz-preexistente-o-incierta');
    const rows = context.comments.filter(row => row.deliveryKey === 'baseline');
    if (rows.length !== 1 || rows[0].iteration !== 0) return unknown('matriz-preexistente-o-incierta');
    if (!verifiedBaseline(card, context, qaScope) || current.linkStatus !== 'VINCULADO') {
      if (context.comments.length !== 1 || context.artifacts?.some(row => row.trelloStatus !== 'SINCRONIZADO') ||
          card.listId !== qa.sourceListId || rows[0].trelloStatus === 'INCIERTO' ||
          !rows[0].content?.includes(`Referencia: XSOFT-QA:${qa.cardId}:BASE`))
        return unknown('matriz-preexistente-o-incierta');
      return { state: 'absent', stage: 'sync-baseline', qaId: current.id };
    }
    if (current.ticketId !== qa.ticketId) return unknown('vinculo-matriz-no-verificado');
    return { resolved: { ...qaScope, qaId: current.id, qaRevision: 0, priorIteration: 0,
      priorCommentId: null, qaPlanHash: planned } };
  }

  async function execute(step, apply = false) {
    try {
      let state = recover ? await inspectMatrix() : { resolved: qaScope };
      if (state.state === 'absent' && apply && step === 'applyQaComment') {
        if (!await authorizeStep('qa-baseline', qa.sourceListId)) return unknown('autoridad-matriz-no-verificada');
        try {
          if (state.stage === 'baseline') {
            await recordQaBaselineIntent(intentPath, { ...scope, deliveryKey, planned }, state.retry, clock());
            await provider.publishBaseline({ cardId: qa.cardId, baseline });
          } else await provider.sync(state.qaId);
        } catch { /* Reconcile the same matrix before advancing, even after a lost response. */ }
        state = await inspectMatrix();
      }
      if (!state.resolved) return step.endsWith('Move') ? unknown('falta-matriz-y-guia-verificadas') : state;
      const steps = createManagedQaSteps({ plan: state.resolved, deliveryKey, qaManual, scope, provider,
        authorize: (_, effect, listId) => authorizeStep(effect, listId) });
      const result = await steps[step]();
      if (result.state !== 'verified') return result;
      const { commentId, listId, index, moveId, iteration } = result;
      return { state: 'applied', receipt: { ...scope, commentId, deliveryKey, qaId: state.resolved.qaId,
        ...(listId ? { listId, position: index, ...(moveId && { moveId }) } : { iteration }) } };
    }
    catch { return unknown('alcance-o-autoridad-qa-no-verificados'); }
  }

  return {
    canPrepareQa: !recover || Boolean(baseline),
    observeQaComment: () => execute('observeQaComment'),
    applyQaComment: () => execute('applyQaComment', true),
    observeQaMove: () => execute('observeQaMove'),
    applyQaMove: () => execute('applyQaMove'),
  };
}
