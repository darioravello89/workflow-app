import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { withRecoveryLease } from './recovery.mjs';

const id = /^[a-f0-9]{24}$/;
const sha1 = /^[a-f0-9]{40}$/;
const sha256 = /^[a-f0-9]{64}$/;
const owner = /^[a-z0-9][a-z0-9_-]{1,80}$/;
const branch = /^release\/\d{3}(?:-lts)?$/;
const DB_APPLICATION = 0x5741444c;
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const dependencies = new Map([
  ['jar-seal', []],
  ['jar-drive', ['jar-seal']],
  ['jar-ftps', ['jar-seal']],
  ['qa-comment', ['jar-drive', 'jar-ftps']],
  ['qa-move', ['qa-comment']],
  ['installer-seal', ['qa-move']],
  ['installer-drive', ['installer-seal']],
  ['installer-ftps', ['installer-seal']],
]);

function normalize(input) {
  const { cardId, entryActionId, qaCommentId, commit, owner: deliveryOwner, branch: release, qaListId } = input;
  if (![cardId, entryActionId, qaListId].every(value => id.test(value ?? '')) ||
    (qaCommentId !== null && !id.test(qaCommentId ?? '')) ||
    !sha1.test(commit ?? '') || !owner.test(deliveryOwner ?? '') || !branch.test(release ?? ''))
    throw new Error('LIVE_DELIVERY_SCOPE_INVALID');
  const targets = Object.fromEntries([...dependencies.keys()]
    .filter(step => (step.endsWith('-drive') || step.endsWith('-ftps')) &&
      (release.endsWith('-lts') || !step.startsWith('installer-')))
    .map(step => {
      const target = input.targets?.[step];
      if (!/^[A-Za-z0-9._:/-]{1,180}$/.test(target ?? '')) throw new Error('LIVE_DELIVERY_TARGET_REQUIRED');
      return [step, target];
    }));
  return { cardId, entryActionId, qaCommentId, commit, owner: deliveryOwner, branch: release, qaListId, targets };
}

