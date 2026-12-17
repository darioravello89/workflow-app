import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const proofKinds = ['jar-seal', 'jar-drive', 'jar-ftps', 'qa-comment', 'qa-move',
  'installer-seal', 'installer-drive', 'installer-ftps'];
const journalApplication = 0x57415243;
const schema = `
  CREATE TABLE IF NOT EXISTS recovery_plan (id INTEGER PRIMARY KEY CHECK (id=1), digest TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS recovery_steps (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL UNIQUE, position INTEGER NOT NULL,
    state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, receipt_digest TEXT, reason TEXT
  );
`;

export async function withRecoveryLease(lockPath, action) {
  const lock = new DatabaseSync(lockPath, { timeout: 0 });
  let acquired = false;
  try {
    try {
      lock.exec('BEGIN IMMEDIATE');
      acquired = true;
    } catch (error) {
      if ([5, 6].includes(error.errcode & 255))
        throw Object.assign(new Error('Ya hay un ejecutor activo en este ensayo.'), { code: 'RECOVERY_BUSY' });
      throw error;
    }
    return await action();
  } finally {
    try { if (acquired) lock.exec('ROLLBACK'); }
    finally { lock.close(); }
  }
}

function verifyRole(db, allowEmpty) {
  const { application_id: id } = db.prepare('PRAGMA application_id').get();
  if (id === journalApplication) return;
  if (!allowEmpty || id !== 0 || db.prepare('SELECT name FROM sqlite_schema LIMIT 1').get())
    throw new Error('El archivo SQLite no corresponde al diario de recuperación.');
}

