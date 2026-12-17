import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const journalId = 0x57414c56;
const trelloId = /^[a-f0-9]{24}$/;
const keyFor = (card) => `${card.cardId}:${card.entryActionId}`;
const digest = (value) => createHash('sha256').update(value).digest('hex');

export function openLiveJournal(path) {
  const db = new DatabaseSync(path, { timeout: 3000 });
  try {
    const { application_id: id } = db.prepare('PRAGMA application_id').get();
    if (id !== journalId && (id || db.prepare('SELECT name FROM sqlite_schema LIMIT 1').get()))
      throw new Error('LIVE_FOREIGN_JOURNAL');
    db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; BEGIN IMMEDIATE;');
    db.exec(`
      PRAGMA application_id = ${journalId};
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, card TEXT NOT NULL, in_lane INTEGER NOT NULL,
        phase TEXT NOT NULL DEFAULT 'queued', resource TEXT, prepared TEXT,
        reason TEXT, next TEXT, entered_at TEXT NOT NULL, updated_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        retry_at TEXT, receipt TEXT
      );
      CREATE TABLE IF NOT EXISTS transitions (
        id INTEGER PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id),
        phase TEXT NOT NULL, at TEXT NOT NULL, reason TEXT
      );
      COMMIT;`);
  } catch (error) {
    db.close();
    throw error;
  }

  const row = db.prepare('SELECT * FROM jobs WHERE id=?');
  const insert = db.prepare(`
    INSERT INTO jobs (id, card, in_lane, entered_at, updated_at) VALUES (?, ?, 1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET in_lane=1, card=excluded.card
  `);
  const update = db.prepare(`
    UPDATE jobs SET phase=?, resource=?, prepared=?, reason=?, next=?, updated_at=?, attempts=?, retry_at=?, receipt=?
    WHERE id=?
  `);
  const record = db.prepare('INSERT INTO transitions (job_id, phase, at, reason) VALUES (?, ?, ?, ?)');
  const lastTransition = db.prepare('SELECT phase, reason, at FROM transitions WHERE job_id=? ORDER BY id DESC LIMIT 1');
  const all = db.prepare('SELECT * FROM jobs ORDER BY entered_at, id');
  const decode = (job) => job && { id: job.id, card: JSON.parse(job.card), phase: job.phase, inLane: job.in_lane === 1,
    resource: job.resource, prepared: JSON.parse(job.prepared), reason: job.reason, next: job.next,
    updatedAt: job.updated_at, attempts: job.attempts, retryAt: job.retry_at, receipt: JSON.parse(job.receipt) };

  function transaction(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return {
    observe(snapshot) {
      if (!Array.isArray(snapshot.cards) || !Number.isFinite(Date.parse(snapshot.observedAt)))
        throw new Error('LIVE_INVALID_SCAN');
      const valid = snapshot.cards.filter(card =>
        trelloId.test(card.cardId) && trelloId.test(card.entryActionId) && Number.isFinite(Date.parse(card.entryAt)));
      if (new Set(valid.map(card => card.cardId)).size !== valid.length)
        throw new Error('LIVE_MULTIPLE_CURRENT_ENTRIES');
      transaction(() => {
        db.exec('UPDATE jobs SET in_lane=0 WHERE in_lane=1');
        for (const card of valid) insert.run(keyFor(card), JSON.stringify(card), card.entryAt, snapshot.observedAt);
      });
    },
    transitions(id, change, now, matches = () => true) {
      return transaction(() => {
        const previous = decode(row.get(id));
        if (!previous) throw new Error('LIVE_UNKNOWN_JOB');
        if (!matches(previous)) return null;
        const current = { ...previous, ...change };
        if (JSON.stringify(current) === JSON.stringify(previous)) return previous;
        const { phase, resource, prepared, reason, next, attempts, retryAt, receipt } = current;
        update.run(phase, resource, JSON.stringify(prepared), reason, next, now, attempts, retryAt, JSON.stringify(receipt), id);
        record.run(id, phase, now, reason);
        return { ...current, updatedAt: now };
      });
    },
    recordBlock(id, phase, reason, now) {
      return transaction(() => {
        const previous = lastTransition.get(id);
        if (previous?.phase === phase && previous.reason === reason) return previous.at;
        record.run(id, phase, now, reason);
        return now;
      });
    },
    get(id) { return decode(row.get(id)); },
    all() { return all.all().map(decode); },
    close() { db.close(); },
  };
}

// The id stays stable across restarts and is safe as a private directory name.
export const workerId = (id, attempt) => digest(`${id}:${attempt}`).slice(0, 32);
