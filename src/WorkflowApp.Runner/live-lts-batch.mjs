import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readXGestionDelivery } from './live-delivery.mjs';
import { withRecoveryLease } from './recovery.mjs';

const branch = 'release/189-lts';
const id = /^[a-f0-9]{24}$/;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const entry = card => card.cardId + ':' + card.entryActionId;
const modes = new Set(['drive-qa', 'batch-final']);
const preparing = new Set(['queued', 'waiting', 'retry_wait', 'running', 'prepared', 'approval_approved']);
const waiting = reason => ({ phase: 'waiting', reason,
  next: 'Workflow vuelve a consultar las entregas de esta tanda de 189-LTS.' });

export function xgestionOperationDirectory(stateDir, card) {
  const key = createHash('sha256').update(entry(card)).digest('hex');
  return join(stateDir, 'xgestion-operations', key);
}

function member(card) {
  return { cardId: card.cardId, entryActionId: card.entryActionId, pendingQaCommentId: card.pendingQaCommentId ?? null };
}

function validMember(value) {
  return value && id.test(value.cardId ?? '') && id.test(value.entryActionId ?? '') &&
    (value.pendingQaCommentId === null || id.test(value.pendingQaCommentId ?? ''));
}

function includesJob(job, pauseLabelId) {
  const { card } = job;
  return job.inLane && card.source === 'xgestion' && card.branch === branch && validMember(member(card)) &&
    !card.pendingValidation && !card.labels?.some(label => pauseLabelId && label.id === pauseLabelId) &&
    preparing.has(job.phase) && (card.kind === 'qa-correction' ||
      card.kind === 'first-iteration' && job.receipt?.approval?.decision === 'approve');
}

async function privateJson(path, maximumSize = 512 * 1024) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1 || info.size > maximumSize) throw new Error('LIVE_LTS_BATCH_INVALID');
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function verifyBatch(batch) {
  if (!Array.isArray(batch.members) || !batch.members.length || !batch.members.every(validMember) ||
    new Set(batch.members.map(entry)).size !== batch.members.length || batch.id !== hash(batch.members) ||
    !batch.members.some(value => entry(value) === batch.activeEntry) || !modes.has(batch.activeMode))
    throw new Error('LIVE_LTS_BATCH_INVALID');
}

function journalState(stateDir, card) {
  let db;
  try {
    db = new DatabaseSync(join(stateDir, 'deliveries.sqlite'), { readOnly: true, timeout: 3000 });
    const version = db.prepare('PRAGMA application_id').get().application_id;
    if (version === 0 && !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) return {};
    if (version !== 0x5741444c) throw new Error('LIVE_LTS_BATCH_INVALID');
    const existing = db.prepare('SELECT scope FROM plans WHERE key=?').get(hash([card.cardId, card.entryActionId]));
    return { existing: existing && JSON.parse(existing.scope),
      open: Boolean(db.prepare('SELECT 1 FROM plans WHERE closed=0').get()) };
  } catch (error) {
    if (!db && error.errcode === 14) return {}; // The delivery journal does not exist yet.
    throw error;
  } finally { db?.close(); }
}

