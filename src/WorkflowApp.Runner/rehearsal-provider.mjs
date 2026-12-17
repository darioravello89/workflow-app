import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const applicationId = 0x57415052;

function fixtureDigest(operation) {
  if (typeof operation?.id !== 'string' || !operation.id.trim() ||
      typeof operation.kind !== 'string' || !operation.kind.trim()) {
    throw new Error('Synthetic effects require an operation ID and kind.');
  }
  return createHash('sha256').update(JSON.stringify(['rehearsal-effect-v1', operation.id, operation.kind])).digest('hex');
}

function initialize(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const { application_id: existingId } = db.prepare('PRAGMA application_id').get();
    if (existingId !== applicationId) {
      if (existingId !== 0 || db.prepare('SELECT name FROM sqlite_schema LIMIT 1').get())
        throw new Error('The rehearsal provider cannot open a different database.');
      db.exec("CREATE TABLE rehearsal_effects (operation_id TEXT PRIMARY KEY, kind TEXT NOT NULL, " +
        "digest TEXT NOT NULL, source TEXT NOT NULL CHECK (source IN ('seed', 'apply'))) STRICT");
      db.exec('PRAGMA application_id = ' + applicationId);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function openRehearsalProvider(databasePath) {
  if (typeof databasePath !== 'string' || !databasePath.trim() ||
      /^[\\/]{2}|^file:/i.test(databasePath)) {
    throw new Error('The rehearsal provider requires a local SQLite path.');
  }
  const db = new DatabaseSync(databasePath === ':memory:' ? databasePath : resolve(databasePath), { timeout: 5000 });
  try {
    db.exec('PRAGMA synchronous = FULL');
    initialize(db);
  } catch (error) {
    db.close();
    throw error;
  }

  const insert = (operation, source) => {
    const digest = fixtureDigest(operation);
    const { changes } = db.prepare(
      'INSERT INTO rehearsal_effects (operation_id, kind, digest, source) VALUES (?, ?, ?, ?) ON CONFLICT (operation_id) DO NOTHING',
    ).run(operation.id, operation.kind, digest, source);
    if (changes !== 1) throw new Error('A synthetic effect already exists for this operation.');
  };

  return {
    observe(operation) {
      try {
        const digest = fixtureDigest(operation);
        const effect = db.prepare('SELECT kind, digest FROM rehearsal_effects WHERE operation_id = ?').get(operation.id);
        if (!effect) return { state: 'absent' };
        if (effect.kind === operation.kind && effect.digest === digest)
          return { state: 'applied', receipt: { operationId: operation.id, digest } };
      } catch {
        // An unreadable store cannot prove that an effect is absent.
      }
      return { state: 'unknown' };
    },
    apply(operation) { insert(operation, 'apply'); },
    seed(operation) { insert(operation, 'seed'); },
    count() { return db.prepare("SELECT count(*) AS total FROM rehearsal_effects WHERE source = 'apply'").get().total; },
    close() { db.close(); },
  };
}
