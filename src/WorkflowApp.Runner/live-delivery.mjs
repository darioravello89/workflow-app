import { createHash } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { withRecoveryLease } from './recovery.mjs';
import { buildAttemptDirectories } from './live-build.mjs';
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
const driveQa = new Map([
  ['jar-seal', []],
  ['jar-drive', ['jar-seal']],
  ['qa-comment', ['jar-drive']],
  ['qa-move', ['qa-comment']],
]);
const batchFinal = new Map([
  ...driveQa,
  ['jar-ftps', ['jar-seal', 'qa-move']],
  ['installer-seal', ['qa-move', 'jar-ftps']],
  ['installer-drive', ['installer-seal']],
  ['installer-ftps', ['installer-seal']],
]);
const grouped = scope => Array.isArray(scope.ltsMembers);
const independent = scope => grouped(scope) || scope.qaFirst === true;
const qaStep = step => /^qa-(comment|move)(?::(\d+))?$/.exec(step);
const qaMoves = graph => [...graph.keys()].filter(step => qaStep(step)?.[1] === 'move');
const aliasLease = (root, step, target) => join(root, `delivery-alias-${hash([step.split('-').at(-1), target])}.sqlite`);

function memberScope(scope, step) {
  const index = qaStep(step)?.[2];
  return index === undefined ? scope : { ...scope, ...scope.ltsMembers[Number(index)] };
}

function deliverySteps(scope) {
  if (grouped(scope)) {
    const graph = new Map(driveQa);
    for (const index of scope.ltsMembers.keys()) {
      graph.set(`qa-comment:${index}`, ['jar-drive']);
      graph.set(`qa-move:${index}`, [`qa-comment:${index}`]);
    }
    const moves = qaMoves(graph);
    graph.set('jar-ftps', ['jar-seal', ...moves]);
    graph.set('installer-seal', moves);
    graph.set('installer-drive', ['installer-seal', 'jar-ftps']);
    graph.set('installer-ftps', ['installer-seal', 'jar-ftps']);
    return graph;
  }
  if (scope.qaFirst) return new Map([...driveQa, ['jar-ftps', ['qa-move']]]);
  if (scope.ltsBatchMode === 'drive-qa') return driveQa;
  if (scope.ltsBatchMode === 'batch-final') return batchFinal;
  return scope.branch.endsWith('-lts') ? dependencies :
    new Map([...dependencies].filter(([step]) => !step.startsWith('installer-')));
}

function normalize(input) {
  const { cardId, entryActionId, qaCommentId, commit, owner: deliveryOwner, branch: release, qaListId,
    ltsBatchId, ltsBatchMode, ltsMembers, qaFirst } = input;
  if (![cardId, entryActionId, qaListId].every(value => id.test(value ?? '')) ||
    (qaCommentId !== null && !id.test(qaCommentId ?? '')) ||
    !sha1.test(commit ?? '') || !owner.test(deliveryOwner ?? '') || !branch.test(release ?? ''))
    throw new Error('LIVE_DELIVERY_SCOPE_INVALID');
  const batched = ltsBatchId !== undefined || ltsBatchMode !== undefined;
  if (batched && (release !== 'release/189-lts' || !sha256.test(ltsBatchId ?? '') ||
    !['drive-qa', 'batch-final'].includes(ltsBatchMode))) throw new Error('LIVE_DELIVERY_SCOPE_INVALID');
  if (qaFirst !== undefined && (qaFirst !== true || release.endsWith('-lts')))
    throw new Error('LIVE_DELIVERY_SCOPE_INVALID');
  const members = ltsMembers === undefined ? undefined : Array.isArray(ltsMembers) && ltsMembers.map(member => ({
    cardId: member?.cardId, entryActionId: member?.entryActionId, qaCommentId: member?.qaCommentId, qaListId: member?.qaListId,
  }));
  if (members !== undefined && (ltsBatchMode !== 'batch-final' || !Array.isArray(members) || members.length > 31 ||
      new Set([cardId, ...members.map(member => member.cardId)]).size !== members.length + 1 ||
      members.some(member => ![member.cardId, member.entryActionId, member.qaListId].every(value => id.test(value ?? '')) ||
        member.qaCommentId !== null && !id.test(member.qaCommentId ?? ''))))
    throw new Error('LIVE_DELIVERY_SCOPE_INVALID');
  const targets = Object.fromEntries([...dependencies.keys()]
    .filter(step => (step.endsWith('-drive') || step.endsWith('-ftps')) &&
      (release.endsWith('-lts') || !step.startsWith('installer-')))
    .map(step => {
      const target = input.targets?.[step];
      if (!/^[A-Za-z0-9._:/-]{1,180}$/.test(target ?? '')) throw new Error('LIVE_DELIVERY_TARGET_REQUIRED');
      return [step, target];
    }));
  return { cardId, entryActionId, qaCommentId, commit, owner: deliveryOwner, branch: release, qaListId, targets,
    ...(batched && { ltsBatchId, ltsBatchMode }), ...(members !== undefined && { ltsMembers: members }),
    ...(qaFirst && { qaFirst }) };
}

