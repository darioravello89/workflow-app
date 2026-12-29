import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closure, track, requestState, disarmRequest } from '../../src/WorkflowApp.Runner/live-shutdown.mjs';

const cardId = 'a'.repeat(24);
const entryActionId = 'b'.repeat(24);
const listId = 'c'.repeat(24);
const commentId = 'd'.repeat(24);
const commit = 'e'.repeat(40);
const jar = { commit, sha256: '1'.repeat(64), sizeBytes: 120 };
const installer = { commit, sha256: '2'.repeat(64), sizeBytes: 240, sourceJarSha256: jar.sha256 };
const admission = { cardId, entryActionId, enteredAt: new Date().toISOString() };

function delivery() {
  const handoff = { ...admission, commit, sha256: jar.sha256, commentId, listId };
  const targets = { 'jar-drive': 'jar-id', 'jar-ftps': 'jar-name', 'installer-drive': 'exe-id', 'installer-ftps': 'exe-name' };
  const effects = new Map(Object.entries({
    'jar-seal': jar, 'installer-seal': installer, 'qa-comment': handoff, 'qa-move': handoff,
  }).map(([step, receipt]) => [step, { state: 'verified', receipt }]));
  for (const [step, destination] of Object.entries(targets)) {
    const artifact = step.startsWith('jar-') ? jar : installer;
    effects.set(step, { state: 'verified', receipt: { ...artifact, destination, readBackVerified: true } });
  }
  const plan = { scope: { cardId, entryActionId, branch: 'release/189-lts', commit, qaListId: listId, targets }, closed: 1, effects };
  const snapshot = { cards: [] };
  const request = { tracked: [admission], qaLanes: [listId] };
  const journal = { jobs: [{ id: `${cardId}:${entryActionId}`, phase: 'delivered', in_lane: 0 }], plans: [plan] };
  const observedAt = new Date().toISOString();
  const status = { heartbeatAt: observedAt, observedAt, cards: [] };
  return { request, snapshot, journal, status, plan };
}

test('espera las descargas del instalador aunque la tarjeta ya esté en QA', () => {
  const { request, snapshot, journal, status, plan } = delivery();
  plan.closed = 0;
  plan.effects.set('installer-ftps', { state: 'waiting' });
  assert.equal(closure(request, snapshot, journal, status).reason, 'PREPARATION_OR_DELIVERY_ACTIVE');
  plan.closed = 1;
  assert.equal(closure(request, snapshot, journal, status).reason, 'ADMISSION_CLOSURE_NOT_VERIFIED');
});

test('acepta el cierre acreditado e impide apagar si entra otra tarjeta o la lectura queda vieja', () => {
  const { request, snapshot, journal, status } = delivery();
  assert.equal(closure(request, snapshot, journal, status).ready, true);
  assert.equal(closure(request, { cards: [admission] }, journal, status).reason, 'TRELLO_LANE_NOT_EMPTY');
  const stale = new Date(Date.now() - 10 * 60_000).toISOString();
  assert.equal(closure(request, snapshot, journal, { ...status, heartbeatAt: stale }).reason, 'RUNNER_SNAPSHOT_NOT_READY');
});

test('la entrega de Backend requiere el SHA desplegado y el pase a la lista gestionada', () => {
  const { request, snapshot, journal, status } = delivery();
  journal.plans = [];
  const job = journal.jobs[0];
  const handoff = { cardId, entryActionId, commit, commentId, listId };
  job.card = { source: 'backend' };
  job.receipt = { backendDelivery: { deploy: { sha: commit }, comment: handoff, move: handoff } };
  assert.equal(closure(request, snapshot, journal, status).ready, true);
  job.receipt.backendDelivery.deploy.sha = '0'.repeat(40);
  assert.equal(closure(request, snapshot, journal, status).reason, 'ADMISSION_CLOSURE_NOT_VERIFIED');
});

test('una espera histórica fuera de Desarrollo y sin reserva no mantiene activa la cola', () => {
  const { request, snapshot, journal, status } = delivery();
  request.armedAt = new Date().toISOString();
  const old = { cardId: 'e'.repeat(24), entryActionId: 'f'.repeat(24) };
  const inactive = { id: `${old.cardId}:${old.entryActionId}`, card: old, in_lane: 0,
    phase: 'waiting', resource: null, entered_at: '2026-01-01T00:00:00.000Z' };
  journal.jobs.push(inactive);
  assert.deepEqual(track(request, snapshot, journal), [admission]);
  assert.equal(closure(request, snapshot, journal, status).ready, true);
  inactive.resource = 'xgestion/release/189';
  assert.equal(closure(request, snapshot, journal, status).reason, 'PREPARATION_OR_DELIVERY_ACTIVE');
});

test('la casilla se desactiva al cancelar o al consumir la solicitud', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workflow-shutdown-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const requestId = '0836f680-d032-40b6-8014-3abec6cbfb5e';
  const path = join(directory, 'live-force-request.json');
  const payload = JSON.stringify({ id: requestId });
  assert.equal((await requestState(directory)).state, 'not-armed');
  await writeFile(path, payload);
  assert.deepEqual(await requestState(directory), { state: 'armed', requestId });
  assert.equal((await disarmRequest(directory)).state, 'not-armed');
  assert.equal(await readFile(join(directory, `live-force-cancelled-${requestId}.json`), 'utf8'), payload);
  await writeFile(path, payload);
  await writeFile(join(directory, `live-force-attempt-${requestId}.json`), '{}');
  assert.deepEqual(await requestState(directory), { state: 'consumed', requestId });
  assert.equal((await disarmRequest(directory)).state, 'consumed');
});
