import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

const api = 'https://backend.xsoft-sistemas.com/api';
const endpoint = `${api}/internal/workflow/questions`;
const trelloId = /^[0-9a-f]{24}$/;
const trelloLink = /^[A-Za-z0-9]{8}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const notFound = Symbol('verified question absence');

class ApprovalError extends Error {
  constructor(reason, next) {
    super(reason);
    this.next = next;
  }
}

function text(value, field, limit) {
  const normalized = typeof value === 'string' ? value.trim() : '';
  if (!normalized || normalized.length > limit || normalized.includes('\0'))
    throw new ApprovalError(`El campo ${field} de la propuesta está vacío o supera el límite de la bandeja.`,
      'Verificar la propuesta guardada antes de enviarla.');
  return normalized;
}

function questionFor(job, decision) {
  const { card, prepared, receipt } = job;
  const { proposal } = receipt ?? {};
  const { pin, ...identity } = prepared ?? {};
  const first = card?.kind === 'first-iteration';
  const qaDecision = !first && proposal?.qaDecision === true;
  const evidence = first ? card.requirement ?? card.qaEvidence : card?.qaEvidence;
  const preparedFilesSha256 = decision?.preparedFilesSha256;
  const preparedReview = preparedFilesSha256 !== undefined;
  if (!trelloId.test(card?.cardId ?? '') || !trelloId.test(card?.entryActionId ?? '') ||
      !trelloLink.test(card?.shortLink ?? '') ||
      (!first && (!(decision || qaDecision) || card.kind !== 'qa-correction' || !trelloId.test(card.pendingQaCommentId ?? '') ||
        prepared?.pendingQaCommentId !== card.pendingQaCommentId)) ||
      prepared?.readOnly !== first || prepared.cardId !== card.cardId || prepared.entryActionId !== card.entryActionId ||
      typeof card.branch !== 'string' || prepared.branch !== card.branch ||
      pin !== digest(identity) || receipt?.pin !== pin || evidence == null ||
      prepared.evidenceSha256 !== digest(evidence) || !Array.isArray(receipt.files) ||
      !uuid.test(receipt.sessionId ?? '') || (!decision && typeof proposal?.requiresVisualApproval !== 'boolean'))
    throw new ApprovalError('La propuesta guardada no coincide con el ingreso y la evidencia vigentes.',
      'Conciliar la propuesta con la tarjeta antes de enviarla a la bandeja.');
  if (preparedReview ? first || receipt.files.length === 0 || digest(receipt.files) !== preparedFilesSha256
    : receipt.files.length !== 0)
    throw new ApprovalError('Los archivos del correctivo no coinciden con la revisión guardada.',
      'Conciliar los archivos preparados antes de publicar la revisión.');
  if (preparedReview && (decision.images?.length !== 1 || decision.images[0]?.mimeType !== 'image/png'))
    throw new ApprovalError('Falta un prototipo verificado para el correctivo.',
      'Preparar y adjuntar el prototipo de la revisión.');
  if (!decision && (proposal.requiresVisualApproval || proposal.images?.length))
    throw new ApprovalError('Falta un prototipo verificado para publicar la propuesta.',
      'Preparar y adjuntar el prototipo de la revisión.');

  const kind = decision || qaDecision ? 'decision' : 'definition';
  const images = decision ? decision.images.map(({ name, mimeType, sha256, base64 }) =>
    ({ name: text(name, 'nombre de imagen', 100), mimeType, sha256, base64 })) : [];
  const dataChanges = text((decision ?? proposal).dataChanges, 'cambios de datos', 2000);
  // The server hashes the normalized object in this field order.
  const question = {
    key: `workflow-app:${kind}:${card.cardId}:${card.entryActionId}`,
    revision: decision?.revision ?? 1,
    kind,
    title: text(decision ? decision.title : card.name, 'título', 180),
    summary: text(decision ? decision.summary : receipt.approvalSummary ?? job.reason, 'resumen', 3000),
    flow: text((decision ?? proposal).flow, 'flujo', 2000),
    dataChanges: preparedReview ? text(`${dataChanges}\nHuella SHA-256 de los archivos preparados\n${preparedFilesSha256}`,
      'cambios de datos', 2000) : dataChanges,
    threadId: receipt.sessionId,
    cardUrl: `https://trello.com/c/${card.shortLink}`,
    images,
  };
  const ticket = String(card.ticket ?? '');
  const legacy = kind === 'definition' && /^[1-9][0-9]{0,8}$/.test(ticket)
    ? { ...question, key: `trello:${ticket}:initial-definition` } : null;
  return { question, legacy };
}

