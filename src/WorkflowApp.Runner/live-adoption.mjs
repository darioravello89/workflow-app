import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const trelloId = /^[a-f0-9]{24}$/;
const commitId = /^[a-f0-9]{40}$/;
const sha256 = /^[a-f0-9]{64}$/;
const sessionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const maxCheckpoint = 64 * 1024 * 1024;
const maxRollout = 128 * 1024 * 1024;
const privatePath = path => typeof path === 'string' && isAbsolute(path) &&
  !/^[\\/]{2}|[\r\n\0]/.test(path);
const digest = data => createHash('sha256').update(data).digest('hex');
const samePath = (left, right) => relative(left, right) === '';

async function readPrivateFile(path, maxBytes) {
  if (!privatePath(path)) throw new Error('Se requiere una ruta local absoluta.');
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes ||
      !samePath(await realpath(path), resolve(path))) throw new Error('El archivo no es local o no es regular.');
  const bytes = await readFile(path);
  if (bytes.length !== stat.size) throw new Error('El archivo cambió durante la lectura.');
  return bytes;
}

const json = bytes => JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));

async function capturedJson(capture, name) {
  const matches = capture.files.filter(file => file.name === name);
  if (matches.length !== 1) throw new Error('Falta un archivo único en el manifiesto de migración.');
  const entry = matches[0];
  const data = await readPrivateFile(join(capture.directory, ...name.split('/')), maxCheckpoint);
  if (data.length !== entry.bytes || digest(data) !== entry.sha256)
    throw new Error('El archivo de migración difiere de su manifiesto.');
  return json(data);
}

function stateFor(checkpoint, { cardId, entryActionId, qaCommentId }) {
  const monitor = checkpoint.lastDirectMonitor;
  const intake = monitor?.intakeOutcomes?.[cardId];
  const link = checkpoint.cardThreadLinks?.[cardId];
  const assignment = link?.intakeAssignment;
  if (intake?.cardId !== cardId || link?.cardId !== cardId || link.hostId !== 'local' ||
      intake.entryActionId !== entryActionId || intake.status !== 'recorded' ||
      !sessionId.test(intake.assignmentId ?? '') || !sessionId.test(link.threadId ?? '') ||
      !sha256.test(intake.intakeFingerprint ?? '') || intake.phase !== 'diagnosing_qa' ||
      assignment?.entryActionId !== entryActionId || assignment.assignmentId !== intake.assignmentId ||
      assignment.intakeFingerprint !== intake.intakeFingerprint)
    throw new Error('Los checkpoints no acreditan la identidad de esa asignación de QA.');

  const diagnosis = Object.values(link).filter(value =>
    value?.commentId === qaCommentId && commitId.test(value.commit ?? ''));
  const branch = link.routing?.targetBranch;
  const checkout = link.coordinatorNext?.developmentRoot;
  if (diagnosis.length !== 1 || !branch || !privatePath(checkout) ||
      link.coordinatorNext?.commit !== diagnosis[0].commit)
    throw new Error('Los checkpoints no acreditan la devolución y el checkout de esa asignación.');

  const approvalHistory = Object.values(link).filter(value => value?.questionId && Number.isSafeInteger(value.revision))
    .map(({ questionId, revision, hash, state, phase }) =>
      ({ questionId, revision, hash, state: state ?? phase ?? null, authority: 'historical' }))
    .sort((left, right) => left.questionId.localeCompare(right.questionId) || left.revision - right.revision);
  const approvals = [...new Map(approvalHistory.map(row => [JSON.stringify(row), row])).values()];
  const owner = monitor.activeJavaCheckoutOwner;
  const reservation = owner?.cardId === cardId || (Array.isArray(owner?.cardIds) && owner.cardIds.includes(cardId))
    ? { owner: owner.owner, branch: owner.branch, commit: owner.commit, phase: owner.phase,
      sourceReserved: owner.sourceReserved === true, buildCheckoutReserved: owner.buildCheckoutReserved === true }
    : null;
  return { cardId, entryActionId, qaCommentId, assignmentId: intake.assignmentId, threadId: link.threadId,
    intakeFingerprint: intake.intakeFingerprint, phase: intake.phase, branch, checkout: resolve(checkout),
    baselineCommit: diagnosis[0].commit, approvals, reservation };
}