function bindPlan(db, plan) {
  verifyRole(db, true);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; BEGIN IMMEDIATE;');
  try {
    verifyRole(db, true);
    db.exec(schema);
    db.exec(`PRAGMA application_id = ${journalApplication}`);
    const fingerprint = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
    const bound = db.prepare('SELECT digest FROM recovery_plan WHERE id = 1').get();
    if (bound && bound.digest !== fingerprint) throw new Error('El ensayo ya tiene otro plan sellado.');
    if (!bound) {
      db.prepare('INSERT INTO recovery_plan (id, digest) VALUES (1, ?)').run(fingerprint);
      const add = db.prepare('INSERT INTO recovery_steps (id, kind, position, state) VALUES (?, ?, ?, ?)');
      for (const [position, op] of plan.operations.entries()) add.run(op.id, op.kind, position, 'pending');
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function prepareRecoveryJournal(journalPath, plan) {
  const db = new DatabaseSync(journalPath, { timeout: 5000 });
  try { bindPlan(db, plan); }
  finally { db.close(); }
}

async function observe(provider, op) {
  let current;
  try { current = await provider.observe(op); }
  catch { return { state: 'unknown' }; }
  if (current?.state === 'absent') return current;
  const { receipt } = current ?? {};
  if (current?.state === 'applied' && receipt?.operationId === op.id && /^[a-f0-9]{64}$/.test(receipt.digest))
    return current;
  return { state: 'unknown' };
}

function reviewPhase(advanceCycle, scope, receipts) {
  const origin = { repoId: 'xgestion', branch: scope.branch, commit: scope.commit, artifactId: 'jar' };
  const installer = { ...origin, artifactId: 'installer' };
  let state = {
    version: 1, sequence: 0, queue: [], suppressedCardIds: [],
    active: { id: scope.cycleId, phase: 'publishing', cardIds: [scope.cardId],
      targets: [origin], deferredInstallerTargets: [installer] },
  };
  let completed = null;
  const transition = event => {
    const result = advanceCycle({ cards: [], state, event });
    state = result.state;
    if (result.completedCycle) completed = result.completedCycle;
  };
  const sealed = (target, proof) => ({ ...target, receipt: proof.operationId, sha256: proof.digest, sizeBytes: 1,
    verified: true, outsideCheckout: true, checkoutRequiredForPublication: false });
  const jar = receipts.get('jar-seal');
  if (jar) transition({ type: 'artifacts-sealed', artifacts: [sealed(origin, jar)] });
  if (['jar-drive', 'jar-ftps', 'qa-comment', 'qa-move'].every(effect => receipts.has(effect)))
    transition({ type: 'delivered', receipts: [{ cardId: scope.cardId, deliveryVerified: true,
      qaVerified: true, receipt: receipts.get('qa-move').operationId }] });
  const exe = receipts.get('installer-seal');
  if (exe) transition({ type: 'artifacts-sealed', artifacts: [{ ...sealed(installer, exe), sourceJarSha256: jar.digest }] });
  if (receipts.has('installer-drive') && receipts.has('installer-ftps'))
    transition({ type: 'installer-published', receipts: [{ ...installer, sha256: exe.digest,
      driveVerified: true, ftpsVerified: true, receipt: receipts.get('installer-ftps').operationId }] });
  return completed?.phase ?? state.active.phase;
}

export async function runRecovery({ lockPath, journalPath, plan, provider, openProvider, advanceCycle }) {
  if (JSON.stringify(plan.operations.map(op => op.kind)) !== JSON.stringify(proofKinds))
    throw new Error('El plan de recuperación tiene etapas fuera de orden.');
  return withRecoveryLease(lockPath, async () => {
    const db = new DatabaseSync(journalPath, { timeout: 5000 });
    let activeProvider;
    try {
      bindPlan(db, plan);
      activeProvider = openProvider ? openProvider() : provider;
      const get = db.prepare('SELECT receipt_digest FROM recovery_steps WHERE id = ?');
      const log = db.prepare('UPDATE recovery_steps SET state = ?, reason = ?, receipt_digest = COALESCE(?, receipt_digest) WHERE id = ?');
      const attempt = db.prepare("UPDATE recovery_steps SET state = 'intent', attempts = attempts + 1, reason = NULL WHERE id = ?");
      const observed = new Map();
      const summarize = (outcome, waitingFor = null, reason = null) => ({
        mode: 'rehearsal', executionAuthorized: false, outcome, waitingFor, reason,
        phase: reviewPhase(advanceCycle, plan.scope, observed),
        operations: listSteps(db),
        simulatedWrites: activeProvider.count?.(),
      });
      const hold = (op, reason) => {
        log.run('waiting', reason, null, op.id);
        return summarize('waiting', op.kind, reason);
      };
      for (const op of plan.operations) {
        const saved = get.get(op.id);
        let current = await observe(activeProvider, op);
        if (current.state === 'unknown') return hold(op, 'provider-unconfirmed');
        if (current.state === 'absent') {
          if (saved.receipt_digest || op.evidenceStatus === 'verified-local')
            return hold(op, 'verified-effect-not-found');
          attempt.run(op.id);
          try { await activeProvider.apply(op); }
          catch { /* The receipt, not the return from apply, establishes the outcome. */ }
          current = await observe(activeProvider, op);
          if (current.state !== 'applied') return hold(op, 'result-not-observed');
        }
        if (saved.receipt_digest && saved.receipt_digest !== current.receipt.digest)
          return hold(op, 'receipt-changed');
        log.run('verified', null, current.receipt.digest, op.id);
        observed.set(op.kind, current.receipt);
        reviewPhase(advanceCycle, plan.scope, observed);
      }
      return summarize('completed');
    } finally {
      try { if (openProvider) activeProvider?.close(); }
      finally { db.close(); }
    }
  });
}

function listSteps(db) {
  return db.prepare('SELECT kind, state, attempts, reason FROM recovery_steps ORDER BY position').all().map(row => ({ ...row }));
}

export function readRecoveryStatus(journalPath) {
  const db = new DatabaseSync(journalPath, { readOnly: true });
  try {
    verifyRole(db, false);
    return { mode: 'rehearsal', executionAuthorized: false, operations: listSteps(db) };
  }
  finally { db.close(); }
}
