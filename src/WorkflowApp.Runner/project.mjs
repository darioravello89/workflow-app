import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import { projectLtsClosure } from './closure.mjs';

const questionPath = /^local-coordinator\/questions\/[a-f0-9]{64}\.json$/;
const externalPath = /^external-receipts\/[a-zA-Z0-9_. -]+\.json$/;
const string = value => typeof value === 'string' && value.length > 0 ? value : undefined;
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const rows = value => Array.isArray(value) ? value : Object.values(object(value));
const digest = value => createHash('sha256').update(value).digest('hex');
const sha256 = value => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
const order = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const select = (value, ...keys) => Object.fromEntries(keys.flatMap(key => {
  const field = value?.[key];
  return ['number', 'boolean', 'string'].includes(typeof field) ? [[key, field]] : [];
}));

function normalizedPath(value) {
  return string(value) && win32.isAbsolute(value) ? win32.normalize(value).toLowerCase() : null;
}

function claimKey(parts) {
  return parts.every(string) ? parts.join(':') : null;
}

function stable(data) {
  if (Array.isArray(data)) return '[' + data.map(stable).join(',') + ']';
  if (data && typeof data === 'object') return '{' + Object.keys(data).sort(order)
    .map(key => JSON.stringify(key) + ':' + stable(data[key])).join(',') + '}';
  return JSON.stringify(data);
}

function collector() {
  const claims = new Map();
  return {
    claims,
    add(kind, key, state, details) {
      if (!string(key)) return;
      const id = JSON.stringify([kind, key]);
      const claim = { kind, key, state, details };
      const previous = claims.get(id) ?? [];
      if (!previous.some(item => stable(item) === stable(claim))) previous.push(claim);
      claims.set(id, previous);
    }
  };
}

function artifactIdentity(item) {
  return select(item, 'repoId', 'artifactId', 'branch', 'commit', 'sha256', 'sizeBytes', 'outsideCheckout',
    'verified', 'checkoutRequiredForPublication', 'receipt');
}

