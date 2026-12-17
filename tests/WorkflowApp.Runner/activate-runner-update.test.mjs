import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

const script = readFileSync(new URL('../../scripts/Activate-WorkflowRunnerUpdate.ps1', import.meta.url), 'utf8');
const embedded = name => {
  const marker = new RegExp(`\\$${name} = @'\\r?\\n([\\s\\S]*?)\\r?\\n'@`);
  const source = marker.exec(script)?.[1];
  assert.ok(source, `embedded ${name} program`);
  return source;
};

const cardId = 'a'.repeat(24), entryActionId = 'b'.repeat(24), commit = 'c'.repeat(40);
const steps = ['jar-seal', 'jar-drive', 'jar-ftps', 'qa-comment', 'qa-move', 'installer-seal', 'installer-drive', 'installer-ftps'];

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'workflow-activation-gate-'));
  const jobs = new DatabaseSync(join(root, 'jobs.sqlite'));
  const deliveries = new DatabaseSync(join(root, 'deliveries.sqlite'));
  t.after(() => { jobs.close(); deliveries.close(); rmSync(root, { recursive: true, force: true }); });
  jobs.exec('PRAGMA application_id=0x57414c56; CREATE TABLE jobs(id, phase, resource, receipt, card, prepared)');
  deliveries.exec('PRAGMA application_id=0x5741444c; CREATE TABLE plans(key,scope,closed); CREATE TABLE effects(plan,step,state,receipt)');
  jobs.prepare("INSERT INTO jobs (id, phase, resource, receipt) VALUES (?, 'delivered', NULL, ?)").run(`${cardId}:${entryActionId}`,
    JSON.stringify({ xgestionDelivery: { commit } }));
  deliveries.prepare("INSERT INTO plans VALUES ('predecessor', ?, 1)").run(JSON.stringify({ cardId, entryActionId,
    commit, branch: 'release/189-lts' }));
  const save = deliveries.prepare("INSERT INTO effects VALUES ('predecessor', ?, 'verified', ?)");
  for (const step of steps) save.run(step, JSON.stringify({ commit }));
  return { root, jobs, deliveries };
}

function runProgram(name, ...args) {
  const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-', ...args],
    { input: embedded(name), encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  return child.stdout;
}

test('activates only after the exact LTS predecessor and its eight effects are closed and verified', t => {
  const { root, deliveries } = fixture(t);
  const gate = (sha = commit) => runProgram('gate', root, cardId, entryActionId, sha);
  assert.equal(gate(), 'IDLE');
  assert.equal(gate('d'.repeat(40)), '');
  deliveries.exec("UPDATE effects SET state='intent' WHERE step='installer-ftps'");
  assert.equal(gate(), '');
  deliveries.exec("UPDATE effects SET state='verified' WHERE step='installer-ftps'");
  assert.equal(gate(), 'IDLE');
  deliveries.prepare("UPDATE effects SET receipt=? WHERE step='installer-ftps'").run(JSON.stringify({ commit: 'd'.repeat(40) }));
  assert.equal(gate(), '');
});

test('leaves active plans and workers in place', t => {
  const { root, jobs, deliveries } = fixture(t);
  const gate = () => runProgram('gate', root, cardId, entryActionId, commit);
  jobs.exec("INSERT INTO jobs (id, phase) VALUES ('another', 'running')");
  assert.equal(gate(), '');
  jobs.exec("UPDATE jobs SET phase='blocked',resource='checkout' WHERE id='another'");
  assert.equal(gate(), '');
  jobs.exec("UPDATE jobs SET resource=NULL WHERE id='another'");
  assert.equal(gate(), 'IDLE');
  deliveries.exec("INSERT INTO plans VALUES ('active', '{}', 0)");
  assert.equal(gate(), '');
});

test('preserves only the exact parked correction and refuses to stop a configured release', t => {
  const { root, jobs } = fixture(t);
  const other = { cardId: 'd'.repeat(24), entryActionId: 'e'.repeat(24), source: 'xgestion' };
  const id = `${other.cardId}:${other.entryActionId}`;
  const pin = 'f'.repeat(64), checkout = 'C:\\Workspace';
  jobs.prepare("INSERT INTO jobs VALUES (?, 'prepared', ?, ?, ?, ?)").run(id, checkout,
    JSON.stringify({ pin, files: [{ path: 'src/Logic.java' }] }), JSON.stringify(other),
    JSON.stringify({ pin, checkout, repository: 'darioravello89/xgestion2' }));
  const path = join(root, 'executor.json');
  writeFileSync(path, JSON.stringify({ xgestionDeliveries: [] }));
  const gate = (digest = pin) => runProgram('gate', root, cardId, entryActionId, commit, id, digest);
  assert.equal(gate(), 'IDLE');
  assert.equal(gate('0'.repeat(64)), '');
  mkdirSync(join(root, 'xgestion-deliveries'));
  writeFileSync(join(root, 'xgestion-deliveries', 'other.json'), JSON.stringify(other));
  writeFileSync(path, JSON.stringify({ xgestionDeliveries: ['other.json'] }));
  assert.equal(gate(), '');
});

test('the config draft appends only the named plan and can reconcile an existing registration', t => {
  const { root } = fixture(t);
  const config = { schemaVersion: 1, localPreparation: true, publicationAuthorized: false,
    xgestionDeliveries: ['previous.json'], routes: { release: 'C:\\Workspace' }, settings: { other: 3 } };
  const original = join(root, 'executor.json'), draft = join(root, 'candidate.json'), reconciled = join(root, 'another.json');
  writeFileSync(original, '\uFEFF' + JSON.stringify(config));
  runProgram('append', original, draft, 'new.json');
  assert.deepEqual(JSON.parse(readFileSync(draft, 'utf8')), { ...config, xgestionDeliveries: ['previous.json', 'new.json'] });
  runProgram('append', draft, reconciled, 'new.json');
  assert.equal(readFileSync(draft, 'utf8'), readFileSync(reconciled, 'utf8'));
  assert.equal(readFileSync(original, 'utf8'), '\uFEFF' + JSON.stringify(config));
});

test('registers a follow-up delivery and evidence request and defers the exact preparation once', t => {
  const { root } = fixture(t);
  const config = { schemaVersion: 1, localPreparation: true, publicationAuthorized: false, xgestionDeliveries: [] };
  const original = join(root, 'executor.json'), draft = join(root, 'candidate.json'), reconciled = join(root, 'another.json');
  writeFileSync(original, JSON.stringify(config));
  const args = ['main.json', 'follow-up.json', 'request-evidence.json', `${cardId}:${entryActionId}`];
  runProgram('append', original, draft, ...args);
  assert.deepEqual(JSON.parse(readFileSync(draft, 'utf8')), { ...config,
    xgestionDeliveries: args.slice(0, 2), qaEvidenceRequests: ['request-evidence.json'],
    preparationDeferrals: [{ cardId, entryActionId }] });
  runProgram('append', draft, reconciled, ...args);
  assert.equal(readFileSync(draft, 'utf8'), readFileSync(reconciled, 'utf8'));
});
