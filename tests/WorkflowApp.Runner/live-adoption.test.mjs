import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { inspectLiveAdoption, projectLiveAdoption } from '../../src/WorkflowApp.Runner/live-adoption.mjs';

const cardId = 'a'.repeat(24);
const entryActionId = 'b'.repeat(24);
const qaCommentId = 'c'.repeat(24);
const baselineCommit = 'd'.repeat(40);
const nextCommit = 'e'.repeat(40);
const assignmentId = '75d25cec-c8e1-4be2-aac9-f71bfcfb70fc';
const threadId = '75d25cec-c8e1-4be2-aac9-f71bfcfb70fd';
const turnId = '75d25cec-c8e1-4be2-aac9-f71bfcfb70fe';
const captureId = '75d25cec-c8e1-4be2-aac9-f71bfcfb70ff';

async function fixture(t, alterMirror = () => {}, supervisorOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'wf-live-adoption-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const files = [];
  const assignment = { cardId, status: 'recorded', entryActionId, intakeFingerprint: 'f'.repeat(64),
    assignmentId, phase: 'diagnosing_qa', owner: 'WORKFLOW' };
  const checkpoint = { lastDirectMonitor: { intakeOutcomes: { [cardId]: assignment } },
    cardThreadLinks: { [cardId]: { cardId, threadId, hostId: 'local',
      routing: { targetBranch: 'release/189-lts' }, intakeAssignment: assignment,
      qaDiagnosis: { commentId: qaCommentId, commit: baselineCommit },
      materialDecision: { questionId: 'older-approval', revision: 1, state: 'answered', approved: true },
      coordinatorNext: { phase: 'delivered', commit: baselineCommit, developmentRoot: directory } } } };
  const mirror = structuredClone(checkpoint);
  alterMirror(mirror);
  for (const [name, value] of [
    ['setup-state.json', checkpoint], ['branch-patches/integration-checkpoint.json', mirror],
    ['local-coordinator/state.json', { worker: { phase: 'completed' }, nativeDispatchUncertain: false, ...supervisorOptions }],
  ]) {
    const pathname = join(directory, name);
    const bytes = Buffer.from(JSON.stringify(value));
    await mkdir(dirname(pathname), { recursive: true });
    await writeFile(pathname, bytes);
    files.push({ name, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  const rolloutPath = join(directory, 'rollout.jsonl');
  await writeFile(rolloutPath, [
    { type: 'session_meta', payload: { id: threadId } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'other-turn' } },
  ].map(value => JSON.stringify(value)).join('\n') + '\n');
  const handoffPath = join(directory, 'handoff.json');
  return { capture: { id: captureId, directory, files }, query: { cardId, entryActionId, qaCommentId, turnId, rolloutPath, handoffPath } };
}

test('adopts the same sealed assignment and ignores the completion of a different turn', async t => {
  const { capture, query } = await fixture(t);
  const record = await projectLiveAdoption(capture, query);
  assert.equal(record.assignmentId, assignmentId);
  assert.equal(record.threadId, threadId);
  assert.equal(record.baselineCommit, baselineCommit);
  assert.equal(record.branch, 'release/189-lts');
  assert.equal(record.approvals[0].questionId, 'older-approval');
  assert.equal(record.approvals[0].authority, 'historical');
  assert.deepEqual(await inspectLiveAdoption(record), { state: 'waiting', code: 'incumbent-turn-active' });
});

test('rejects divergent entry identity instead of adopting stale evidence', async t => {
  const { capture, query } = await fixture(t, mirror => {
    mirror.lastDirectMonitor.intakeOutcomes[cardId].assignmentId = 'not-same';
  });
  await assert.rejects(projectLiveAdoption(capture, query), /difieren|identidad/i);
});

test('reconciles a stale busy chat only with proof that its exact supervisor stopped', async t => {
  const { capture, query } = await fixture(t, () => {}, {
    supervisorPid: 143, heartbeatAt: '2026-12-11T15:00:00Z', observed: { threadBusy: true },
  });
  const legacyStop = { supervisorPid: 143, taskState: 'Disabled', processAlive: false,
    threadId: '75d25cec-c8e1-4be2-aac9-f71bfcfb71f9', lastTurnId: '75d25cec-c8e1-4be2-aac9-f71bfcfb71f8',
    threadState: 'notLoaded', lastTurnStatus: 'interrupted', checkedAt: '2026-12-11T15:01:00Z' };
  await assert.rejects(projectLiveAdoption(capture, query), /pendiente de conciliar/);
  await assert.rejects(projectLiveAdoption(capture, { ...query, legacyStop: { ...legacyStop, supervisorPid: 142 } }), /pendiente de conciliar/);
  assert.equal((await projectLiveAdoption(capture, { ...query, legacyStop })).retiredLegacyThread.state, 'interrupted');
});

test('only verifies a terminal turn with a scoped handoff, clean descendant and exact branch', async t => {
  const { capture, query } = await fixture(t);
  const record = await projectLiveAdoption(capture, query);
  const thread = { thread: { id: threadId, hostId: 'local', status: { type: 'idle' } },
    turns: [{ id: turnId, status: 'completed' }] };
  assert.deepEqual(await inspectLiveAdoption(record, { thread }),
    { state: 'waiting', code: 'verified-handoff-required' });
  await writeFile(record.handoffPath, JSON.stringify({ schemaVersion: 1, cardId, entryActionId, qaCommentId,
    assignmentId, threadId, turnId, branch: record.branch, baselineCommit, commit: nextCommit,
    focalTests: [{ name: 'report-test', passed: true }] }));
  const git = async () => ({ root: record.checkout, branch: record.branch, head: nextCommit, descendant: true, clean: true });
  assert.equal((await inspectLiveAdoption(record, { thread, git })).state, 'verified');
  assert.equal((await inspectLiveAdoption(record, { thread, git: async () => ({ ...await git(), clean: false }) })).state, 'blocked');
  assert.equal((await inspectLiveAdoption(record, { thread: { ...thread, turns: [{ id: turnId, status: 'interrupted' }] }, git })).state, 'blocked');
});

test('adopts the canonical work receipt without asking its operator to copy it', async t => {
  const { capture, query } = await fixture(t);
  const canonicalHandoffPath = join(capture.directory, 'focal-work-handoff.json');
  const record = await projectLiveAdoption(capture, { ...query, canonicalHandoffPath });
  const thread = { thread: { id: threadId, hostId: 'local', status: { type: 'idle' } },
    turns: [{ id: turnId, status: 'completed' }] };
  const log = Buffer.from('JUnit version 4.12\n\nOK (33 tests)\n');
  const logName = 'green-junit.log';
  const evidence = { kind: 'canonical-card-focal-handoff', cardId, admissionId: entryActionId,
    assignmentId, ownerChat: threadId, qaCommentId, branch: record.branch, checkout: record.checkout,
    base: baselineCommit, commit: nextCommit, validation: {
      junit: { passed: true, count: 33, log: logName, sha256: createHash('sha256').update(log).digest('hex') }
    } };
  await writeFile(join(capture.directory, logName), log);
  await writeFile(canonicalHandoffPath, JSON.stringify(evidence));
  const git = async () => ({ root: record.checkout, branch: record.branch, head: nextCommit, descendant: true, clean: true });
  assert.deepEqual(await inspectLiveAdoption(record, { thread, git }),
    { state: 'verified', code: 'imported-handoff-verified', commit: nextCommit });
  await writeFile(join(capture.directory, logName), 'FAILURES!!!\nTests run: 33, Failures: 1\n');
  assert.deepEqual(await inspectLiveAdoption(record, { thread, git }), { state: 'blocked', code: 'invalid-handoff' });
});

test('accepts the workflow handoff envelope only with the matching reservation and manifest', async t => {
  const { capture, query } = await fixture(t);
  const canonicalHandoffPath = join(capture.directory, 'handoff-workflow.json');
  const record = await projectLiveAdoption(capture, { ...query, canonicalHandoffDirectory: capture.directory });
  const thread = { thread: { id: threadId, hostId: 'local', status: { type: 'idle' } },
    turns: [{ id: turnId, status: 'completed' }] };
  const log = Buffer.from('JUnit version 4.12\r\n\r\nOK (34 tests)\r\n');
  const manifest = join(capture.directory, 'manifest-evidencia.json');
  const reservation = { kind: 'canonical-card-focal-reservation', cardId, admissionId: entryActionId, assignmentId,
    ownerChat: threadId, checkout: record.checkout, branch: record.branch };
  const reservationPath = join(capture.directory, 'reservation.json');
  await Promise.all([
    writeFile(reservationPath, JSON.stringify(reservation)),
    writeFile(join(capture.directory, 'green-junit.log'), log),
    writeFile(manifest, JSON.stringify({ commit: nextCommit, files: [
      { path: 'green-junit.log', sha256: createHash('sha256').update(log).digest('hex') }
    ] })),
    writeFile(canonicalHandoffPath, JSON.stringify({
      status: 'READY_FOR_WORKFLOW_QA_FOCAL_VALIDATED', cardId, qaReturnId: qaCommentId, developmentRoot: record.checkout,
      branch: record.branch, commit: nextCommit, base: baselineCommit, validation: { greenTests: 34, greenFailures: 0 }, manifest
    })),
  ]);
  const git = async () => ({ root: record.checkout, branch: record.branch, head: nextCommit, descendant: true, clean: true });
  assert.equal((await inspectLiveAdoption(record, { thread, git })).state, 'verified');
  await writeFile(reservationPath, JSON.stringify({ ...reservation, assignmentId: 'another' }));
  assert.deepEqual(await inspectLiveAdoption(record, { thread, git }), { state: 'blocked', code: 'invalid-handoff' });
});

test('verifies the sealed union of a passing focal rerun and unchanged regression cases', async t => {
  const { capture, query } = await fixture(t);
  const directory = capture.directory;
  const canonicalHandoffPath = join(directory, 'handoff-workflow.json');
  const record = await projectLiveAdoption(capture, { ...query, canonicalHandoffPath });
  const thread = { thread: { id: threadId, hostId: 'local', status: { type: 'idle' } },
    turns: [{ id: turnId, status: 'completed' }] };
  const finalLog = 'final-qa-junit.log';
  const previousLog = 'regression-run.log';
  const executionReceipt = join(directory, 'execution-receipt.json');
  const reservationReceipt = join(directory, 'reservation.json');
  const validatedFiles = [{ path: 'test/reports/FocalQA5Test.java', sizeBytes: 0, sha256: '1'.repeat(64) }];
  const manifestPath = join(directory, 'manifest-evidencia.json');
  const files = new Map([
    [finalLog, 'JUnit version 4.12\r\n\r\nOK (6 tests)\r\n'],
    [previousLog, '1) testSummary(reports.FocalQA5Test)\r\n\r\nFAILURES!!!\r\nTests run: 34, Failures: 1\r\n'],
    ['validated-files.json', JSON.stringify(validatedFiles)],
    ['execution-receipt.json', JSON.stringify({ kind: 'canonical-assignment-focal-result',
      cardId, admissionId: entryActionId, assignmentId, ownerChat: threadId, intakeFingerprint: record.intakeFingerprint,
      checkout: record.checkout, branch: record.branch, base: baselineCommit, commit: nextCommit,
      phase: 'focal_ready_for_validation', reservationHeld: true, sourceClean: true, sourceReadersActive: false,
      publicationStarted: false, fatStarted: false, trelloMoved: false })],
    ['focal-evidence-union.json', JSON.stringify({ status: 'passed-by-current-evidence-union',
      uniqueTests: 34, finalQa5Tests: 6, reusedReportRegressionTests: 28,
      finalQa5Log: join(directory, finalLog), reportRegressionLog: join(directory, previousLog) })],
  ]);
  const writeEvidence = async () => {
    await Promise.all([...files].map(([name, content]) => writeFile(join(directory, name), content)));
    await writeFile(manifestPath, JSON.stringify({ assignmentId, base: baselineCommit, commit: nextCommit, files:
      [...files].map(([path, content]) => ({ path, sha256: createHash('sha256').update(content).digest('hex') })) }));
  };
  await writeEvidence();
  await Promise.all([
    writeFile(reservationReceipt, JSON.stringify({ kind: 'canonical-card-focal-reservation',
      cardId, admissionId: entryActionId, assignmentId, ownerChat: threadId, checkout: record.checkout, branch: record.branch })),
    writeFile(canonicalHandoffPath, JSON.stringify({ status: 'QA5_FOCAL_READY_FOR_VALIDATION',
      phase: 'focal_ready_for_validation', cardId, admissionId: entryActionId, assignmentId,
      intakeFingerprint: record.intakeFingerprint, qaReturnId: qaCommentId, branch: record.branch,
      developmentRoot: record.checkout, base: baselineCommit, commit: nextCommit, manifest: manifestPath,
      executionReceipt, reservationReceipt })),
  ]);
  const git = async (_record, _commit, _base, checked) => {
    assert.deepEqual(checked, validatedFiles);
    return { root: record.checkout, branch: record.branch, head: nextCommit, descendant: true, clean: true };
  };
  assert.equal((await inspectLiveAdoption(record, { thread, git })).state, 'verified');
  files.set(previousLog, files.get(previousLog).replace('reports.FocalQA5Test', 'reports.UnrelatedTest'));
  await writeEvidence();
  assert.deepEqual(await inspectLiveAdoption(record, { thread, git }), { state: 'blocked', code: 'invalid-handoff' });
});