function collectCheckpoint(checkpoint) {
  const output = collector();
  const monitor = object(checkpoint.lastDirectMonitor);
  const delivery = object(monitor.deliveryCycle);
  const recent = [delivery.active, delivery.lastCompletedCycle, monitor.lastCompletedCycle,
    ...rows(monitor.completedDeliveryCycles)];
  for (const cycle of recent.filter(item => string(item?.id))) {
    const details = select(cycle, 'phase', 'openedAt', 'completedAt', 'qaReleasedAt', 'checkoutReleased', 'developmentCheckoutReleased');
    details.cards = rows(cycle.cardIds).filter(string).sort(order);
    details.qaReturnKeys = rows(cycle.qaReturnKeys).filter(string).sort(order);
    details.targets = rows(cycle.targets).map(artifactIdentity).sort((a, b) => order(stable(a), stable(b)));
    output.add('cycle', cycle.id, 'candidate', details);
    for (const item of rows(cycle.receipts)) {
      const key = claimKey([cycle.id, item?.cardId]);
      const qa = select(item, 'cardId', 'receipt', 'qaVerified', 'deliveryVerified');
      output.add('qa-comment', key, item?.deliveryVerified === true ? 'candidate' : 'uncertain', qa);
      output.add('qa-lane', key, item?.qaVerified === true ? 'candidate' : 'uncertain', qa);
    }
    for (const item of [...rows(cycle.sealedArtifacts), ...rows(cycle.sealedInstallerArtifacts)]) {
      const key = claimKey([cycle.id, item?.repoId, item?.artifactId, item?.branch, item?.commit]);
      output.add('artifact', key, item?.verified === true && sha256(item.sha256) && item.sizeBytes > 0
        ? 'candidate' : 'uncertain', artifactIdentity(item));
    }
    for (const item of rows(cycle.installerReceipts)) {
      const identity = claimKey([cycle.id, item?.repoId ?? 'installer', item?.artifactId,
        item?.branch ?? 'branch-unknown', item?.commit ?? 'commit-unknown']);
      if (!identity) continue;
      for (const destination of ['drive', 'ftps']) {
        const verified = item[destination + 'Verified'] === true && sha256(item.sha256);
        output.add('publication', `${identity}:${destination}`, verified ? 'candidate' : 'uncertain',
          { ...artifactIdentity(item), destination });
      }
    }
  }

  for (const item of rows(delivery.queue)) {
    output.add('queue', item?.id, 'candidate', select(item, 'threadId', 'eligible', 'humanPaused', 'queuedAt', 'reason'));
  }
  for (const [cardId, item] of Object.entries(object(checkpoint.pendingCardAdmissions))) {
    output.add('admission', cardId, 'candidate', select(item, 'ticket', 'cardId', 'state', 'threadId', 'branch', 'batchId',
      'priorBatchId', 'requirementHash', 'planHash', 'scanHash', 'recordedAtUtc', 'receipt', 'qaReturnReceipt'));
  }
  for (const [key, item] of Object.entries(object(checkpoint.pendingLocalPreparations))) {
    output.add('preparation', key, 'candidate', select(item, 'cardId', 'ticket', 'status', 'receipt'));
  }
  for (const item of rows(monitor.pendingQaReturns)) {
    output.add('qa-return', claimKey([item?.cardId, item?.commentId]), 'candidate',
      select(item, 'cardId', 'commentId', 'commentAtUtc', 'lastEditedAtUtc', 'status', 'observedList', 'threadId', 'receipt'));
  }
  for (const [cardId, link] of Object.entries(object(checkpoint.cardThreadLinks))) {
    const delivered = link?.latestQaDelivery;
    if (delivered) {
      output.add('qa-delivery-link', cardId, 'candidate', select(delivered, 'cycleId', 'branch', 'commit', 'iteration',
        'qaId', 'deliveryKey', 'closureReceipt', 'receipt', 'qaReceipt', 'commentId', 'listId', 'verifiedAt',
        'sha256', 'driveReceipt', 'ftpsReceipt'));
    }
    for (const row of rows(link)) {
      if (!row?.questionId || !Number.isSafeInteger(row.revision)) continue;
      output.add('approval-link', claimKey([cardId, row.questionId, String(row.revision)]), 'candidate',
        select(row, 'key', 'questionId', 'phase', 'revision', 'hash', 'threadId', 'receipt', 'publishedAt'));
    }
  }
  const owner = monitor.activeJavaCheckoutOwner;
  if (owner && (owner.cycleId || owner.branch)) {
    const key = claimKey([owner.cycleId ?? 'cycle-unknown', owner.cardId ?? 'scope-unknown', owner.branch ?? 'branch-unknown']);
    const details = select(owner, 'owner', 'phase', 'cycleId', 'cardId', 'branch', 'commit', 'repoRoot', 'developmentRoot', 'buildPrepareReceipt',
      'exclusivePublication', 'sourceReserved', 'buildCheckoutReserved', 'closureReceipt');
    details.process = select(owner.nativeValidation, 'pid', 'startedAt', 'completed', 'completedAt', 'exitCode', 'exitReceipt');
    const ownsResources = owner.sourceReserved === true || owner.buildCheckoutReserved === true;
    output.add('reservation', key, ownsResources ? 'reserved' :
      owner.sourceReserved === false && owner.buildCheckoutReserved === false ? 'released-local' : 'uncertain', details);
  }
  const shutdown = monitor.oneShotShutdown;
  if (shutdown) {
    output.add('shutdown-legacy', shutdown.requestId ?? 'last-request', 'legacy-intent',
      select(shutdown, 'requestId', 'phase', 'requestedAt', 'authorizedByHuman', 'consumed', 'executeNow', 'oneShot', 'receipt'));
  }
  return output.claims;
}

function reconcileClaims(primary, mirror) {
  return [...new Set([...primary.keys(), ...mirror.keys()])].map(id => {
    const left = primary.get(id) ?? [];
    const right = mirror.get(id) ?? [];
    if (left.length === 1 && right.length === 1 && stable(left[0]) === stable(right[0]))
      return left[0];
    const { kind, key } = left[0] ?? right[0];
    return { kind, key, state: 'conflict', details: { primary: left, mirror: right } };
  });
}