function timingColumns(db, table, fields) {
  const existing = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
  for (const field of fields) if (!existing.has(field)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${field} TEXT`);
}

function allQaVerified(db, key, scope) {
  const effects = db.prepare('SELECT state FROM effects WHERE plan=? AND step=?');
  return qaMoves(deliverySteps(scope)).every(step => effects.get(key, step)?.state === 'verified');
}

function bind(db, scope, steps, clock) {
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
    timingColumns(db, 'plans', ['started_at', 'closed_at']);
    timingColumns(db, 'effects', ['verified_at']);
    const key = hash([scope.cardId, scope.entryActionId]);
    const draft = JSON.stringify(scope);
    const previous = db.prepare('SELECT rowid, scope, closed FROM plans WHERE key=?').get(key);
    if (previous && previous.scope !== draft) throw new Error('LIVE_DELIVERY_SCOPE_CHANGED');
    let sequence = previous?.rowid;
    if (!previous) {
      const active = db.prepare('SELECT key,scope FROM plans WHERE closed=0').all();
      if (active.some(row => {
        if (!independent(scope)) return true;
        const earlier = normalize(JSON.parse(row.scope));
        return earlier.targets['jar-drive'] === scope.targets['jar-drive'] && !allQaVerified(db, row.key, earlier);
      })) throw new Error('LIVE_DELIVERY_SHARED_RESERVATION');
      sequence = db.prepare('INSERT INTO plans(key, scope, started_at) VALUES (?, ?, ?)').run(key, draft, clock()).lastInsertRowid;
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
  const member = memberScope(scope, step);
  if (receipt.cardId !== member.cardId || receipt.entryActionId !== member.entryActionId ||
      digest !== artifact?.sha256 || !id.test(receipt.commentId ?? '')) return false;
  return qaStep(step)?.[1] === 'comment' || (receipt.listId === member.qaListId &&
    receipt.commentId === evidence.get(step.replace('qa-move', 'qa-comment'))?.commentId && Number.isFinite(receipt.position));
}

function stableReceipt(step, receipt) {
  const fields = {
    commit: receipt.commit, sha256: receipt.sha256, sizeBytes: receipt.sizeBytes,
    branch: receipt.branch, sourceJarSha256: receipt.sourceJarSha256, destination: receipt.destination,
    readBackVerified: receipt.readBackVerified, cardId: receipt.cardId, entryActionId: receipt.entryActionId,
    commentId: receipt.commentId, listId: receipt.listId, path: receipt.path, url: receipt.url, revision: receipt.revision,
    snapshot: receipt.snapshot, buildRoot: receipt.buildRoot,
  };
  return { ...fields, ...(qaStep(step)?.[1] === 'move' ? { position: receipt.position } : {}) };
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

export function readDeliveryTimings(stateDir) {
  let deliveries, jobs;
  try {
    deliveries = new DatabaseSync(join(stateDir, 'deliveries.sqlite'), { readOnly: true, timeout: 3000 });
    if (deliveries.prepare('PRAGMA application_id').get().application_id !== DB_APPLICATION ||
        !deliveries.prepare("SELECT 1 FROM pragma_table_info('plans') WHERE name='started_at'").get()) return [];
    try { jobs = new DatabaseSync(join(stateDir, 'jobs.sqlite'), { readOnly: true, timeout: 3000 }); }
    catch (error) { if (error.errcode !== 14) throw error; }
    const admission = jobs?.prepare('SELECT entered_at FROM jobs WHERE id=?');
    const verifiedAt = deliveries.prepare("SELECT verified_at FROM effects WHERE plan=? AND step=? AND state='verified'");
    const collect = (key, step) => verifiedAt.get(key, step)?.verified_at ?? null;
    const elapsed = (start, end) => start && end ? Date.parse(end) - Date.parse(start) : null;
    return deliveries.prepare(`SELECT key,scope,started_at,closed_at FROM plans WHERE started_at IS NOT NULL
      ORDER BY rowid DESC LIMIT 40`).all().map(row => {
      const scope = normalize(JSON.parse(row.scope));
      const graph = deliverySteps(scope);
      const cards = qaMoves(graph).map(step => {
        const member = memberScope(scope, step);
        const enteredAt = admission?.get(`${member.cardId}:${member.entryActionId}`)?.entered_at ?? null;
        const qaAt = collect(row.key, step);
        return { cardId: member.cardId, entryActionId: member.entryActionId, enteredAt, qaAt, timeToQaMs: elapsed(enteredAt, qaAt) };
      });
      const readyAt = cards.every(card => card.qaAt) ? cards.map(card => card.qaAt).sort().at(-1) : null;
      return { branch: scope.branch, commit: scope.commit, startedAt: row.started_at, cards,
        jarMs: elapsed(row.started_at, collect(row.key, 'jar-seal')),
        driveMs: elapsed(collect(row.key, 'jar-seal'), collect(row.key, 'jar-drive')),
        executionToQaMs: elapsed(row.started_at, readyAt),
        productionAfterQaMs: scope.ltsBatchMode === 'drive-qa' ? null : elapsed(readyAt, row.closed_at),
        completedAt: row.closed_at };
    });
  } catch (error) {
    if (!deliveries && error.errcode === 14) return [];
    throw error;
  } finally {
    jobs?.close();
    deliveries?.close();
  }
}

export function readXGestionDelivery(stateDir, card) {
  if (card.source !== 'xgestion' || !id.test(card.cardId ?? '') || !id.test(card.entryActionId ?? '')) return null;
  let db;
  try {
    db = new DatabaseSync(join(stateDir, 'deliveries.sqlite'), { readOnly: true, timeout: 1000 });
    if (db.prepare('PRAGMA application_id').get().application_id !== DB_APPLICATION) return null;
    const key = hash([card.cardId, card.entryActionId]);
    const plan = db.prepare(`SELECT key, scope, closed FROM plans WHERE key=? OR EXISTS (
      SELECT 1 FROM json_each(json_extract(scope, '$.ltsMembers'))
      WHERE json_extract(value, '$.cardId')=? AND json_extract(value, '$.entryActionId')=?
    )`).get(key, card.cardId, card.entryActionId);
    if (!plan) return null;
    const scope = normalize(JSON.parse(plan.scope));
    const index = scope.ltsMembers?.findIndex(member => member.cardId === card.cardId && member.entryActionId === card.entryActionId);
    const suffix = index >= 0 ? `:${index}` : '';
    const member = memberScope(scope, 'qa-move' + suffix);
    if (member.cardId !== card.cardId || member.entryActionId !== card.entryActionId ||
        scope.branch !== card.branch || member.qaCommentId !== (card.pendingQaCommentId ?? null)) return null;
    if (plan.closed === 0) return { closed: false, ...(grouped(scope) && { qaVerified: allQaVerified(db, plan.key, scope) }) };
    if (plan.closed !== 1) return null;
    const steps = [...deliverySteps(scope).keys()];
    const evidence = new Map();
    const operation = db.prepare('SELECT state, receipt FROM effects WHERE plan=? AND step=?');
    for (const step of steps) {
      const row = operation.get(plan.key, step);
      if (row?.state !== 'verified') return null;
      const receipt = JSON.parse(row.receipt);
      if (!verified(step, receipt, scope, evidence)) return null;
      evidence.set(step, receipt);
    }
    const { sha256, snapshot, buildRoot } = evidence.get('jar-seal');
    return { closed: true, cardId: member.cardId, entryActionId: member.entryActionId, qaCommentId: member.qaCommentId,
      commit: scope.commit, branch: scope.branch, owner: scope.owner, sha256, snapshot, buildRoot,
      commentId: evidence.get('qa-comment' + suffix).commentId, listId: member.qaListId,
      ...(scope.ltsBatchId && { ltsBatchId: scope.ltsBatchId, ltsBatchMode: scope.ltsBatchMode }) };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

export function readPriorAliasEvidence(stateDir, current) {
  let db;
  try {
    db = new DatabaseSync(join(stateDir, 'deliveries.sqlite'), { readOnly: true, timeout: 3000 });
    if (db.prepare('PRAGMA application_id').get().application_id !== DB_APPLICATION)
      throw new Error('LIVE_DELIVERY_FOREIGN_DB');
    const key = hash([current.cardId, current.entryActionId]);
    const limit = db.prepare('SELECT rowid FROM plans WHERE key=?').get(key)?.rowid ?? Number.MAX_SAFE_INTEGER;
    const found = new Map();
    const verifiedRow = db.prepare("SELECT receipt FROM effects WHERE plan=? AND step=? AND state='verified'");
    const observation = (key, step) => JSON.parse(verifiedRow.get(key, step)?.receipt ?? 'null');
    for (const plan of db.prepare(`SELECT key,scope FROM plans WHERE (closed=1 OR ?) AND rowid<? ORDER BY rowid DESC`)
      .all(independent(current) ? 1 : 0, limit)) {
      const scope = normalize(JSON.parse(plan.scope));
      if (scope.branch !== current.branch) continue;
      for (const [step, target] of Object.entries(current.targets)) {
        if (found.has(step) || scope.targets[step] !== target) continue;
        const artifact = step.startsWith('installer-') ? 'installer-seal' : 'jar-seal';
        const jar = observation(plan.key, 'jar-seal');
        const sealed = artifact === 'jar-seal' ? jar : observation(plan.key, artifact);
        const evidence = new Map([['jar-seal', jar], [artifact, sealed]]);
        const receipt = observation(plan.key, step);
        if (verified('jar-seal', jar, scope) && verified(artifact, sealed, scope, evidence) &&
          verified(step, receipt, scope, evidence)) found.set(step, receipt);
      }
    }
    return found;
  } catch (error) {
    if (!db && error.errcode === 14) return new Map();
    throw error;
  } finally { db?.close(); }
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
    let sequence;
    try {
      if (db.prepare('PRAGMA application_id').get().application_id !== DB_APPLICATION) reject();
      const plan = db.prepare('SELECT rowid, scope, closed FROM plans WHERE key=?').get(key);
      if (plan?.closed !== 1 || db.prepare('SELECT 1 FROM plans WHERE closed<>1 LIMIT 1').get()) reject();
      sequence = plan.rowid;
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
    const result = path => withRecoveryLease(aliasLease(root, 'jar-drive', evidence.get('jar-drive').destination), () =>
      withRecoveryLease(aliasLease(root, 'jar-ftps', evidence.get('jar-ftps').destination), () => {
        const current = new DatabaseSync(join(root, 'deliveries.sqlite'), { readOnly: true, timeout: 3000 });
        try {
          const overtaken = current.prepare('SELECT scope FROM plans WHERE rowid>?').all(sequence).some(row => {
            const { targets } = JSON.parse(row.scope);
            return ['jar-drive', 'jar-ftps'].some(step => targets[step] === evidence.get(step).destination);
          });
          if (overtaken) reject();
        } finally { current.close(); }
        return action({ jar: { ...jar, name, path }, drive: destination('jar-drive'), ftps: destination('jar-ftps') });
      }));
    const cached = runtimeDirectory && await readRuntimeReceipt(runtimeDirectory, source.branch).catch(() => null);
    if (cached && ['commit', 'sha256', 'sizeBytes'].every(field => cached.receipt[field] === jar[field]) &&
        ['cardId', 'entryActionId'].every(field => cached.receipt.delivery[field] === source[field]) &&
        await verifyPublishedJarFile(cached.jarPath, jar).catch(() => false)) return result(cached.jarPath);

    const base = join(root, 'builds', source.cardId, source.entryActionId);
    const target = isAbsolute(jar.path ?? '') && relative(base, jar.path);
    if (!buildAttemptDirectories.some(folder => join(folder, name) === target)) reject();
    const path = join(base, target);
    if (!await verifyPublishedJarFile(path, jar).catch(() => false)) reject();
    return result(path);
  });
}

// A provider reads the exact build/destination before and after an effect.
// Safe absence is distinct from an earlier intent with no known outcome.
export async function advanceLiveDelivery({ stateDir, scope: input, provider, authorize = () => false,
  runtimeDirectory = liveRuntimeDirectory(stateDir), clock = () => new Date().toISOString() }) {
  const scope = normalize(input);
  const graph = deliverySteps(scope);
  const steps = [...graph.keys()];
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const lease = independent(scope) ? `delivery-${hash([scope.cardId, scope.entryActionId])}.sqlite` : 'delivery-authority.sqlite';
  return withRecoveryLease(join(stateDir, lease), async () => {
    const db = new DatabaseSync(join(stateDir, 'deliveries.sqlite'), { timeout: 3000 });
    try {
      const { key, sequence, closed } = bind(db, scope, steps, clock);
      const rows = db.prepare('SELECT step,state,attempts,receipt,reason,verified_at FROM effects WHERE plan=? ORDER BY rowid');
      const save = db.prepare(`UPDATE effects SET state=?, reason=?, receipt=?, verified_at=COALESCE(verified_at, ?)
        WHERE plan=? AND step=?`);
      const intent = db.prepare("UPDATE effects SET state='intent', attempts=attempts+1 WHERE plan=? AND step=?");
      const evidence = new Map();
      let runtimeCopyPending = false;
      const attemptRead = async step => {
        try { return await provider.observe(step, scope, evidence); }
        catch { return { state: 'unknown' }; }
      };
      if (!closed) {
        const existing = rows.all(key);
        const qaComplete = allQaVerified(db, key, scope);
        for (const row of existing) {
          const step = row.step;
          if (!graph.get(step).every(needed => evidence.has(needed))) continue;
          if (independent(scope) && step === 'jar-ftps' && db.prepare(`SELECT 1 FROM plans WHERE rowid<? AND closed=0
              AND (json_extract(scope, '$.branch')=? OR json_extract(scope, '$.targets."jar-ftps"')=?)`).get(
            sequence, scope.branch, scope.targets['jar-ftps'])) continue;
          if (step === 'qa-comment' && runtimeDirectory && !scope.ltsBatchMode && !scope.qaFirst) {
            try {
              await archivePublishedJar({ stateDir, runtimeDirectory, source: evidence.get('jar-seal').path,
                receipt: runtimeReceipt(scope, evidence, sequence) });
            } catch { runtimeCopyPending = true; }
          }
          // The installer resumes from the verified QA handoff. A later QA return
          // or lane reordering cannot cause the earlier delivery to be repeated.
          if (row.receipt && (qaComplete && !step.startsWith('installer-') || independent(scope) && row.state === 'verified')) {
            evidence.set(step, JSON.parse(row.receipt));
            continue;
          }
          const remember = (state, reason = null, receipt = row.receipt) =>
            save.run(state, reason, receipt, state === 'verified' ? clock() : null, key, step);
          const process = async () => {
            let result = await attemptRead(step);
            if (result?.state === 'absent' && !row.receipt) {
              if (row.attempts > 0 && result.safeToRetry !== true) return remember('waiting', 'resultado-incierto');
              let permitted = false;
              try { permitted = await authorize(step, scope); } catch { /* Keep waiting if eligibility is uncertain. */ }
              if (!permitted || typeof provider.apply !== 'function') return remember('waiting', 'operacion-no-habilitada');
              intent.run(key, step);
              try { await provider.apply(step, scope, evidence); } catch { /* Only readback proves the effect. */ }
              result = await attemptRead(step);
            }
            if (result?.state !== 'applied' || !verified(step, result.receipt, scope, evidence))
              return remember('waiting', row.receipt ? 'recibo-previo-no-confirmado' : 'resultado-no-verificado');
            const proof = stableReceipt(step, result.receipt);
            if (row.receipt && hash(JSON.parse(row.receipt)) !== hash(proof)) return remember('waiting', 'recibo-cambio');
            remember('verified', null, JSON.stringify(proof));
            evidence.set(step, result.receipt);
          };
          const target = scope.targets[step];
          if (!target) await process();
          else {
            try { await withRecoveryLease(aliasLease(stateDir, step, target), process); }
            catch (error) {
              if (error.code !== 'RECOVERY_BUSY') throw error;
              remember('waiting', 'destino-en-uso');
            }
          }
        }
        if ((scope.ltsBatchMode === 'batch-final' || scope.qaFirst) && runtimeDirectory && evidence.has('jar-ftps')) {
          try {
            await archivePublishedJar({ stateDir, runtimeDirectory, source: evidence.get('jar-seal').path,
              receipt: runtimeReceipt(scope, evidence, sequence) });
          } catch { runtimeCopyPending = true; }
        }
        if (!runtimeCopyPending && steps.every(step => evidence.has(step)))
          db.prepare('UPDATE plans SET closed=1,closed_at=? WHERE key=?').run(clock(), key);
      }
      const operations = rows.all(key).map(({ receipt, verified_at, ...row }) =>
        ({ ...row, verified: row.state === 'verified', ...(verified_at && { verifiedAt: verified_at }) }));
      const complete = !runtimeCopyPending && operations.every(operation => operation.verified);
      const handoffs = operations.filter(operation => qaStep(operation.step)?.[1] === 'move');
      const qaVerified = handoffs.every(operation => operation.verified);
      const dates = db.prepare('SELECT started_at,closed_at FROM plans WHERE key=?').get(key);
      const timing = { startedAt: dates.started_at, qaAt: qaVerified ? handoffs.map(item => item.verifiedAt).sort().at(-1) : null,
        publishedAt: dates.closed_at };
      return { complete, qaVerified, operations, timing,
        ...(runtimeCopyPending && { runtimeCopyPending }) };
    } finally { db.close(); }
  });
}
