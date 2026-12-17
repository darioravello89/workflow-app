import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';

const id = /^[0-9a-f]{24}$/;
const digestPattern = /^[0-9a-f]{64}$/;
const fileName = /^[a-z0-9][a-z0-9_-]{0,80}\.json$/;
const ticketNumber = /^[0-9]{4,9}$/;
const filePath = /^src\/[a-zA-Z0-9_. /-]+$|^test\/[a-zA-Z0-9_. /-]+$/;
const states = new Set(['RENOVADA', 'NO_RENOVADA', 'SIN_DATOS']);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const progress = (phase, reason, next, responsible) => ({ phase, reason, next, responsible });
const blocked = (reason, next, responsible = 'Ejecutor de Workflow App') => progress('blocked', reason, next, responsible);
const awaiting = reason => blocked(reason, 'Responder el pedido de evidencia en la tarjeta de Trello.', 'Operador del Backend');

function validFile(file) {
  return filePath.test(file?.path ?? '') && !file.path.split('/').includes('..') &&
    [' M', '??'].includes(file.change) && digestPattern.test(file.sha256 ?? '');
}

async function readJson(path, optional = false) {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > 64 * 1024 || await realpath(path) !== path)
      throw new Error('LIVE_BACKEND_EVIDENCE_FILE');
    return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    throw error;
  }
}

async function bindReceipt(path, value) {
  const existing = await readJson(path, true);
  if (existing) return digest(existing) === digest(value);
  // The sole Runner owns dispatch. A durable intent precedes the worker call.
  const file = await open(path, 'wx', 0o600);
  try { await file.writeFile(JSON.stringify(value)); await file.sync(); }
  finally { await file.close(); }
  return true;
}

function matchingRequest(card, plan) {
  return (card.backendEvidenceRequests ?? []).some(request => request.id === plan.requestId &&
    request.author === plan.requestAuthorId && request.ticket === plan.ticket && request.at === plan.requestAt &&
    request.entryActionId === plan.entryActionId && request.qaReturnId === plan.qaReturnId);
}

function validResponse(event, plan) {
  return event.requestId === plan.requestId && event.ticket === plan.ticket &&
    id.test(event.id ?? '') && id.test(event.author ?? '') && event.id !== plan.requestId &&
    validTime(event.at) && Date.parse(event.at) > Date.parse(plan.requestAt) &&
    states.has(event.presence) && /^(?:[1-5]\d\d|SIN_SOLICITUD|SIN_DATOS)$/.test(event.http ?? '') &&
    typeof event.evidence === 'string' && event.evidence.length > 0 && event.evidence.length <= 360;
}

function diagnosticState(result) {
  if (result.phase === 'diagnosed') return progress('diagnosed', result.reason ?? 'Se analizó la respuesta del Backend.',
    result.next ?? 'Revisar el diagnóstico y sus evidencias.', 'Desarrollo');
  return blocked(result.reason ?? 'La respuesta del Backend no alcanza para verificar el incidente.',
    result.next ?? 'Completar la evidencia indicando qué registro falta.', 'Operador del Backend');
}