function projectQuestion(file, receipt) {
  const question = receipt.question;
  const result = receipt.result;
  const validRevision = string(question?.key) && Number.isSafeInteger(question.revision) && question.revision > 0;
  const key = validRevision ? `${question.key}:${question.revision}` : file;
  const identity = validRevision && string(question.threadId) && sha256(receipt.hash) &&
    digest(JSON.stringify(question)) === receipt.hash && file.endsWith(`/${digest(key)}.json`);
  const current = identity && result?.id && result.id === receipt.id && result.hash === receipt.hash &&
    result.key === question.key && result.threadId === question.threadId && result.revision === question.revision;
  const answered = current && result.currentRevision === question.revision && result.state === 'answered' &&
    ['approve', 'request_changes'].includes(result.answer?.decision) && typeof result.answer?.comment === 'string' &&
    Number.isFinite(Date.parse(result.answeredAt));
  let state = 'uncertain';
  if (identity && receipt.phase === 'superseded') state = 'superseded-local';
  if (current && receipt.phase === 'published' && result.currentRevision === question.revision && result.state === 'pending')
    state = 'pending-local';
  if (answered && ['consumed', 'answered'].includes(receipt.phase)) state = receipt.phase + '-local';

  return { kind: 'approval', key, state, details: {
    ...select(receipt, 'phase', 'id', 'hash', 'publishedAt'),
    ...select(question, 'revision', 'threadId', 'cardUrl'),
    receipt: file, providerReadback: 'required', currentRevision: result?.currentRevision, answeredAt: result?.answeredAt,
    decision: answered ? result.answer.decision : undefined
  } };
}

async function projectSqlite(path) {
  // The immutable option is exclusively for the sealed backup, never for the live WAL database.
  const { DatabaseSync } = await import('node:sqlite');
  const url = pathToFileURL(path);
  url.searchParams.set('immutable', '1');
  const database = new DatabaseSync(url, { readOnly: true });
  try {
    database.exec('PRAGMA query_only=ON');
    const operations = database.prepare(
      'SELECT key, batch_id, type, status, updated_at FROM operations ORDER BY key').all();
    const cursors = database.prepare('SELECT name, value FROM cursors ORDER BY name').all();
    return [
      ...operations.map(row => ({ kind: 'historical-operation', key: row.key,
        state: row.status === 'done' ? 'legacy-history' : 'legacy-uncertain',
        details: { ...select(row, 'batch_id', 'type', 'status', 'updated_at'), source: 'workflow.sqlite' } })),
      ...cursors.map(row => ({ kind: 'historical-cursor', key: row.name, state: 'legacy-history',
        details: { value: row.value, source: 'workflow.sqlite' } }))
    ];
  } finally {
    database.close();
  }
}

