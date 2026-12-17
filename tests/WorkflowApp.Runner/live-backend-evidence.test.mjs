import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadBackendEvidenceResumes } from '../../src/WorkflowApp.Runner/live-backend-evidence.mjs';

const cardId = '1'.repeat(24);
const entryActionId = '2'.repeat(24);
const qaReturnId = '3'.repeat(24);
const requestId = '4'.repeat(24);
const requestAuthorId = '5'.repeat(24);
const preparedPin = 'a'.repeat(64);
const previousJobId = 'b'.repeat(32);
const requestAt = '2026-12-15T13:00:00.000Z';
const name = 'test.json';

async function fixture(t, worker, verifyAuthority = async () => true) {
  const stateDir = await realpath(await mkdtemp(join(tmpdir(), 'workflow-backend-evidence-')));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await mkdir(join(stateDir, 'backend-evidence-requests'));
  const plan = { schemaVersion: 1, cardId, entryActionId, qaReturnId, requestId, ticket: '25636',
    requestAuthorId, requestAt, preparedPin, previousJobId,
    files: [{ path: 'src/Caja.java', change: ' M', sha256: 'c'.repeat(64) }] };
  await writeFile(join(stateDir, 'backend-evidence-requests', name), JSON.stringify(plan));
  const load = async () => (await loadBackendEvidenceResumes({ stateDir, names: [name], worker, verifyAuthority }))[0];
  const job = { id: `${cardId}:${entryActionId}`, inLane: true, phase: 'uncertain', resource: '/checkout',
    prepared: { checkout: '/checkout', branch: 'release/189', pin: preparedPin, jobId: previousJobId },
    card: { cardId, entryActionId, pendingQaCommentId: qaReturnId, branch: 'release/189',
      backendEvidenceRequests: [{ id: requestId, author: requestAuthorId, at: requestAt,
        ticket: plan.ticket, entryActionId, qaReturnId }], backendEvidenceEvents: [] } };
  const response = { id: '6'.repeat(24), at: '2026-12-15T13:05:00.000Z', author: '7'.repeat(24),
    requestId, ticket: '25636', presence: 'NO_RENOVADA', http: '502',
    evidence: '10:54:10 ART, proxy, correlación abc-123.' };
  return { load, job, response, files: plan.files };
}

test('waits for the scoped reply and reuses one diagnostic receipt across restarts', async t => {
  let launched = 0;
  const result = { phase: 'diagnosed', reason: 'El proxy devolvió 502.', next: 'Correlacionar el receptor.', receipt: {} };
  const worker = {
    async prepareBackendContinuation(args) { assert.equal(args.previous.pin, preparedPin); return { pin: 'diagnosis' }; },
    async runBackendContinuation(args) { assert.equal(args.response.http, '502'); launched++; return result; },
    async inspect() { return { state: 'applied', result }; },
  };
  const { load, job, response } = await fixture(t, worker);
  const first = await load();
  assert.equal(first.matches(job), true);
  assert.equal(first.matches({ ...job, phase: 'blocked', receipt: { partial: true } }), true);
  assert.equal(first.matches({ ...job, phase: 'blocked', receipt: { files: [] } }), false);
  assert.equal(first.matches({ ...job, inLane: false }), false);
  job.card.backendEvidenceEvents = [{ ...response, requestId: 'f'.repeat(24) },
    { ...response, at: requestAt }];
  assert.equal((await first.step(job, () => {})).responsible, 'Operador del Backend');
  assert.equal(launched, 0);
  job.card.backendEvidenceEvents.push(response);
  let intermediate;
  assert.equal((await first.step(job, state => { intermediate = state; })).phase, 'diagnosed');
  assert.equal(intermediate.phase, 'diagnosing');
  job.card.backendEvidenceEvents.push({ ...response, id: '8'.repeat(24), at: '2026-12-15T13:06:00.000Z' });
  assert.equal((await (await load()).step(job, () => {})).phase, 'diagnosed');
  assert.equal(launched, 1);
  job.card.backendEvidenceEvents[2] = { ...response, evidence: 'Respuesta editada.' };
  assert.match((await (await load()).step(job, () => {})).reason, /cambió/);
  assert.equal(launched, 1);
  assert.equal(job.phase, 'uncertain');
  assert.equal(job.resource, '/checkout');
});

test('keeps the Backend wait on missing records or a missing original request', async t => {
  const { load, job, response } = await fixture(t, {});
  const watch = await load();
  job.card.backendEvidenceEvents = [{ ...response, presence: 'SIN_DATOS', http: 'SIN_DATOS' }];
  assert.match((await watch.step(job, () => {})).reason, /no tiene registros/);
  job.card.backendEvidenceRequests = [];
  job.card.backendEvidenceEvents = [response];
  assert.match((await watch.step(job, () => {})).reason, /no se pudo verificar/);
});

test('does not repeat an uncertain diagnostic or dispatch without exclusive authority', async t => {
  let launched = 0;
  let authorized = false;
  const worker = {
    async prepareBackendContinuation() { return { pin: 'diagnosis' }; },
    async runBackendContinuation() { launched++; return { phase: 'blocked' }; },
    async inspect() { return { state: 'unknown' }; },
  };
  const { load, job, response } = await fixture(t, worker, async () => authorized);
  job.card.backendEvidenceEvents = [response];
  assert.match((await (await load()).step(job, () => {})).reason, /exclusiva/);
  assert.equal(launched, 0);
  authorized = true;
  assert.match((await (await load()).step(job, () => {})).reason, /requiere conciliación/);
  assert.match((await (await load()).step(job, () => {})).reason, /requiere conciliación/);
  assert.equal(launched, 1);
});
