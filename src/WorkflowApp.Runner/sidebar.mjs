import { randomUUID } from 'node:crypto';
import { lstat, open, readFile, realpath, rename, unlink } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { connectCodexSidebar } from './codex-sidebar-client.mjs';
import { reconcileSidebar } from './sidebar-projection.mjs';

const cardId = /^[a-f0-9]{24}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const commit = /^[a-f0-9]{40}$/;
const journalId = 0x57414c56;

async function readLocal(path, maxBytes, optional = false) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > maxBytes || relative(path, await realpath(path)) !== '')
      throw new Error('SIDEBAR_FILE_UNAVAILABLE');
    return await readFile(path, 'utf8');
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    throw error;
  }
}

async function writeLocal(path, body) {
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    const file = await open(temp, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify(body) + '\n');
      await file.sync();
    } finally { await file.close(); }
    await rename(temp, path);
  } finally { await unlink(temp).catch(() => {}); }
}

function titleTicket(title) {
  return typeof title === 'string' && title.match(/^([0-9]{4,8})\s+-\s+/)?.[1];
}

function collectCandidates(index, tickets) {
  const matches = new Map(tickets.map(ticket => [ticket, new Set()]));
  for (const line of index.split('\n')) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const ticket = titleTicket(entry.thread_name);
    if (ticket && uuid.test(entry.id ?? '')) matches.get(ticket)?.add(entry.id);
  }
  return matches;
}

function fromJob(row, status, expectedCard) {
  const card = JSON.parse(row.card);
  if (!cardId.test(card.cardId) || !cardId.test(card.entryActionId) ||
      row.id !== card.cardId + ':' + card.entryActionId ||
      (expectedCard && expectedCard !== card.cardId) ||
      titleTicket(card.name) !== String(card.ticket) || !/^[0-9A-Za-z]{8}$/.test(card.shortLink)) return null;
  const observation = status.get(row.id);
  if (row.in_lane === 1 && !observation) return null;
  const receipt = JSON.parse(row.receipt);
  const finishCommit = receipt?.xgestionDelivery?.commit ?? receipt?.backendDelivery?.commit ??
    receipt?.delivery?.commit;
  return { cardId: card.cardId, entryActionId: card.entryActionId, ticket: String(card.ticket),
    title: card.name, shortLink: card.shortLink, inLane: row.in_lane === 1, phase: observation?.phase ?? row.phase,
    finished: row.in_lane === 0 && row.phase === 'delivered' && commit.test(finishCommit ?? '') };
}

async function currentCards(live, state) {
  const status = JSON.parse(await readLocal(join(live, 'status.json'), 1_000_000));
  const now = Date.now();
  const fresh = time => Number.isFinite(Date.parse(time)) && now - Date.parse(time) <= 180_000 &&
    Date.parse(time) <= now + 10_000;
  if (status.schemaVersion !== 1 || !fresh(status.heartbeatAt) || !fresh(status.observedAt) ||
      status.authorityWarning || status.boardWarning || !Array.isArray(status.cards)) return null;
  const observations = new Map(status.cards.map(card => [card.cardId + ':' + card.entryActionId, card]));
  const file = join(live, 'jobs.sqlite');
  if (relative(file, await realpath(file)) !== '') throw new Error('SIDEBAR_FOREIGN_JOURNAL');
  const db = new DatabaseSync(file, { readOnly: true, timeout: 2000 });
  try {
    if (db.prepare('PRAGMA application_id').get().application_id !== journalId)
      throw new Error('SIDEBAR_FOREIGN_JOURNAL');
    const cards = new Map();
    const latest = db.prepare('SELECT id,card,phase,in_lane,receipt FROM jobs WHERE id LIKE ? ORDER BY entered_at DESC LIMIT 1');
    const active = db.prepare('SELECT id,card,phase,in_lane,receipt FROM jobs WHERE in_lane=1').all();
    for (const row of active) {
      const card = fromJob(row, observations);
      if (card) cards.set(card.cardId, card);
    }
    for (const id of Object.keys(state.cards).filter(id => cardId.test(id) && !cards.has(id))) {
      const row = latest.get(id + ':%');
      const card = row && fromJob(row, observations, id);
      if (card && !card.inLane) cards.set(id, card);
    }
    return [...cards.values()];
  } finally { db.close(); }
}

async function run() {
  const local = process.env.LOCALAPPDATA;
  const profile = process.env.USERPROFILE;
  if (!isAbsolute(local ?? '') || !isAbsolute(profile ?? '')) return;
  const home = join(local, 'WorkflowApp');
  const folder = join(home, 'sidebar');
  if (relative(folder, await realpath(folder)) !== '') throw new Error('SIDEBAR_PATH_INVALID');
  const config = JSON.parse(await readLocal(join(folder, 'config.json'), 16_000));
  if (!uuid.test(config.callerThreadId ?? '')) throw new Error('SIDEBAR_CONFIG_INVALID');

  const guard = new DatabaseSync(join(folder, 'lock.sqlite'), { timeout: 0 });
  try {
    try { guard.exec('BEGIN IMMEDIATE'); } catch { return; }
    const path = join(folder, 'state.json');
    const state = JSON.parse(await readLocal(path, 2_000_000, true) ?? '{"schemaVersion":1,"cards":{}}');
    if (state.schemaVersion !== 1 || !state.cards || Array.isArray(state.cards) || typeof state.cards !== 'object')
      throw new Error('SIDEBAR_STATE_INVALID');
    const cards = await currentCards(join(home, 'live'), state);
    if (!cards?.length) return;
    const index = await readLocal(join(profile, '.codex', 'session_index.jsonl'), 64_000_000);
    const candidates = collectCandidates(index, cards.map(card => card.ticket));
    const client = await connectCodexSidebar({ callerThreadId: config.callerThreadId });
    if (!client) return;
    try {
      const report = await reconcileSidebar({ client, state,
        cards: cards.map(card => ({ ...card, threadCandidates: [...(candidates.get(card.ticket) ?? [])] })),
        save: updated => writeLocal(path, updated),
      });
      await writeLocal(join(folder, 'status.json'), { checkedAt: new Date().toISOString(), ...report });
    } finally { client.close(); }
  } finally { guard.close(); }
}

try { await run(); }
catch (error) {
  console.error(/^SIDEBAR_[A-Z_]+$/.test(error?.message ?? '') ? error.message : 'SIDEBAR_UNAVAILABLE');
  process.exitCode = 1;
}