function matchesRetirement(supervisor, receipt) {
  return receipt?.taskState === 'Disabled' && receipt.processAlive === false &&
    Number.isSafeInteger(supervisor.supervisorPid) && receipt.supervisorPid === supervisor.supervisorPid &&
    ['idle', 'notLoaded'].includes(receipt.threadState) && sessionId.test(receipt.threadId ?? '') &&
    sessionId.test(receipt.lastTurnId ?? '') && ['completed', 'interrupted', 'failed'].includes(receipt.lastTurnStatus) &&
    Number.isFinite(Date.parse(supervisor.heartbeatAt)) && Date.parse(receipt.checkedAt) >= Date.parse(supervisor.heartbeatAt);
}

export async function projectLiveAdoption(capture, { cardId, entryActionId, qaCommentId, turnId,
  rolloutPath, handoffPath, canonicalHandoffPath, canonicalHandoffDirectory, checkout, legacyStop }) {
  if (![cardId, entryActionId, qaCommentId].every(key => trelloId.test(key ?? '')) ||
      !sessionId.test(capture?.id ?? '') || !sessionId.test(turnId ?? '') || !privatePath(rolloutPath) ||
      (handoffPath !== undefined && !privatePath(handoffPath)) ||
      (canonicalHandoffPath !== undefined && !privatePath(canonicalHandoffPath)) ||
      (canonicalHandoffDirectory !== undefined && !privatePath(canonicalHandoffDirectory)) ||
      (checkout !== undefined && !privatePath(checkout))) throw new Error('El alcance de adopción no es válido.');
  const [primary, mirror, supervisor] = await Promise.all([
    capturedJson(capture, 'setup-state.json'),
    capturedJson(capture, 'branch-patches/integration-checkpoint.json'),
    capturedJson(capture, 'local-coordinator/state.json'),
  ]);
  const retirementVerified = matchesRetirement(supervisor, legacyStop);
  if (supervisor.nativeDispatchUncertain || supervisor.observed?.workerRunning || supervisor.observed?.stageRunning ||
      (supervisor.observed?.threadBusy && !retirementVerified) ||
      ['starting', 'running', 'uncertain'].includes(supervisor.worker?.phase))
    throw new Error('Hay una ejecución del coordinador anterior pendiente de conciliar.');
  const scope = { cardId, entryActionId, qaCommentId };
  const left = stateFor(primary, scope);
  const right = stateFor(mirror, scope);
  if (JSON.stringify(left) !== JSON.stringify(right) || (checkout && !samePath(left.checkout, resolve(checkout))))
    throw new Error('Los checkpoints difieren para esta asignación.');
  return { schemaVersion: 1, captureId: capture.id, ...left, turnId, rolloutPath: resolve(rolloutPath),
    ...(retirementVerified ? { retiredLegacyThread: { threadId: legacyStop.threadId, turnId: legacyStop.lastTurnId,
      state: legacyStop.lastTurnStatus, checkedAt: legacyStop.checkedAt } } : {}),
    ...(handoffPath ? { handoffPath: resolve(handoffPath) } : {}),
    ...(canonicalHandoffPath ? { canonicalHandoffPath: resolve(canonicalHandoffPath) } : {}),
    ...(canonicalHandoffDirectory ? { canonicalHandoffDirectory: resolve(canonicalHandoffDirectory) } : {}) };
}

async function readTurn(record) {
  const path = record.rolloutPath;
  if (!privatePath(path)) throw new Error('Falta la ruta del turno registrado.');
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size <= 0 || stat.size > maxRollout ||
      !samePath(await realpath(path), resolve(path))) throw new Error('No se pudo leer el turno registrado.');
  const rows = createInterface({ input: createReadStream(path, { end: stat.size - 1 }), crlfDelay: Infinity });
  let first = true;
  let status;
  for await (const line of rows) {
    let event;
    try { event = json(Buffer.from(line)); }
    catch { if (first) throw new Error('La sesión no se pudo verificar.'); else continue; }
    if (first) {
      first = false;
      if (event.type !== 'session_meta' || event.payload?.id !== record.threadId)
        throw new Error('La sesión no corresponde al chat adoptado.');
    }
    if (event.type !== 'event_msg' || event.payload?.turn_id !== record.turnId) continue;
    switch (event.payload.type) {
      case 'task_started': status = 'inProgress'; break;
      case 'task_complete': status = 'completed'; break;
      case 'task_failed': status = 'failed'; break;
      case 'turn_aborted': status = 'interrupted'; break;
    }
  }
  return status;
}

function threadTurn(record, thread) {
  if (thread?.thread?.id !== record.threadId || thread.thread.hostId !== 'local') return undefined;
  const exact = thread.turns?.filter(turn => turn.id === record.turnId);
  if (exact?.length !== 1) return undefined;
  return exact[0].status;
}

