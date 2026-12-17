import { DatabaseSync } from 'node:sqlite';

const branch = 'release/189-lts';
const steps = [
  'jar-seal', 'jar-drive', 'jar-ftps', 'qa-comment', 'qa-move',
  'installer-seal', 'installer-drive', 'installer-ftps',
];
const localEvidence = new Set(['verified-local', 'uncertain']);

function isMatch(value, pattern) {
  return typeof value === 'string' && pattern.test(value);
}

function detailsJson(record) {
  try {
    const details = JSON.parse(record.details_json);
    if (details && typeof details === 'object' && !Array.isArray(details)) return details;
  } catch {
    // The archive can contain private content. Report only the shape error.
  }
  throw new Error('Invalid recovery evidence in the import journal.');
}

export function loadRecoveryPlan(journalPath, captureId, scope) {
  if (typeof journalPath !== 'string' || !journalPath || !isMatch(captureId, /^[a-z0-9][a-z0-9._-]{0,127}$/i) ||
      !isMatch(scope?.cycleId, /^[a-z0-9][a-z0-9._-]{0,127}$/i) ||
      !isMatch(scope?.cardId, /^[a-f0-9]{24}$/) || !isMatch(scope?.commit, /^[a-f0-9]{40}$/) ||
      (scope.branch !== undefined && scope.branch !== branch)) {
    throw new Error('Invalid recovery scope.');
  }
  const { cycleId, cardId, commit } = scope;
  const prefix = `${cycleId}:${cardId}:${commit}:`;
  const db = new DatabaseSync(journalPath, { readOnly: true, timeout: 5000 });
  try {
    db.exec('PRAGMA query_only=ON; BEGIN');
    if (db.prepare('PRAGMA user_version').get().user_version !== 1)
      throw new Error('Unsupported migration journal version.');
    if (!db.prepare('SELECT 1 FROM captures WHERE capture_id = ?').get(captureId))
      throw new Error('Recovery capture not found.');

    const reservation = db.prepare(`SELECT state, details_json FROM entities
      WHERE capture_id = ? AND kind = 'reservation' AND entity_key = ?`)
      .get(captureId, `${cycleId}:${cardId}:${branch}`);
    if (reservation?.state !== 'released-local')
      throw new Error('The recovery scope requires a matching released reservation.');
    const held = detailsJson(reservation);
    if (held.cycleId !== cycleId || held.cardId !== cardId || held.commit !== commit || held.branch !== branch ||
        held.sourceReserved !== false || held.buildCheckoutReserved !== false) {
      throw new Error('The released reservation differs from the recovery scope.');
    }

    const records = db.prepare(`SELECT entity_key, state, details_json FROM entities
      WHERE capture_id = ? AND kind = 'delivery-proof' AND substr(entity_key, 1, ?) = ?`)
      .all(captureId, prefix.length, prefix);
    if (records.length !== steps.length) throw new Error('The recovery scope does not have exactly eight delivery stages.');
    const byId = new Map(records.map(record => [record.entity_key, record]));
    const operations = steps.map(kind => {
      const id = prefix + kind;
      const record = byId.get(id);
      if (!record || !localEvidence.has(record.state))
        throw new Error('The import journal has an invalid recovery stage or evidence status.');
      const details = detailsJson(record);
      if (details.step !== kind || details.commit !== commit || details.branch !== branch ||
          (details.cycleId !== undefined && details.cycleId !== cycleId) ||
          (details.cardId !== undefined && details.cardId !== cardId) ||
          (details.providerReadback !== undefined && details.providerReadback !== 'required')) {
        throw new Error('An archived recovery stage differs from the requested scope.');
      }
      return { id, kind, evidenceStatus: record.state };
    });
    return { captureId, scope: { cycleId, cardId, commit, branch }, operations };
  } finally {
    db.close();
  }
}