function bind(db, scope, steps) {
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;');
  try {
    const { application_id: application } = db.prepare('PRAGMA application_id').get();
    if (application !== DB_APPLICATION) {
      if (application || db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) throw new Error('LIVE_DELIVERY_FOREIGN_DB');
      db.exec(`
        PRAGMA application_id=${DB_APPLICATION};
        CREATE TABLE plans (key TEXT PRIMARY KEY, scope TEXT NOT NULL,
          closed INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE effects (plan TEXT NOT NULL REFERENCES plans(key), step TEXT NOT NULL, state TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0, receipt TEXT, reason TEXT, PRIMARY KEY(plan, step));
      `);
    }
    const key = hash([scope.cardId, scope.entryActionId]);
    const draft = JSON.stringify(scope);
    const previous = db.prepare('SELECT scope, closed FROM plans WHERE key=?').get(key);
    if (previous && previous.scope !== draft) throw new Error('LIVE_DELIVERY_SCOPE_CHANGED');
    if (!previous) {
      const active = db.prepare('SELECT 1 FROM plans WHERE closed=0').get();
      if (active) throw new Error('LIVE_DELIVERY_SHARED_RESERVATION');
      db.prepare('INSERT INTO plans(key, scope) VALUES (?, ?)').run(key, draft);
      const save = db.prepare("INSERT INTO effects(plan, step, state) VALUES (?, ?, 'pending')");
      for (const step of steps) save.run(key, step);
    }
    db.exec('COMMIT');
    return { key, closed: previous?.closed === 1 };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function verified(step, receipt, scope, evidence) {
  if (!receipt || receipt.commit !== scope.commit) return false;
  const { sha256: digest, sizeBytes: size } = receipt;
  if (step === 'jar-seal')
    return sha256.test(digest ?? '') && Number.isSafeInteger(size) && size > 0 && receipt.branch === scope.branch;
  if (step === 'installer-seal')
    return sha256.test(digest ?? '') && Number.isSafeInteger(size) && size > 0 &&
      receipt.sourceJarSha256 === evidence.get('jar-seal')?.sha256;
  const artifact = evidence.get(step.startsWith('installer-') ? 'installer-seal' : 'jar-seal');
  if (step.endsWith('-drive') || step.endsWith('-ftps'))
    return Boolean(artifact && digest === artifact.sha256 && size === artifact.sizeBytes && receipt.destination &&
      receipt.destination === scope.targets[step] && receipt.readBackVerified === true);
  if (receipt.cardId !== scope.cardId || receipt.entryActionId !== scope.entryActionId ||
      digest !== artifact?.sha256 || !id.test(receipt.commentId ?? '')) return false;
  return step === 'qa-comment' || (receipt.listId === scope.qaListId &&
    receipt.commentId === evidence.get('qa-comment')?.commentId && Number.isFinite(receipt.position));
}

function stableReceipt(step, receipt) {
  const fields = {
    commit: receipt.commit, sha256: receipt.sha256, sizeBytes: receipt.sizeBytes,
    branch: receipt.branch, sourceJarSha256: receipt.sourceJarSha256, destination: receipt.destination,
    readBackVerified: receipt.readBackVerified, cardId: receipt.cardId, entryActionId: receipt.entryActionId,
    commentId: receipt.commentId, listId: receipt.listId, path: receipt.path, url: receipt.url, revision: receipt.revision,
    snapshot: receipt.snapshot, buildRoot: receipt.buildRoot,
  };
  return { ...fields, ...(step === 'qa-move' ? { position: receipt.position } : {}) };
}

export function readXGestionDelivery(stateDir, card) {
  if (card.source !== 'xgestion' || !id.test(card.cardId ?? '') || !id.test(card.entryActionId ?? '')) return null;
  let db;
  try {
    db = new DatabaseSync(join(stateDir, 'deliveries.sqlite'), { readOnly: true, timeout: 1000 });
    if (db.prepare('PRAGMA application_id').get().application_id !== DB_APPLICATION) return null;
    const key = hash([card.cardId, card.entryActionId]);
    const plan = db.prepare('SELECT scope, closed FROM plans WHERE key=?').get(key);
    if (!plan) return null;
    const scope = normalize(JSON.parse(plan.scope));
    if (scope.cardId !== card.cardId || scope.entryActionId !== card.entryActionId ||
        scope.branch !== card.branch || scope.qaCommentId !== (card.pendingQaCommentId ?? null)) return null;
    if (plan.closed === 0) return { closed: false };
    if (plan.closed !== 1) return null;
    const steps = [...dependencies.keys()].filter(step => scope.branch.endsWith('-lts') || !step.startsWith('installer-'));
    const evidence = new Map();
    const operation = db.prepare('SELECT state, receipt FROM effects WHERE plan=? AND step=?');
    for (const step of steps) {
      const row = operation.get(key, step);
      if (row?.state !== 'verified') return null;
      const receipt = JSON.parse(row.receipt);
      if (!verified(step, receipt, scope, evidence)) return null;
      evidence.set(step, receipt);
    }
    const { sha256, snapshot, buildRoot } = evidence.get('jar-seal');
    return { closed: true, cardId: scope.cardId, entryActionId: scope.entryActionId, qaCommentId: scope.qaCommentId,
      commit: scope.commit, branch: scope.branch, owner: scope.owner, sha256, snapshot, buildRoot,
      commentId: evidence.get('qa-comment').commentId, listId: scope.qaListId };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

// A retest of the published bytes needs neither a development checkout nor a new build.
// Hold the publication lease through the QA handoff so another release cannot replace the JAR.
export async function withPublishedJar({ stateDir, source }, action) {
  const reject = () => { throw new Error('LIVE_PUBLISHED_JAR_UNVERIFIED'); };
  if (![source?.cardId, source?.entryActionId].every(value => id.test(value ?? '')) ||
      !branch.test(source.branch ?? '') || !sha1.test(source.commit ?? '') || !sha256.test(source.sha256 ?? '')) reject();
  const root = await realpath(stateDir);
  return withRecoveryLease(join(root, 'delivery-authority.sqlite'), async () => {
    const db = new DatabaseSync(join(root, 'deliveries.sqlite'), { readOnly: true, timeout: 3000 });
    const key = hash([source.cardId, source.entryActionId]);
    const steps = ['jar-seal', 'jar-drive', 'jar-ftps', 'qa-comment', 'qa-move'];
    const evidence = new Map();
    try {
      if (db.prepare('PRAGMA application_id').get().application_id !== DB_APPLICATION) reject();
      const plan = db.prepare('SELECT rowid, scope, closed FROM plans WHERE key=?').get(key);
      if (plan?.closed !== 1 || db.prepare('SELECT 1 FROM plans WHERE closed<>1 LIMIT 1').get()) reject();
      const scope = normalize(JSON.parse(plan.scope));
      if (['cardId', 'entryActionId', 'branch', 'commit'].some(field => scope[field] !== source[field])) reject();
      const later = db.prepare('SELECT scope FROM plans WHERE rowid>?').all(plan.rowid);
      if (later.some(row => {
        const { targets } = JSON.parse(row.scope);
        return ['jar-drive', 'jar-ftps'].some(step => targets[step] === scope.targets[step]);
      })) reject();
      const operation = db.prepare('SELECT state, receipt FROM effects WHERE plan=? AND step=?');
      for (const step of steps) {
        const row = operation.get(key, step);
        if (row?.state !== 'verified') reject();
        const receipt = JSON.parse(row.receipt);
        if (!verified(step, receipt, scope, evidence) || receipt.sha256 !== source.sha256) reject();
        evidence.set(step, receipt);
      }
    } finally { db.close(); }

    const jar = evidence.get('jar-seal');
    const name = `2.02.${source.branch.slice('release/'.length)}.jar`;
    const base = join(root, 'builds', source.cardId, source.entryActionId);
    const target = isAbsolute(jar.path ?? '') && relative(base, jar.path);
    if (![name, join('validation-retry', name), join('worktree-retry', name)].includes(target)) reject();
    const path = join(base, target);
    if (relative(path, await realpath(path)) !== '') reject();
    const before = await lstat(path);
    if (!before.isFile() || before.nlink !== 1 || before.size !== jar.sizeBytes) reject();
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(path)) digest.update(chunk);
    const after = await lstat(path);
    if (digest.digest('hex') !== jar.sha256 || before.mtimeMs !== after.mtimeMs || before.size !== after.size ||
        before.ino !== after.ino || before.dev !== after.dev) reject();
    const destination = step => ({ ...evidence.get(step), branch: source.branch, downloadVerified: true });
    return action({ jar: { ...jar, name }, drive: destination('jar-drive'), ftps: destination('jar-ftps') });
  });
}

// A provider reads the exact build/destination before and after an effect.
// Safe absence is distinct from an earlier intent with no known outcome.
export async function advanceLiveDelivery({ stateDir, scope: input, provider, authorize = () => false }) {
  const scope = normalize(input);
  const steps = [...dependencies.keys()].filter(step => scope.branch.endsWith('-lts') || !step.startsWith('installer-'));
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  return withRecoveryLease(join(stateDir, 'delivery-authority.sqlite'), async () => {
    const db = new DatabaseSync(join(stateDir, 'deliveries.sqlite'), { timeout: 3000 });
    try {
      const { key, closed } = bind(db, scope, steps);
      const rows = db.prepare('SELECT step,state,attempts,receipt,reason FROM effects WHERE plan=? ORDER BY rowid');
      const save = db.prepare('UPDATE effects SET state=?, reason=?, receipt=? WHERE plan=? AND step=?');
      const intent = db.prepare("UPDATE effects SET state='intent', attempts=attempts+1 WHERE plan=? AND step=?");
      const evidence = new Map();
      const attemptRead = async step => {
        try { return await provider.observe(step, scope, evidence); }
        catch { return { state: 'unknown' }; }
      };
      if (!closed) {
        const existing = rows.all(key);
        const qaComplete = existing.find(row => row.step === 'qa-move')?.state === 'verified';
        for (const row of existing) {
          const step = row.step;
          if (!dependencies.get(step).every(needed => evidence.has(needed))) continue;
          // The installer resumes from the verified QA handoff. A later QA return
          // or lane reordering cannot cause the earlier delivery to be repeated.
          if (qaComplete && !step.startsWith('installer-') && row.receipt) {
            evidence.set(step, JSON.parse(row.receipt));
            continue;
          }
          const remember = (state, reason = null, receipt = row.receipt) => save.run(state, reason, receipt, key, step);
          let result = await attemptRead(step);
          if (result?.state === 'absent' && !row.receipt) {
            if (row.attempts > 0 && result.safeToRetry !== true) {
              remember('waiting', 'resultado-incierto');
              continue;
            }
            let permitted = false;
            try { permitted = await authorize(step, scope); } catch { /* Keep waiting if eligibility is uncertain. */ }
            if (!permitted || typeof provider.apply !== 'function') {
              remember('waiting', 'operacion-no-habilitada');
              continue;
            }
            intent.run(key, step);
            try { await provider.apply(step, scope, evidence); } catch { /* Only readback proves the effect. */ }
            result = await attemptRead(step);
          }
          if (result?.state !== 'applied' || !verified(step, result.receipt, scope, evidence)) {
            remember('waiting', row.receipt ? 'recibo-previo-no-confirmado' : 'resultado-no-verificado');
            continue;
          }
          const proof = stableReceipt(step, result.receipt);
          if (row.receipt && hash(JSON.parse(row.receipt)) !== hash(proof)) {
            remember('waiting', 'recibo-cambio');
            continue;
          }
          remember('verified', null, JSON.stringify(proof));
          evidence.set(step, result.receipt);
        }
        if (steps.every(step => evidence.has(step)))
          db.prepare('UPDATE plans SET closed=1 WHERE key=?').run(key);
      }
      const operations = rows.all(key).map(({ receipt, ...row }) => ({ ...row, verified: row.state === 'verified' }));
      const complete = operations.every(operation => operation.verified);
      return { complete, qaVerified: operations.find(operation => operation.step === 'qa-move').verified, operations };
    } finally { db.close(); }
  });
}