async function inspectGit(record, commit, base = record.baselineCommit, validatedFiles) {
  const git = async (...args) => (
    await execute('git', ['--no-optional-locks', '-C', record.checkout, ...args], { windowsHide: true })
  ).stdout.trim();
  const [root, branch, head, status] = await Promise.all([
    git('rev-parse', '--show-toplevel'), git('branch', '--show-current'),
    git('rev-parse', 'HEAD'), git('status', '--porcelain', '--untracked-files=normal'),
  ]);
  let descendant = false;
  if (head === commit && head !== base) {
    try {
      await git('merge-base', '--is-ancestor', record.baselineCommit, base);
      await git('merge-base', '--is-ancestor', base, head);
      descendant = true;
    }
    catch (error) { if (error.code !== 1) throw error; }
  }
  const clean = status === '';
  if (validatedFiles && clean && descendant) {
    const changed = (await git('diff', '--name-only', '-z', base, head)).split('\0').filter(Boolean).sort();
    const expected = validatedFiles.map(file => file.path).sort();
    if (JSON.stringify(changed) !== JSON.stringify(expected))
      throw new Error('El commit contiene cambios que no están en el recibo de validación.');
    for (const file of validatedFiles) {
      const bytes = await readPrivateFile(join(record.checkout, ...file.path.split('/')), maxCheckpoint);
      if (bytes.length !== file.sizeBytes || digest(bytes) !== file.sha256)
        throw new Error('El checkout no coincide con los archivos que se validaron.');
    }
  }
  return { root, branch, head, clean, descendant };
}

async function canonicalHandoffFile(record) {
  if (record.canonicalHandoffPath) return record.canonicalHandoffPath;
  const directory = record.canonicalHandoffDirectory;
  if (!privatePath(directory) || !samePath(await realpath(directory), resolve(directory)))
    throw new Error('No se pudo verificar el directorio del handoff canónico.');
  const candidates = (await readdir(directory, { withFileTypes: true }))
    .filter(entry => entry.isFile() && /^handoff(?:-[a-z0-9_-]+)?\.json$/i.test(entry.name));
  if (!candidates.length) return null;
  if (candidates.length !== 1) throw new Error('Hay más de un handoff canónico para conciliar.');
  return join(directory, candidates[0].name);
}

async function readCanonicalHandoff(record, file) {
  const received = json(await readPrivateFile(file, 256 * 1024));
  const handoff = received.kind === 'canonical-card-focal-handoff' ? received :
    await readWorkflowHandoff(record, dirname(file), received);
  const test = handoff.validation?.junit;
  if (
      handoff.cardId !== record.cardId || handoff.admissionId !== record.entryActionId ||
      handoff.assignmentId !== record.assignmentId || handoff.ownerChat !== record.threadId ||
      handoff.qaCommentId !== record.qaCommentId || handoff.branch !== record.branch ||
      !privatePath(handoff.checkout) || !samePath(handoff.checkout, record.checkout) ||
      !commitId.test(handoff.base ?? '') || !commitId.test(handoff.commit ?? '') ||
      handoff.commit === handoff.base ||
      test?.passed !== true || !Number.isSafeInteger(test.count) || test.count <= 0 ||
      !/^[a-z0-9_.-]{1,80}\.log$/i.test(test.log ?? '') || basename(test.log) !== test.log ||
      !sha256.test(test.sha256 ?? '')) throw new Error('La entrega focal no corresponde a la asignación.');
  const log = await readPrivateFile(join(dirname(file), test.log), 1024 * 1024);
  const logText = log.toString('utf8');
  const pass = /(?:^|\r?\n)OK \((\d+) tests?\)\s*$/.exec(logText);
  if (digest(log) !== test.sha256 || Number(pass?.[1]) !== test.count || logText.includes('FAILURES!!!'))
    throw new Error('El comprobante de JUnit no acredita el resultado declarado.');
  return handoff;
}

