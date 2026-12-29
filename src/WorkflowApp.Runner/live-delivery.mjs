import { createHash } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { withRecoveryLease } from './recovery.mjs';
import { archivePublishedJar, liveRuntimeDirectory, publishedJarName, readRuntimeReceipt,
  runtimeReceiptBranches, verifyPublishedJarFile } from './live-runtime-jar.mjs';

const id = /^[a-f0-9]{24}$/;
const sha1 = /^[a-f0-9]{40}$/;
const sha256 = /^[a-f0-9]{64}$/;
const owner = /^[a-z0-9][a-z0-9_-]{1,80}$/;
const branch = /^release\/\d{3}(?:-lts)?$/;
const DB_APPLICATION = 0x5741444c;
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const jarSteps = ['jar-seal', 'jar-drive', 'jar-ftps'];
const destinations = { drive: 'jar-drive', ftps: 'jar-ftps' };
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
    const previous = db.prepare('SELECT rowid, scope, closed FROM plans WHERE key=?').get(key);
    if (previous && previous.scope !== draft) throw new Error('LIVE_DELIVERY_SCOPE_CHANGED');
    let sequence = previous?.rowid;
    if (!previous) {
      const active = db.prepare('SELECT 1 FROM plans WHERE closed=0').get();
      if (active) throw new Error('LIVE_DELIVERY_SHARED_RESERVATION');
      sequence = db.prepare('INSERT INTO plans(key, scope) VALUES (?, ?)').run(key, draft).lastInsertRowid;
      const save = db.prepare("INSERT INTO effects(plan, step, state) VALUES (?, ?, 'pending')");
      for (const step of steps) save.run(key, step);
    }
    db.exec('COMMIT');
    return { key, sequence, closed: previous?.closed === 1 };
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

function runtimeReceipt(scope, evidence, sequence) {
  const [jar, drive, ftps] = jarSteps.map(step => evidence.get(step));
  if (!drive.revision || !ftps.path?.startsWith('/')) throw new Error('LIVE_RUNTIME_JAR_UNVERIFIED');
  return {
    schemaVersion: 1, file: publishedJarName(scope.branch), branch: scope.branch,
    commit: jar.commit, sha256: jar.sha256, sizeBytes: jar.sizeBytes, journalSequence: sequence,
    delivery: { cardId: scope.cardId, entryActionId: scope.entryActionId },
    drive: { fileId: drive.destination, revision: drive.revision, url: drive.url, readBackVerified: true },
    ftps: { path: ftps.path, readBackVerified: true },
  };
}

async function publicationRows(stateDir) {
  const path = join(stateDir, 'deliveries.sqlite');
  const exists = await lstat(path).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!exists) return new Map();
  let db;
  try {
    db = new DatabaseSync(path, { readOnly: true, timeout: 3000 });
    if (db.prepare('PRAGMA application_id').get().application_id !== DB_APPLICATION)
      throw new Error('LIVE_DELIVERY_FOREIGN_DB');
    const rows = db.prepare(`SELECT p.rowid AS sequence, p.scope, e.step, e.state, e.attempts, e.receipt
      FROM plans p JOIN effects e ON e.plan=p.key
      WHERE e.step IN ('jar-seal', 'jar-drive', 'jar-ftps') ORDER BY p.rowid, e.rowid`).all();
    const plans = new Map();
    for (const row of rows) {
      if (!plans.has(row.sequence)) plans.set(row.sequence, { scope: normalize(JSON.parse(row.scope)), rows: new Map() });
      plans.get(row.sequence).rows.set(row.step, { ...row, receipt: JSON.parse(row.receipt ?? 'null') });
    }
    return plans;
  } finally { db?.close(); }
}