// A batch fixes the exact admissions from the lane once. New arrivals can
// prepare independently and become candidates for the next batch.
export function createLtsBatchSelector({ stateDir, pauseLabelId }) {
  const file = join(stateDir, 'active-189-lts-batch.json');
  const lock = join(stateDir, 'lts-batch-authority.sqlite');
  const mode = (batch, ltsBatchMode) => ({ scope: { ltsBatchId: batch, ltsBatchMode } });
  const completed = (batch, card) => {
    const proof = readXGestionDelivery(stateDir, { source: 'xgestion', branch, ...card });
    return proof?.closed && proof.ltsBatchId === batch.id ? proof : null;
  };
  const choice = batch => ({
    ...mode(batch.id, batch.activeMode),
    predecessors: batch.activeMode === 'batch-final'
      ? batch.members.filter(value => entry(value) !== batch.activeEntry).map(value => completed(batch, value)?.commit)
      : [],
  });

  return async function select(job, listJobs) {
    if (job.card.branch !== branch) return { scope: {} };
    const current = member(job.card);
    if (!validMember(current)) throw new Error('LIVE_LTS_BATCH_INVALID');
    return withRecoveryLease(lock, async () => {
      const { existing, open } = journalState(stateDir, current);
      if (existing) return existing.ltsBatchId ? mode(existing.ltsBatchId, existing.ltsBatchMode) : { scope: {} };
      const batch = await privateJson(file);
      if (batch) verifyBatch(batch);
      if (batch?.activeEntry === entry(current) && !completed(batch, current)) {
        if (batch.members.find(value => entry(value) === entry(current)).pendingQaCommentId !== current.pendingQaCommentId)
          return waiting('Cambió la devolución de QA vinculada a la tanda.');
        return choice(batch);
      }
      // A previous runner may have committed or pushed an individual delivery
      // just before saving its publication journal.
      if (await privateJson(join(xgestionOperationDirectory(stateDir, current), 'prepared-commit.json'))) return { scope: {} };
      if (!job.inLane || open) return waiting('Hay una entrega anterior con publicación pendiente.');

      const active = batch && batch.members.find(value => entry(value) === batch.activeEntry);
      const last = active && completed(batch, active);
      if (active && !last) return waiting('Otra tarjeta de la tanda todavía está preparando su entrega en Drive.');
      let members;
      if (batch && last.ltsBatchMode !== 'batch-final') {
        members = batch.members;
        if (!members.some(value => entry(value) === entry(current)))
          return waiting('Esta tarjeta queda para la siguiente tanda de 189-LTS.');
      } else {
        members = [current];
        for (const candidate of listJobs()) {
          if (entry(candidate.card) === entry(current) || !includesJob(candidate, pauseLabelId)) continue;
          if (journalState(stateDir, candidate.card).existing) continue;
          if (await privateJson(join(xgestionOperationDirectory(stateDir, candidate.card), 'prepared-commit.json')))
            return waiting('Hay una entrega anterior de 189-LTS que todavía debe cerrar.');
          members.push(member(candidate.card));
        }
        members.sort((left, right) => entry(left).localeCompare(entry(right)));
      }

      const selected = members.find(value => entry(value) === entry(current));
      if (selected.pendingQaCommentId !== current.pendingQaCommentId)
        return waiting('Cambió la devolución de QA vinculada a la tanda.');
      const batchId = hash(members);
      const ltsBatchMode = members.some(value => entry(value) !== entry(current) &&
        !completed({ id: batchId }, value)) ? 'drive-qa' : 'batch-final';
      const draft = { id: batchId, members, activeEntry: entry(current), activeMode: ltsBatchMode };
      const temporary = file + '.' + randomUUID() + '.tmp';
      await writeFile(temporary, JSON.stringify(draft) + '\n', { flag: 'wx', mode: 0o600, flush: true });
      await rename(temporary, file);
      return choice(draft);
    });
  };
}