async function readWorkflowHandoff(record, directory, handoff) {
  const locallyPrepared = /^QA\d+_FOCAL_READY_FOR_VALIDATION$/.test(handoff.status ?? '') &&
    handoff.phase === 'focal_ready_for_validation';
  if ((!locallyPrepared && !/^READY_FOR_WORKFLOW_[A-Z0-9_]+_FOCAL_VALIDATED$/.test(handoff.status ?? '')) ||
      !privatePath(handoff.manifest) || !samePath(dirname(handoff.manifest), directory) ||
      !commitId.test(handoff.commit ?? '') || !commitId.test(handoff.base ?? ''))
    throw new Error('El handoff canónico no acredita una entrega focal.');

  const [reservation, manifest] = await Promise.all([
    readPrivateFile(join(directory, 'reservation.json'), 128 * 1024).then(json),
    readPrivateFile(handoff.manifest, 512 * 1024).then(json),
  ]);
  const count = handoff.validation?.greenTests ?? handoff.validation?.greenExecuted;
  if (reservation.kind !== 'canonical-card-focal-reservation' || reservation.cardId !== record.cardId ||
      reservation.admissionId !== record.entryActionId || reservation.assignmentId !== record.assignmentId ||
      reservation.ownerChat !== record.threadId || reservation.branch !== record.branch ||
      !privatePath(reservation.checkout) || !samePath(reservation.checkout, record.checkout) ||
      manifest.commit !== handoff.commit || !Array.isArray(manifest.files))
    throw new Error('La reserva o el manifiesto no pertenecen al handoff canónico.');
  if (locallyPrepared) {
    if (handoff.admissionId !== record.entryActionId || handoff.assignmentId !== record.assignmentId ||
        handoff.intakeFingerprint !== record.intakeFingerprint ||
        manifest.assignmentId !== record.assignmentId || manifest.base !== handoff.base ||
        !privatePath(handoff.executionReceipt) || !samePath(dirname(handoff.executionReceipt), directory) ||
        !privatePath(handoff.reservationReceipt) || !samePath(handoff.reservationReceipt, join(directory, 'reservation.json')))
      throw new Error('El handoff local no acredita la identidad de ejecución.');
    const sealed = await manifestEvidence(directory, manifest, basename(handoff.executionReceipt));
    const executed = json(sealed.bytes);
    if (executed.kind !== 'canonical-assignment-focal-result' || executed.cardId !== record.cardId ||
        executed.admissionId !== record.entryActionId || executed.assignmentId !== record.assignmentId ||
        executed.ownerChat !== record.threadId || executed.intakeFingerprint !== record.intakeFingerprint ||
        executed.branch !== record.branch || executed.base !== handoff.base || executed.commit !== handoff.commit ||
        executed.phase !== handoff.phase || executed.reservationHeld !== true || executed.sourceClean !== true ||
        executed.sourceReadersActive !== false || executed.publicationStarted !== false || executed.fatStarted !== false ||
        executed.trelloMoved !== false || !privatePath(executed.checkout) || !samePath(executed.checkout, record.checkout))
      throw new Error('El recibo local no acredita este cierre focal.');
  }
  const composite = manifest.files.some(file => file.path === 'focal-evidence-union.json');
  let junit;
  let validatedFiles;
  if (composite) {
    ({ junit, validatedFiles } = await unionEvidence(directory, manifest));
  } else {
    const logs = manifest.files.filter(file => file.path === 'green-junit.log');
    if (logs.length !== 1 || handoff.validation?.greenFailures !== 0)
      throw new Error('No hay evidencia JUnit focal verificable en el manifiesto.');
    junit = { passed: true, count, log: logs[0].path, sha256: logs[0].sha256 };
  }
  return {
    cardId: handoff.cardId, admissionId: reservation.admissionId, assignmentId: reservation.assignmentId,
    ownerChat: reservation.ownerChat, qaCommentId: handoff.qaReturnId, checkout: handoff.developmentRoot,
    branch: handoff.branch, base: handoff.base, commit: handoff.commit,
    validation: { junit }, validatedFiles,
  };
}

async function manifestEvidence(directory, manifest, name) {
  if (!/^[a-z0-9][a-z0-9_.-]{0,140}$/i.test(name ?? '') || basename(name) !== name)
    throw new Error('La ruta de un comprobante no pertenece a la entrega.');
  const matches = manifest.files.filter(file => file.path === name);
  if (matches.length !== 1 || !sha256.test(matches[0].sha256 ?? '')) throw new Error('No hay un sello único del comprobante.');
  const bytes = await readPrivateFile(join(directory, name), 1024 * 1024);
  if (digest(bytes) !== matches[0].sha256 ||
      (matches[0].sizeBytes !== undefined && bytes.length !== matches[0].sizeBytes))
    throw new Error('El comprobante difiere de su manifiesto.');
  return { bytes, sha256: matches[0].sha256 };
}

