import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const schemaVersion = 1;
const schema = `
  CREATE TABLE IF NOT EXISTS captures (
    sequence INTEGER PRIMARY KEY,
    capture_id TEXT NOT NULL UNIQUE,
    captured_at TEXT NOT NULL,
    source_digest TEXT NOT NULL,
    projection_digest TEXT NOT NULL,
    summary_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS entities (
    capture_id TEXT NOT NULL REFERENCES captures(capture_id),
    kind TEXT NOT NULL,
    entity_key TEXT NOT NULL,
    state TEXT NOT NULL,
    details_json TEXT NOT NULL,
    PRIMARY KEY (capture_id, kind, entity_key)
  );
  CREATE TABLE IF NOT EXISTS blockers (
    capture_id TEXT NOT NULL REFERENCES captures(capture_id),
    code TEXT NOT NULL,
    message TEXT NOT NULL
  );
`;

function validateJournal(db, create) {
  const { user_version: version } = db.prepare('PRAGMA user_version').get();
  if (version === schemaVersion) return;
  if (!create || version !== 0) throw new Error('Unsupported migration journal version.');
  db.exec(schema);
  db.exec(`PRAGMA user_version = ${schemaVersion}`);
}

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function validateCapture(capture, projection) {
  if (typeof capture.id !== 'string' || !capture.id || !Number.isFinite(Date.parse(capture.capturedAt)) ||
      !Array.isArray(capture.files) || capture.files.length === 0 || !Array.isArray(projection.records) ||
      !Array.isArray(projection.blockers) || !projection.summary || Array.isArray(projection.summary)) {
    throw new Error('Invalid migration snapshot or projection.');
  }
  const names = new Set();
  for (const file of capture.files) {
    if (!file.name || names.has(file.name) || !/^[a-f0-9]{64}$/.test(file.sha256) ||
        !Number.isSafeInteger(file.bytes) || file.bytes < 0) throw new Error('Invalid source manifest.');
    names.add(file.name);
  }
  for (const record of projection.records) {
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(record.kind) || typeof record.key !== 'string' ||
        !record.key || typeof record.state !== 'string' || !record.state) throw new Error('Invalid imported record.');
  }
  for (const blocker of projection.blockers) {
    if (!/^[a-z][a-z0-9_-]{0,79}$/i.test(blocker.code) || typeof blocker.message !== 'string')
      throw new Error('Invalid reconciliation blocker.');
  }
}

export function importCapture(path, capture, projection) {
  validateCapture(capture, projection);
  const sourceDigest = digest(capture.files.map(({ name, sha256, bytes }) => [name, sha256, bytes])
    .sort(([left], [right]) => left.localeCompare(right)));
  const projectionDigest = digest(projection);
  const db = new DatabaseSync(path, { timeout: 5000 });
  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    db.exec('BEGIN IMMEDIATE');
    try {
      validateJournal(db, true);
      const previous = db.prepare('SELECT source_digest, projection_digest FROM captures WHERE capture_id = ?').get(capture.id);
      if (previous && (previous.source_digest !== sourceDigest || previous.projection_digest !== projectionDigest))
        throw new Error('The snapshot ID already identifies different evidence.');
      if (!previous) {
        db.prepare(`INSERT INTO captures (capture_id, captured_at, source_digest, projection_digest, summary_json)
          VALUES (?, ?, ?, ?, ?)`).run(capture.id, capture.capturedAt, sourceDigest, projectionDigest, JSON.stringify(projection.summary));
        const entity = db.prepare('INSERT INTO entities (capture_id, kind, entity_key, state, details_json) VALUES (?, ?, ?, ?, ?)');
        for (const { kind, key, state, details } of projection.records)
          entity.run(capture.id, kind, key, state, JSON.stringify(details ?? null));
        const block = db.prepare('INSERT INTO blockers (capture_id, code, message) VALUES (?, ?, ?)');
        for (const { code, message } of projection.blockers) block.run(capture.id, code, message);
      }
      db.exec('COMMIT');
      return !previous;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
}

export function readStatus(path) {
  if (!existsSync(path)) return null;
  const db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
  try {
    validateJournal(db, false);
    const latest = db.prepare('SELECT capture_id, captured_at, summary_json FROM captures ORDER BY sequence DESC LIMIT 1').get();
    if (!latest) return null;
    const recordCounts = db.prepare('SELECT kind, count(*) AS count FROM entities WHERE capture_id = ? GROUP BY kind').all(latest.capture_id);
    const blockerCounts = db.prepare('SELECT code, count(*) AS count FROM blockers WHERE capture_id = ? GROUP BY code').all(latest.capture_id);
    return {
      mode: 'rehearsal',
      executionAuthorized: false,
      captureId: latest.capture_id,
      capturedAt: latest.captured_at,
      recordCounts: Object.fromEntries(recordCounts.map(({ kind, count }) => [kind, count])),
      blockerCounts: Object.fromEntries(blockerCounts.map(({ code, count }) => [code, count])),
      summary: Object.fromEntries(Object.entries(JSON.parse(latest.summary_json))
        .filter(([, value]) => typeof value === 'boolean' || (Number.isSafeInteger(value) && value >= 0))),
    };
  } finally {
    db.close();
  }
}