export function createLtsGroupSelector({ stateDir, pauseLabelId }) {
  const root = join(stateDir, 'lts-delivery-groups');
  const lease = join(stateDir, 'lts-group-authority.sqlite');
  const oldBatchFile = join(stateDir, 'active-189-lts-batch.json');
  const proof = stage => readXGestionDelivery(stateDir, { source: 'xgestion', branch, ...stage,
    pendingQaCommentId: stage.qaReturnId });

  async function storedStage(job) {
    const stage = job.receipt?.ltsStage;
    if (!stage || entry(stage) !== entry(job.card) || stage.pin !== job.prepared?.pin ||
        stage.qaReturnId !== job.prepared?.pendingQaCommentId || !/^[a-f0-9]{40}$/.test(stage.commit ?? '') ||
        !Number.isFinite(Date.parse(stage.stagedAt))) return null;
    const directory = xgestionOperationDirectory(stateDir, stage);
    const [saved, pushed] = await Promise.all(['lts-stage.json', 'push-verified.json'].map(name => privateJson(join(directory, name))));
    if (hash(saved) !== hash(stage) || pushed?.commit !== stage.commit || pushed?.pin !== stage.pin)
      throw new Error('LIVE_LTS_BATCH_INVALID');
    return stage;
  }

  return {
    async supports(job, operationDir) {
      if (job.card.branch !== branch) return false;
      if (await privateJson(join(operationDir, 'lts-staging.json'))) return true;
      const old = await privateJson(oldBatchFile);
      if (old && journalState(stateDir, job.card).existing) return false;
      if (old?.members?.some(card => entry(card) === entry(job.card))) return false;
      return !await privateJson(join(operationDir, 'prepared-commit.json')) && !journalState(stateDir, job.card).existing;
    },

    async select(job, listJobs, isAncestor, isCurrent, { existingOnly = false } = {}) {
      await mkdir(root, { recursive: true, mode: 0o700 });
      return withRecoveryLease(lease, async () => {
        const groups = [];
        for (const name of await readdir(root)) {
          if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
          const group = await privateJson(join(root, name), 4 * 1024 * 1024);
          if (!Array.isArray(group?.stages) || !group.stages.length || name !== `${hash(group.stages)}.json` ||
              group.id !== hash(group.stages) || group.commit !== group.stages.at(-1).commit)
            throw new Error('LIVE_LTS_BATCH_INVALID');
          groups.push(group);
        }
        const current = await storedStage(job);
        if (!current) throw new Error('LIVE_LTS_BATCH_INVALID');
        const assigned = groups.find(group => group.stages.some(stage => entry(stage) === entry(current)));
        if (assigned) return assigned;
        if (existingOnly) throw new Error('LIVE_LTS_BATCH_INVALID');
        if (groups.some(group => {
          const result = proof(group.stages[0]);
          return !result?.closed && !result?.qaVerified;
        })) return waiting('La tanda anterior todavía está completando su pase a QA.');

        const staged = [];
        const assignedEntries = new Set(groups.flatMap(group => group.stages.map(entry)));
        for (const candidate of listJobs()) {
          if (assignedEntries.has(entry(candidate.card))) continue;
          const stage = await storedStage(candidate);
          if (!stage) continue;
          staged.push({ stage, candidate });
        }
        staged.sort((a, b) => a.stage.stagedAt.localeCompare(b.stage.stagedAt));
        if (staged[0]?.stage.cardId !== current.cardId)
          return waiting('Workflow está agrupando los correctivos ya integrados en 189-LTS.');
        const selected = [];
        for (const { stage, candidate } of staged) {
          if (selected.length === 32 || stage.profile !== current.profile) break;
          if (!candidate.inLane || candidate.card.pendingQaCommentId !== stage.qaReturnId || candidate.card.pendingValidation ||
              candidate.card.labels?.some(label => pauseLabelId && label.id === pauseLabelId)) {
            if (!selected.length) return waiting(`La tarjeta #${candidate.card.ticket} cambió después de integrar su correctivo.`);
            break;
          }
          selected.push({ stage, candidate });
        }
        const stages = selected.map(row => row.stage);
        const commit = stages.at(-1).commit;
        for (const { candidate, stage } of selected) {
          if (!await isAncestor(stage.commit, commit))
            return waiting(`Falta verificar el commit y la evidencia vigente de la tarjeta #${candidate.card.ticket}.`);
        }
        if (!await isCurrent(selected)) return waiting('Cambió el requerimiento o la devolución de una tarjeta de la tanda.');
        const group = { id: hash(stages), commit, stages };
        const temporary = join(root, randomUUID() + '.tmp');
        await writeFile(temporary, JSON.stringify(group) + '\n', { flag: 'wx', mode: 0o600, flush: true });
        await rename(temporary, join(root, group.id + '.json'));
        return group;
      });
    },
  };
}