export async function readLatestPublishedJars({ stateDir, runtimeDirectory = liveRuntimeDirectory(stateDir) }) {
  const plans = await publicationRows(stateDir);
  const local = runtimeDirectory ? await runtimeReceiptBranches(runtimeDirectory).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  }) : [];
  const branches = new Set([...local, ...Array.from(plans.values(), plan => plan.scope.branch)]);
  return Promise.all([...branches].sort().map(async branchName => {
    const cached = local.includes(branchName) ? await readRuntimeReceipt(runtimeDirectory, branchName).catch(() => null) : null;
    const receipt = cached?.receipt;
    const localJar = cached && { path: cached.jarPath, commit: receipt.commit, sha256: receipt.sha256, sizeBytes: receipt.sizeBytes,
      verified: await verifyPublishedJarFile(cached.jarPath, receipt).catch(() => false) };
    const exactPlan = localJar?.verified && [...plans].find(([, plan]) =>
      plan.scope.branch === branchName && plan.scope.cardId === receipt.delivery.cardId &&
      plan.scope.entryActionId === receipt.delivery.entryActionId && plan.scope.commit === receipt.commit);
    const cacheSequence = localJar?.verified ? exactPlan?.[0] ?? receipt.journalSequence ?? 0 : 0;
    const result = { branch: branchName, localJar, drive: { state: 'not-recorded' }, ftps: { state: 'not-recorded' } };
    for (const [key, step] of Object.entries(destinations)) {
      if (localJar?.verified) {
        const { commit, sha256, sizeBytes } = receipt;
        result[key] = { state: 'verified', commit, sha256, sizeBytes, ...receipt[key] };
      }
      for (const [sequence, plan] of plans) {
        if (sequence <= cacheSequence || plan.scope.branch !== branchName) continue;
        const artifact = plan.rows.get('jar-seal');
        const row = plan.rows.get(step);
        const proof = row?.receipt;
        if (row?.state === 'verified' && artifact?.state === 'verified' &&
            verified('jar-seal', artifact.receipt, plan.scope) &&
            verified(step, proof, plan.scope, new Map([['jar-seal', artifact.receipt]]))) {
          result[key] = { ...proof, state: 'verified' };
        } else if (row?.attempts > 0 || row?.receipt) {
          const lastVerified = result[key].state === 'verified' ? result[key] : result[key].lastVerified;
          result[key] = { state: 'uncertain', ...(lastVerified && { lastVerified }) };
        }
      }
    }
    return result;
  }));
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
export async function withPublishedJar({ stateDir, source, runtimeDirectory = liveRuntimeDirectory(stateDir) }, action) {
  const reject = () => { throw new Error('LIVE_PUBLISHED_JAR_UNVERIFIED'); };
  if (![source?.cardId, source?.entryActionId].every(value => id.test(value ?? '')) ||
      !branch.test(source.branch ?? '') || !sha1.test(source.commit ?? '') || !sha256.test(source.sha256 ?? '')) reject();
  const root = await realpath(stateDir);
  return withRecoveryLease(join(root, 'delivery-authority.sqlite'), async () => {
    const db = new DatabaseSync(join(root, 'deliveries.sqlite'), { readOnly: true, timeout: 3000 });
    const key = hash([source.cardId, source.entryActionId]);
    const steps = [...jarSteps, 'qa-comment', 'qa-move'];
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
    const name = publishedJarName(source.branch);
    const destination = step => ({ ...evidence.get(step), branch: source.branch, downloadVerified: true });
    const result = path => action({ jar: { ...jar, name, path }, drive: destination('jar-drive'), ftps: destination('jar-ftps') });
    const cached = runtimeDirectory && await readRuntimeReceipt(runtimeDirectory, source.branch).catch(() => null);
    if (cached && ['commit', 'sha256', 'sizeBytes'].every(field => cached.receipt[field] === jar[field]) &&
        ['cardId', 'entryActionId'].every(field => cached.receipt.delivery[field] === source[field]) &&
        await verifyPublishedJarFile(cached.jarPath, jar).catch(() => false)) return result(cached.jarPath);

    const base = join(root, 'builds', source.cardId, source.entryActionId);
    const target = isAbsolute(jar.path ?? '') && relative(base, jar.path);
    if (![name, join('validation-retry', name), join('worktree-retry', name)].includes(target)) reject();
    const path = join(base, target);
    if (!await verifyPublishedJarFile(path, jar).catch(() => false)) reject();
    return result(path);
  });
}

// A provider reads the exact build/destination before and after an effect.
// Safe absence is distinct from an earlier intent with no known outcome.
export async function advanceLiveDelivery({ stateDir, scope: input, provider, authorize = () => false,
  runtimeDirectory = liveRuntimeDirectory(stateDir) }) {
  const scope = normalize(input);
  const steps = [...dependencies.keys()].filter(step => scope.branch.endsWith('-lts') || !step.startsWith('installer-'));
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  return withRecoveryLease(join(stateDir, 'delivery-authority.sqlite'), async () => {
    const db = new DatabaseSync(join(stateDir, 'deliveries.sqlite'), { timeout: 3000 });
    try {
      const { key, sequence, closed } = bind(db, scope, steps);
      const rows = db.prepare('SELECT step,state,attempts,receipt,reason FROM effects WHERE plan=? ORDER BY rowid');
      const save = db.prepare('UPDATE effects SET state=?, reason=?, receipt=? WHERE plan=? AND step=?');
      const intent = db.prepare("UPDATE effects SET state='intent', attempts=attempts+1 WHERE plan=? AND step=?");
      const evidence = new Map();
      let runtimeCopyPending = false;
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
          if (step === 'qa-comment' && runtimeDirectory) {
            try {
              await archivePublishedJar({ stateDir, runtimeDirectory, source: evidence.get('jar-seal').path,
                receipt: runtimeReceipt(scope, evidence, sequence) });
            } catch { runtimeCopyPending = true; }
          }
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
        if (!runtimeCopyPending && steps.every(step => evidence.has(step)))
          db.prepare('UPDATE plans SET closed=1 WHERE key=?').run(key);
      }
      const operations = rows.all(key).map(({ receipt, ...row }) => ({ ...row, verified: row.state === 'verified' }));
      const complete = !runtimeCopyPending && operations.every(operation => operation.verified);
      return { complete, qaVerified: operations.find(operation => operation.step === 'qa-move').verified, operations,
        ...(runtimeCopyPending && { runtimeCopyPending }) };
    } finally { db.close(); }
  });
}
