import { createHash } from 'node:crypto';
import { readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { withRecoveryLease } from './recovery.mjs';
import { buildAttemptDirectories } from './live-build.mjs';

const id = /^[a-f0-9]{24}$/;
const sha = /^[a-f0-9]{40}$/;
const invalid = () => new Error('LIVE_DELIVERY_RETRY_UNVERIFIED');
const sameAdmission = (left, right) => ['cardId', 'entryActionId', 'branch', 'owner', 'qaCommentId']
  .every(key => left?.[key] === right[key]);

async function json(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

function exited(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return error.code === 'ESRCH'; }
}

async function directory(path) {
  try { return await realpath(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

async function preserveFailure(stateDir, scope, rows, hasExited) {
  const target = join(stateDir, 'builds', scope.cardId, scope.entryActionId);
  const archive = target + '.failed-' + scope.commit;
  const [active, archived] = await Promise.all([directory(target), directory(archive)]);
  if ((!active && !archived) || (active && archived) ||
      (active && relative(active, target)) || (archived && relative(archived, archive))) throw invalid();
  const root = active || archived;
  const stages = await Promise.all(buildAttemptDirectories.map(async attempt => {
    const path = join(root, attempt);
    if (await json(join(path, 'sealed.json'))) throw invalid();
    return json(join(path, 'phase.json'));
  }));
  const finished = stages.filter(Boolean);
  if (!finished.length || finished.some(stage => stage.phase !== 'blocked' ||
      stage.cardId !== scope.cardId || stage.entryActionId !== scope.entryActionId || stage.owner !== scope.owner ||
      stage.branch !== scope.branch || stage.commit !== scope.commit || stage.qaCommentId !== scope.qaCommentId || !hasExited(stage.pid)) ||
      !finished.some(stage => stage.validationFailed === true)) throw invalid();

  // The archived directory also lets this operation recover an interrupted move.
  if (active) await rename(target, archive);
  const receiptPath = join(archive, 'superseded-delivery.json');
  const receipt = { scope, effects: rows };
  try { await writeFile(receiptPath, JSON.stringify(receipt), { flag: 'wx', flush: true }); }
  catch (error) {
    if (error.code !== 'EEXIST' || JSON.stringify(await json(receiptPath)) !== JSON.stringify(receipt)) throw error;
  }
  return archive;
}

export async function retryUnpublishedDelivery({ stateDir, scope, nextCommit, authorize, hasExited = exited }) {
  if (![scope?.cardId, scope?.entryActionId].every(value => id.test(value ?? '')) ||
      !sha.test(scope.commit ?? '') || !sha.test(nextCommit ?? '') || scope.commit === nextCommit ||
      typeof authorize !== 'function') throw invalid();
  const root = await realpath(stateDir);
  const key = createHash('sha256').update(JSON.stringify([scope.cardId, scope.entryActionId])).digest('hex');
  const lease = Array.isArray(scope.ltsMembers) || scope.qaFirst === true ? `delivery-${key}.sqlite` : 'delivery-authority.sqlite';
  return withRecoveryLease(join(root, lease), async () => {
    const db = new DatabaseSync(join(root, 'deliveries.sqlite'), { timeout: 3000 });
    let transaction = false;
    try {
      if (db.prepare('PRAGMA application_id').get().application_id !== 0x5741444c) throw invalid();
      const current = db.prepare('SELECT scope,closed FROM plans WHERE key=?').get(key);
      const previous = current && JSON.parse(current.scope);
      if (!previous || !sameAdmission(previous, scope)) throw invalid();
      if (previous.commit === nextCommit) {
        const archive = join(root, 'builds', scope.cardId, scope.entryActionId + '.failed-' + scope.commit);
        const receipt = await json(join(archive, 'superseded-delivery.json'));
        if (!receipt?.scope || JSON.stringify({ ...receipt.scope, commit: nextCommit }) !== JSON.stringify(previous) ||
            receipt.scope.commit !== scope.commit || relative(await directory(archive) ?? root, archive)) throw invalid();
        return { scope: previous, archive };
      }
      if (current.closed !== 0 || previous.commit !== scope.commit || !await authorize(previous, nextCommit)) throw invalid();
      db.exec('PRAGMA synchronous=FULL; BEGIN IMMEDIATE;');
      transaction = true;
      const rows = db.prepare('SELECT step,state,attempts,receipt,reason FROM effects WHERE plan=? ORDER BY rowid').all(key);
      const build = rows.find(row => row.step === 'jar-seal');
      if (build?.state !== 'waiting' || build.attempts < 1 || rows.some(row => row.receipt ||
          row.step !== 'jar-seal' && (row.state !== 'pending' || row.attempts !== 0))) throw invalid();
      const archive = await preserveFailure(root, previous, rows, hasExited);
      const next = { ...previous, commit: nextCommit };
      db.prepare('UPDATE plans SET scope=? WHERE key=?').run(JSON.stringify(next), key);
      db.prepare("UPDATE effects SET state='pending',attempts=0,receipt=NULL,reason=NULL WHERE plan=?").run(key);
      db.exec('COMMIT');
      transaction = false;
      return { scope: next, archive };
    } finally {
      if (transaction) db.exec('ROLLBACK');
      db.close();
    }
  });
}