function createResume({ plan, stateDir, worker, verifyAuthority }) {
  return {
    matches(job) {
      const awaiting = job.phase === 'uncertain' || job.phase === 'blocked' && job.receipt?.partial === true;
      return job.inLane && awaiting && job.card.cardId === plan.cardId &&
        job.card.entryActionId === plan.entryActionId && job.card.pendingQaCommentId === plan.qaReturnId &&
        job.card.branch === job.prepared?.branch && job.resource === job.prepared?.checkout &&
        job.prepared?.pin === plan.preparedPin && job.prepared?.jobId === plan.previousJobId;
    },
    async step(job, report) {
      if (!matchingRequest(job.card, plan)) return blocked('El pedido de evidencia vigente no se pudo verificar en Trello.',
        'Conciliar el comentario original antes de iniciar el diagnóstico.');
      const events = (job.card.backendEvidenceEvents ?? []).filter(event => validResponse(event, plan));
      const directory = join(stateDir, 'backend-evidence-runs', digest([job.id, plan.requestId]));
      const intentPath = join(directory, 'intent.json');
      const bound = await readJson(intentPath, true);
      const response = bound ? events.find(event => event.id === bound.responseId) :
        events.sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
      if (bound && !response) return blocked('La respuesta que inició el diagnóstico dejó de estar disponible.',
        'Conciliar el recibo de ese diagnóstico antes de procesar otra respuesta.');
      if (!response) return awaiting('Falta la correlación del operador del Backend para la prueba de PC 5.');
      const jobId = `backend-evidence:${job.id}:${plan.requestId}:${response.id}`;
      const forResponse = { jobId, responseId: response.id, responseSha256: digest(response), previousPin: plan.preparedPin };
      if (bound && (bound.jobId !== jobId || bound.responseSha256 !== forResponse.responseSha256 ||
        bound.previousPin !== plan.preparedPin)) return blocked('La respuesta cambió después de registrarse.',
        'Conciliar el diagnóstico iniciado con la respuesta original.');
      if (response.presence === 'SIN_DATOS' && response.http === 'SIN_DATOS')
        return awaiting('El operador informó que no tiene registros suficientes para correlacionar la prueba de PC 5.');
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (relative(stateDir, await realpath(directory)) !== relative(stateDir, directory))
        throw new Error('LIVE_BACKEND_EVIDENCE_FILE');
      const args = { jobId, card: job.card, previous: job.prepared, files: plan.files, response };
      const prepared = bound?.prepared ?? await worker.prepareBackendContinuation(args);
      const active = progress('diagnosing', 'Se recibió evidencia del Backend para PC 5.',
        'Correlacionar la respuesta con QA10 y conservar los cambios locales del intento anterior.', 'Ejecutor de Workflow App');
      if (bound) {
        const observed = await worker.inspect({ jobId, prepared });
        if (observed.state === 'applied') return diagnosticState(observed.result);
        if (observed.state === 'running') return active;
        if (observed.state !== 'absent') return blocked('El diagnóstico iniciado con la respuesta requiere conciliación.',
          'Verificar su proceso y recibo antes de repetir la consulta.');
      }
      if (!await verifyAuthority()) return blocked('La coordinación exclusiva no está verificada.',
        'Volver a comprobar el ejecutor antes de retomar.');
      if (!await bindReceipt(intentPath, { ...forResponse, prepared })) throw new Error('LIVE_BACKEND_EVIDENCE_CONFLICT');
      report(active);
      const result = await worker.runBackendContinuation({ ...args, prepared });
      if (!result?.receipt) return blocked('El diagnóstico iniciado con la respuesta requiere conciliación.',
        'Verificar su proceso y recibo antes de repetir la consulta.');
      return diagnosticState(result);
    },
  };
}

export async function loadBackendEvidenceResumes({ stateDir, names = [], worker, verifyAuthority }) {
  if (!Array.isArray(names) || names.length > 20 || new Set(names).size !== names.length ||
    names.some(name => typeof name !== 'string' || !fileName.test(name))) throw new Error('LIVE_BACKEND_EVIDENCE_CONFIG');
  if (!names.length) return [];
  const root = join(stateDir, 'backend-evidence-requests');
  if (await realpath(root) !== root) throw new Error('LIVE_BACKEND_EVIDENCE_CONFIG');
  const admissions = new Set();
  const result = [];
  for (const name of names) {
    const plan = await readJson(join(root, name));
    const admission = `${plan.cardId}:${plan.entryActionId}`;
    if (plan.schemaVersion !== 1 || ![plan.cardId, plan.entryActionId, plan.qaReturnId, plan.requestId, plan.requestAuthorId]
      .every(value => typeof value === 'string' && id.test(value)) || !ticketNumber.test(plan.ticket ?? '') ||
      !validTime(plan.requestAt) || !digestPattern.test(plan.preparedPin ?? '') ||
      !/^[a-f0-9]{32}$/.test(plan.previousJobId ?? '') || !Array.isArray(plan.files) || !plan.files.length ||
      plan.files.length > 32 || !plan.files.every(validFile) || new Set(plan.files.map(file => file.path)).size !== plan.files.length ||
      admissions.has(admission)) throw new Error('LIVE_BACKEND_EVIDENCE_CONFIG');
    admissions.add(admission);
    result.push(createResume({ plan, stateDir, worker, verifyAuthority }));
  }
  return result;
}