export async function projectCapture(capture) {
  const files = new Map(capture.files.map(file => [file.name, file]));
  const path = name => join(capture.directory, ...name.split('/'));
  const read = async name => {
    const entry = files.get(name);
    if (!entry) throw new Error('Falta un archivo requerido de la captura.');
    const data = await readFile(path(name));
    if (entry.bytes !== data.length || entry.sha256 !== digest(data))
      throw new Error('El archivo capturado difiere de su manifiesto.');
    return data;
  };
  const json = async name => object(JSON.parse((await read(name)).toString('utf8').replace(/^\uFEFF/, '')));
  const [primary, mirror, supervisor] = await Promise.all([
    json('setup-state.json'), json('branch-patches/integration-checkpoint.json'), json('local-coordinator/state.json')
  ]);
  const records = reconcileClaims(collectCheckpoint(primary), collectCheckpoint(mirror));
  const blockers = [];
  const block = (code, message) => blockers.push({ code, message });

  const closureAliases = [primary, mirror].map(checkpoint => checkpoint.lastDirectMonitor)
    .filter(monitor => monitor?.lastCompletedCycle?.id && monitor?.deliveryCycle?.lastCompletedCycle?.id)
    .some(monitor => monitor.lastCompletedCycle.id !== monitor.deliveryCycle.lastCompletedCycle.id);
  if (closureAliases) block('closure-aliases-differ', 'Hay dos referencias de última tanda cerrada. Se conservan ambas y hace falta conciliarlas.');
  if (records.some(record => record.state === 'conflict'))
    block('checkpoint-conflicts', 'Los checkpoints difieren en uno o más registros de la captura.');

  const explicitReceipts = new Map([...files].filter(([name, file]) => externalPath.test(name) && normalizedPath(file.source))
    .map(([name, file]) => [normalizedPath(file.source), name]));
  const readExplicit = async reference => {
    const filename = explicitReceipts.get(normalizedPath(reference));
    return filename ? json(filename) : undefined;
  };
  let externalScopeConflict = false;
  const deliveryProofs = [];
  for (const record of records) {
    if (record.state === 'conflict') continue;
    const reference = record.details.closureReceipt ?? record.details.receipt;
    const captured = explicitReceipts.get(normalizedPath(reference));
    if (!captured) continue;
    record.details.capturedReceipt = captured;
    if (record.kind === 'reservation' && record.state === 'released-local' && record.details.closureReceipt) {
      const receipt = await json(captured);
      deliveryProofs.push(...await projectLtsClosure(record.details, receipt, readExplicit));
    }
    if (record.kind === 'qa-delivery-link' && record.details.closureReceipt) {
      const receipt = await json(captured);
      const scopeMatches = receipt.cardId === record.key && receipt.commit === record.details.commit &&
        (!record.details.branch || receipt.branch === record.details.branch);
      if (!scopeMatches) {
        record.details.closureEvidence = select(receipt, 'cardId', 'branch', 'commit', 'phase', 'verifiedAt');
        record.state = 'conflict';
        externalScopeConflict = true;
      }
    }
  }
  records.push(...deliveryProofs);
  if (deliveryProofs.some(record => record.state === 'uncertain'))
    block('delivery-proof-incomplete', 'Algún efecto del cierre LTS requiere verificación de su comprobante individual.');
  if (externalScopeConflict)
    block('receipt-scope-conflict', 'Hay recibos de cierre que corresponden a otro SHA, rama o tarjeta que su referencia en el checkpoint.');
  const questionFiles = [...files.keys()].filter(name => questionPath.test(name)).sort(order);
  const questionReceipts = new Map();
  for (const name of questionFiles) {
    try {
      const approval = projectQuestion(name, await json(name));
      if (approval.details.id) questionReceipts.set(approval.details.id, approval);
      records.push(approval);
    }
    catch { records.push({ kind: 'approval', key: name, state: 'uncertain', details: { receipt: name, providerReadback: 'required' } }); }
  }
  for (const link of records.filter(record => record.kind === 'approval-link' && record.state !== 'conflict')) {
    const approval = questionReceipts.get(link.details.questionId);
    if (approval && approval.key === `${link.details.key}:${link.details.revision}` &&
      approval.details.hash === link.details.hash && approval.details.threadId === link.details.threadId) {
      link.details.localReceiptState = approval.state;
      link.details.capturedReceipt = approval.details.receipt;
    } else {
      link.state = 'uncertain';
    }
  }
  if (questionFiles.length > 0)
    block('approval-provider-readback', 'Releer el ID, la revisión vigente y el hash de las aprobaciones que afecten operaciones pendientes.');

  if (files.has('workflow.sqlite')) {
    try {
      await read('workflow.sqlite');
      records.push(...await projectSqlite(path('workflow.sqlite')));
    } catch { block('historical-journal-unreadable', 'No se pudo verificar el diario SQLite capturado.'); }
  } else block('historical-journal-missing', 'La captura no incluye el diario SQLite histórico.');
  if (records.some(record => record.state === 'legacy-uncertain'))
    block('historical-journal-uncertain', 'El diario histórico conserva operaciones inciertas o en espera. No hay autorización de reanudarlas.');

  const pauseFile = 'local-coordinator/pause.json';
  const pause = files.has(pauseFile) ? await json(pauseFile) : {};
  const worker = supervisor.worker;
  const activity = supervisor.observed;
  records.push({ kind: 'supervisor', key: 'legacy', state: 'observed',
    details: { ...select(supervisor, 'supervisorPid', 'heartbeatAt', 'lastScanAt', 'nativeThreadStatus', 'nativeDispatchUncertain'),
      worker: select(worker, 'phase', 'key', 'startedAt', 'finishedAt', 'pid', 'nativeReceipt'),
      ...select(activity, 'stageRunning', 'threadBusy', 'workerRunning', 'observeOnly'),
      pauseFilePresent: files.has(pauseFile), paused: pause.paused === true || activity?.paused === true } });
  if (activity?.threadBusy || activity?.stageRunning || activity?.workerRunning || supervisor.nativeDispatchUncertain ||
    ['starting', 'running'].includes(worker?.phase) || supervisor.nativeThreadStatus === 'active')
    block('legacy-worker-activity', 'El supervisor observa trabajo o un despacho sin conciliar. No se puede transferir la ejecución.');
  if ([primary, mirror].some(checkpoint => string(checkpoint.lastDirectMonitor?.deliveryCycle?.active?.id)))
    block('legacy-active-cycle', 'Hay una tanda que todavía figura activa en los checkpoints del coordinador.');
  if (records.some(record => record.state === 'reserved' || (record.kind === 'reservation' && record.state === 'conflict')))
    block('legacy-reservations', 'Hay reservas activas o en conflicto que requieren coordinación manual.');
  if (records.some(record => ['qa-comment', 'qa-lane', 'publication', 'qa-delivery-link'].includes(record.kind)))
    block('effect-provider-readback', 'Verificar por separado el comentario, el movimiento a QA y cada destino de publicación que afecte el corte.');

  let liveLaneKnown = false;
  let cardsInLane = null;
  const observationFile = 'trello/observations.json';
  if (files.has(observationFile)) {
    const observed = await json(observationFile);
    const snapshot = observed.snapshot;
    const age = Date.parse(capture.capturedAt) - Date.parse(snapshot?.lastVerifiedAt);
    liveLaneKnown = observed.version === 1 && snapshot?.baselineRead === true && !snapshot.warning &&
      rows(snapshot.pendingEntries).length === 0 && Array.isArray(snapshot.cards) && age >= 0 && age <= 180_000 &&
      !snapshot.cards.some(card => card?.isInLane && card?.isStale);
    if (liveLaneKnown) {
      const liveCards = snapshot.cards.filter(card => card?.isInLane === true);
      const liveIds = new Set(liveCards.map(card => card.cardId).filter(string));
      cardsInLane = liveIds.size;
      for (const card of liveCards) {
        const key = claimKey([card.cardId, card.admissionId]);
        if (key) records.push({ kind: 'trello-admission', key, state: 'candidate',
          details: select(card, 'cardId', 'admissionId', 'enteredAt', 'kind', 'phase', 'verifiedAt') });
      }
      const absent = records.filter(record => record.kind === 'queue' && !liveIds.has(record.key));
      for (const card of absent) records.push({ kind: 'legacy-lane-check', key: card.key, state: 'uncertain',
        details: { latestReadAt: snapshot.lastVerifiedAt, providerReadback: 'required' } });
      if (absent.length > 0) block('legacy-queue-outside-lane', 'Hay tarjetas en cola que ya no figuran en la última lectura de Desarrollo.');
    }
  }
  if (!liveLaneKnown)
    block('trello-baseline-not-current', 'La captura carece de una lectura íntegra y reciente de la columna de Trello.');

  const shutdownPath = 'windows-shutdown/request.json';
  if (files.has(shutdownPath)) {
    const request = await json(shutdownPath);
    const status = files.has('windows-shutdown/status.json') ? await json('windows-shutdown/status.json') : {};
    const attempt = files.has('windows-shutdown/attempt.json') ? await json('windows-shutdown/attempt.json') : {};
    records.push({ kind: 'shutdown-watcher', key: string(request.id) ?? 'current-request', state: 'legacy-intent',
      details: { ...select(request, 'id', 'requestedAt', 'firstEmptyAt'), status: select(status, 'state', 'checkedAt', 'activeCycle'),
        attempt: select(attempt, 'id', 'requestId', 'phase', 'state', 'attemptedAt') } });
    block('independent-shutdown-request', 'La captura conserva una solicitud del watcher de Windows. Se verifica por su propia identidad.');
  }
  records.sort((left, right) => order(left.kind, right.kind) || order(left.key, right.key));
  const counts = Object.fromEntries([...new Set(records.map(record => record.kind))].sort(order)
    .map(kind => [kind, records.filter(record => record.kind === kind).length]));
  return { records, blockers, summary: { records: records.length, liveLaneKnown, cardsInLane,
    recordedDeliveryEffects: deliveryProofs.filter(record => record.state === 'verified-local').length,
    conflicts: records.filter(record => record.state === 'conflict').length,
    uncertain: records.filter(record => ['uncertain', 'legacy-uncertain'].includes(record.state)).length, counts } };
}
