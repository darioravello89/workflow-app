import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';

export const policyRevision = '09351c343a08da38dd8478d1513959f82d727318';
const policySha256 = 'cdca7e1717a3fa92bd85f5adb5d8d866aed1c97b40446606bb07f0bc0ebf108f';
const policySize = 16811;
const invalidPolicy = message => Object.assign(new Error(message), { code: 'RECOVERY_POLICY_MISMATCH' });

export async function loadPinnedPolicy(path) {
  const handle = await open(path, 'r');
  let bytes;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size !== policySize) throw invalidPolicy('El archivo de reglas no corresponde a la revisión fijada.');
    bytes = await handle.readFile();
  } finally { await handle.close(); }
  if (createHash('sha256').update(bytes).digest('hex') !== policySha256)
    throw invalidPolicy('La huella del archivo de reglas difiere de la revisión fijada.');

  // Import the bytes already checked. The pinned module has no external imports.
  const module = await import(`data:text/javascript;base64,${bytes.toString('base64')}`);
  if (typeof module.advanceDeliveryCycle !== 'function') throw new Error('Falta el contrato de transición de tandas.');
  return module.advanceDeliveryCycle;
}