async function unionEvidence(directory, manifest) {
  const [rawUnion, rawFiles] = await Promise.all([
    manifestEvidence(directory, manifest, 'focal-evidence-union.json'),
    manifestEvidence(directory, manifest, 'validated-files.json'),
  ]);
  const union = json(rawUnion.bytes);
  const files = json(rawFiles.bytes);
  const finalCount = union.finalQa5Tests;
  const retainedCount = union.reusedReportRegressionTests;
  if (union.status !== 'passed-by-current-evidence-union' ||
      !Number.isSafeInteger(finalCount) || finalCount <= 0 ||
      !Number.isSafeInteger(retainedCount) || retainedCount <= 0 ||
      union.uniqueTests !== finalCount + retainedCount ||
      !Array.isArray(files) || !files.length || !files.every(file =>
        /^[a-z0-9][a-z0-9_. -]*(?:\/[a-z0-9][a-z0-9_. -]*)*$/i.test(file.path ?? '') &&
        sha256.test(file.sha256 ?? '') && Number.isSafeInteger(file.sizeBytes) && file.sizeBytes >= 0))
    throw new Error('La unión de pruebas focales no es verificable.');
  for (const path of [union.finalQa5Log, union.reportRegressionLog])
    if (!privatePath(path) || !samePath(dirname(path), directory))
      throw new Error('Los registros de prueba están fuera de la entrega.');
  const [final, previous] = await Promise.all([
    manifestEvidence(directory, manifest, basename(union.finalQa5Log)),
    manifestEvidence(directory, manifest, basename(union.reportRegressionLog)),
  ]);
  const previousLog = previous.bytes.toString('utf8');
  const reused = /Tests run: (\d+),\s*Failures: (\d+)\s*$/.exec(previousLog);
  const failedClasses = [...previousLog.matchAll(/^\d+\) [^(\r\n]+\(([a-z\d_$]+(?:\.[a-z\d_$]+)*)\)\r?$/gim)]
    .map(match => match[1].split('.').at(-1));
  const changedTestClasses = new Set(files.filter(file => /^test\/.+\.java$/i.test(file.path))
    .map(file => basename(file.path, '.java')));
  if (Number(reused?.[1]) !== union.uniqueTests || !failedClasses.length ||
      failedClasses.length !== Number(reused?.[2]) || !failedClasses.every(name => changedTestClasses.has(name)))
    throw new Error('La ejecución anterior contiene fallos fuera de los casos reemplazados.');
  return { junit: { passed: true, count: finalCount, log: basename(union.finalQa5Log), sha256: final.sha256 },
    validatedFiles: files };
}

export async function inspectLiveAdoption(record, { thread, git = inspectGit } = {}) {
  let status;
  try { status = thread ? threadTurn(record, thread) : await readTurn(record); }
  catch { return { state: 'waiting', code: 'incumbent-turn-unverified' }; }
  if (status === 'inProgress') return { state: 'waiting', code: 'incumbent-turn-active' };
  if (status === 'interrupted' || status === 'failed')
    return { state: 'blocked', code: 'incumbent-turn-interrupted' };
  if (status !== 'completed') return { state: 'waiting', code: 'incumbent-turn-unverified' };
  let commit;
  let base;
  let validatedFiles;
  try {
    if (record.handoffPath) {
      let handoff;
      try { handoff = json(await readPrivateFile(record.handoffPath, 256 * 1024)); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (handoff) {
        if (handoff.schemaVersion !== 1 ||
            !['cardId', 'entryActionId', 'qaCommentId', 'assignmentId', 'threadId', 'turnId', 'branch', 'baselineCommit']
              .every(key => handoff[key] === record[key]) || !commitId.test(handoff.commit ?? '') ||
            handoff.commit === record.baselineCommit || !Array.isArray(handoff.focalTests) || !handoff.focalTests.length ||
            !handoff.focalTests.every(test => test.passed === true && typeof test.name === 'string' && test.name.length > 0))
          return { state: 'blocked', code: 'invalid-handoff' };
        commit = handoff.commit;
      }
    }
    if (!commit && (record.canonicalHandoffPath || record.canonicalHandoffDirectory)) {
      const file = await canonicalHandoffFile(record);
      if (file) {
        const handoff = await readCanonicalHandoff(record, file);
        commit = handoff.commit;
        base = handoff.base;
        validatedFiles = handoff.validatedFiles;
      }
    }
  } catch (error) {
    return error.code === 'ENOENT' ? { state: 'waiting', code: 'verified-handoff-required' }
      : { state: 'blocked', code: 'invalid-handoff' };
  }
  if (!commit) return { state: 'waiting', code: 'verified-handoff-required' };
  let source;
  try { source = await git(record, commit, base, validatedFiles); }
  catch { return { state: 'blocked', code: 'checkout-unverified' }; }
  if (!privatePath(source?.root) || !samePath(record.checkout, source.root) || source.branch !== record.branch ||
      source.head !== commit || !source.clean || !source.descendant)
    return { state: 'blocked', code: 'checkout-unverified' };
  return { state: 'verified', code: 'imported-handoff-verified', commit: source.head };
}