async function tokenFrom(envPath) {
  try {
    if (!isAbsolute(envPath ?? '')) throw new Error();
    const values = new Map();
    for (const row of (await readFile(envPath, 'utf8')).replace(/^\uFEFF/, '').split(/\r?\n/)) {
      const match = /^\s*(XSOFT_QA_API_BASE_URL|TICKETS_QA_MCP_SERVICE_TOKEN)\s*=\s*(.*?)\s*$/.exec(row);
      if (!match) continue;
      const [, key, raw] = match;
      if (values.has(key)) throw new Error();
      const value = /^(["'])(.*)\1$/.exec(raw)?.[2] ?? raw;
      values.set(key, value);
    }
    const configuredApi = values.get('XSOFT_QA_API_BASE_URL');
    const token = values.get('TICKETS_QA_MCP_SERVICE_TOKEN');
    if (![api, `${api}/`].includes(configuredApi) || !/^[A-Za-z0-9._~+\/=\-]{1,512}$/.test(token ?? ''))
      throw new Error();
    return token;
  } catch {
    throw new ApprovalError('La bandeja no tiene una credencial de servicio verificable.',
      'Verificar la configuración privada del servicio de aprobaciones.');
  }
}

async function envelope(response) {
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body ?? []) {
    length += chunk.byteLength;
    if (length > 64 * 1024) throw new Error();
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
}

function recordedScope(record, question) {
  return record && uuid.test(record.id ?? '') && record.key === question.key &&
    record.revision === question.revision && record.hash === digest(question) && record.threadId === question.threadId;
}

function verifiedState(remote, question, scope, recorded) {
  if (!recordedScope(remote, question) || remote.currentRevision !== question.revision ||
      (recorded && remote.id !== recorded.id) || remote.kind !== question.kind || remote.title !== question.title ||
      remote.cardUrl !== question.cardUrl)
    throw new ApprovalError('La bandeja tiene una revisión o consulta que no coincide con la propuesta guardada.',
      'Conciliar la revisión vigente en XPortal antes de reenviar.');

  const { id, key, revision, hash, threadId, state } = remote;
  const approval = { id, key, revision, hash, threadId, state };
  if (state === 'pending' && remote.answer == null && remote.answeredAt == null)
    return { phase: 'approval_pending', reason: null,
      next: 'Revisá y respondé la propuesta en XPortal → Área CTO → WORKFLOW.', approval };
  if (state === 'answered' && Number.isFinite(Date.parse(remote.answeredAt)) &&
      typeof remote.answer?.comment === 'string' && remote.answer.comment.length <= 2000) {
    if (remote.answer.decision === 'approve') {
      const confirmed = { ...approval, decision: 'approve', answeredAt: remote.answeredAt };
      return { phase: 'approval_approved', reason: null, next: 'La aprobación de esta revisión está registrada en XPortal.',
        approval: confirmed, approvedDefinition: { question, approval: confirmed, ...scope } };
    }
    if (remote.answer.decision === 'request_changes' && remote.answer.comment.trim())
      return { phase: 'approval_changes', reason: null, next: 'Revisar los cambios pedidos en XPortal.',
        approval: { ...approval, decision: 'request_changes', answeredAt: remote.answeredAt } };
  }
  throw new ApprovalError('El estado de la consulta en la bandeja no se pudo verificar.',
    'Revisar la consulta vigente en XPortal.');
}

export function createLiveApprovals({ envPath, verifyAuthority, fetchImpl = fetch, decisionPlans = [], loadDecisionPlans }) {
  let plansVerified = true;

  function admissionPlans(job) {
    return decisionPlans.filter(plan => plan.cardId === job.card?.cardId &&
      plan.entryActionId === job.card?.entryActionId);
  }

  function hasPreparedDecision(job) {
    return !plansVerified || admissionPlans(job).some(plan => plan.preparedFilesSha256 !== undefined);
  }

  function decisionFor(job) {
    const plans = admissionPlans(job).filter(plan => plan.preparedFilesSha256 !== undefined || plan.workerPin === job.prepared?.pin);
    if (plans.length > 1)
      throw new ApprovalError('Hay más de un plan de decisión para el mismo trabajo.',
        'Conciliar el plan de decisión antes de enviar la consulta.');
    const [plan] = plans;
    if (plan && plan.workerPin !== job.prepared?.pin)
      throw new ApprovalError('El correctivo actual no coincide con el alcance del prototipo guardado.',
        'Conciliar el trabajo preparado con el plan de decisión vigente.');
    return plan;
  }

  async function request(method, url, token, payload) {
    const response = await fetchImpl(url, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${token}`, accept: 'application/json',
        ...(payload ? { 'content-type': 'application/json' } : {}) },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
    });
    const data = await envelope(response);
    if (method === 'GET' && response.status === 404 && data?.success === false && data.error?.code === 'WORKFLOW_NOT_FOUND')
      return notFound;
    if (!response.ok || data?.success !== true || !data.data || typeof data.data !== 'object' || Array.isArray(data.data))
      throw new Error();
    return data.data;
  }

  async function read(token, question) {
    const query = new URLSearchParams({ key: question.key, revision: String(question.revision) });
    return request('GET', `${endpoint}/context?${query}`, token);
  }

  return {
    async refreshDecisionPlans() {
      if (!loadDecisionPlans) return;
      try {
        decisionPlans = await loadDecisionPlans();
        plansVerified = true;
      } catch {
        plansVerified = false;
      }
    },
    hasDecision(job) {
      return plansVerified &&
        admissionPlans(job).some(plan => plan.preparedFilesSha256 === undefined && plan.workerPin === job.prepared?.pin);
    },
    hasPreparedDecision,
    hasVerifiedPreparedApproval(job) {
      const recorded = job.receipt?.approval;
      if (!plansVerified || !hasPreparedDecision(job) || recorded?.state !== 'answered' || recorded.decision !== 'approve' ||
          !Number.isFinite(Date.parse(recorded.answeredAt))) return false;
      try {
        const { question } = questionFor(job, decisionFor(job));
        return Boolean(recordedScope(recorded, question));
      } catch {
        return false;
      }
    },
    async check(job) {
      try {
        if (!plansVerified)
          throw new ApprovalError('No se pudo verificar la configuración vigente de prototipos.',
            'Workflow App volverá a leer los planes de decisión antes de continuar.');
        const { question, legacy } = questionFor(job, decisionFor(job));
        const recorded = job.receipt.approval;
        const { evidenceSha256, branch } = job.prepared;
        const scope = { evidenceSha256, branch };
        const expected = legacy && recorded?.key === legacy.key ? legacy : question;
        const newRevision = expected.revision > 1 && recorded?.key === expected.key &&
          recorded.revision === expected.revision - 1 && recorded.state === 'answered' &&
          recorded.threadId === expected.threadId && uuid.test(recorded.id ?? '') && /^[0-9a-f]{64}$/.test(recorded.hash ?? '');
        if ((recorded != null && !recordedScope(recorded, expected) && !newRevision) ||
            (expected.revision > 1 && !recorded))
          throw new ApprovalError('La consulta registrada no coincide con el alcance de la propuesta.',
            'Conciliar el comprobante de aprobación antes de reenviar.');
        const token = await tokenFrom(envPath);
        let predecessor;
        if (newRevision) {
          predecessor = await read(token, { key: expected.key, revision: recorded.revision });
          if (predecessor === notFound || predecessor.id !== recorded.id || predecessor.key !== recorded.key ||
              predecessor.revision !== recorded.revision || predecessor.hash !== recorded.hash ||
              predecessor.threadId !== recorded.threadId || predecessor.kind !== expected.kind || predecessor.cardUrl !== expected.cardUrl ||
              predecessor.state !== 'answered' || predecessor.answer?.decision !== 'request_changes' ||
              typeof predecessor.answer.comment !== 'string' || !predecessor.answer.comment.trim() ||
              !Number.isFinite(Date.parse(predecessor.answeredAt)) ||
              ![recorded.revision, expected.revision].includes(predecessor.currentRevision))
            throw new ApprovalError('La revisión anterior no tiene un pedido de cambios verificable.',
              'Revisar la respuesta de la propuesta en XPortal.');
        }
        const current = await read(token, expected);
        if (current !== notFound) return verifiedState(current, expected, scope, newRevision ? null : recorded);
        if (recorded && (!newRevision || predecessor.currentRevision !== recorded.revision))
          throw new ApprovalError('La consulta ya registrada no se encontró al verificar la bandeja.',
            'Conciliar el comprobante original en XPortal.');
        if (legacy) {
          const earlier = await read(token, legacy);
          if (earlier !== notFound) return verifiedState(earlier, legacy, scope);
        }
        if (typeof verifyAuthority !== 'function' || !await verifyAuthority())
          throw new ApprovalError('Workflow App no pudo verificar permiso para enviar la propuesta.',
            'Verificar que el ejecutor actual tenga la coordinación exclusiva.');
        try { await request('POST', endpoint, token, question); }
        catch { /* The write may have committed. Only read-back establishes what happened. */ }
        const reread = await read(token, question);
        if (reread === notFound) throw new Error();
        return verifiedState(reread, question, scope);
      } catch (error) {
        return error instanceof ApprovalError
          ? { phase: 'approval_blocked', reason: error.message, next: error.next }
          : { phase: 'approval_blocked', reason: 'No se pudo verificar la propuesta en la bandeja móvil.',
            next: 'Workflow App volverá a comprobar la misma revisión.' };
      }
    },
  };
}
