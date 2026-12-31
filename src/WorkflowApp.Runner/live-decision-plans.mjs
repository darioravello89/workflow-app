import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';

const trelloId = /^[0-9a-f]{24}$/;
const sha256 = /^[0-9a-f]{64}$/;
const planName = /^[a-z0-9][a-z0-9_-]{0,80}\.json$/;
const prototypeName = /^[a-z0-9][a-z0-9_-]{0,80}\.png$/;

async function readPrivate(root, file, maximum) {
  const path = join(root, file);
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || info.size <= 0 || info.size > maximum ||
      relative(root, await realpath(path)) !== file) throw new Error('LIVE_DECISION_PLAN_INVALID');
  const body = await readFile(path);
  if (body.length !== info.size) throw new Error('LIVE_DECISION_PLAN_INVALID');
  return body;
}

export async function loadLiveDecisionPlans(stateDir, names = []) {
  if (!Array.isArray(names) || names.length > 20 || new Set(names).size !== names.length ||
      names.some(name => typeof name !== 'string' || !planName.test(name)))
    throw new Error('LIVE_DECISION_PLAN_INVALID');
  if (!names.length) return [];
  const root = await realpath(join(stateDir, 'decision-plans'));
  if (relative(stateDir, root) !== 'decision-plans') throw new Error('LIVE_DECISION_PLAN_INVALID');
  const admissions = new Set();
  const decisions = [];
  for (const file of names) {
    const bytes = await readPrivate(root, file, 64 * 1024);
    const { cardId, entryActionId, workerPin, title, summary, flow, dataChanges, prototype, preparedFilesSha256, revision } =
      JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
    if (![cardId, entryActionId].every(id => typeof id === 'string' && trelloId.test(id)) ||
        typeof workerPin !== 'string' || !sha256.test(workerPin) ||
        (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1 || revision > 9999)) ||
        (preparedFilesSha256 !== undefined && (typeof preparedFilesSha256 !== 'string' || !sha256.test(preparedFilesSha256))) ||
        ![[title, 180], [summary, 3000], [flow, 2000], [dataChanges, 2000]].every(([value, limit]) =>
          typeof value === 'string' && value.trim().length > 0 && value.trim().length <= limit && !value.includes('\0')))
      throw new Error('LIVE_DECISION_PLAN_INVALID');
    const identity = `${cardId}:${entryActionId}`;
    if (admissions.has(identity)) throw new Error('LIVE_DECISION_PLAN_INVALID');
    admissions.add(identity);

    const images = [];
    if (prototype !== undefined || preparedFilesSha256 !== undefined) {
      if (!prototypeName.test(prototype?.file ?? '') || !sha256.test(prototype?.sha256 ?? ''))
        throw new Error('LIVE_DECISION_PROTOTYPE_INVALID');
      const assets = await realpath(join(root, 'assets'));
      if (relative(root, assets) !== 'assets') throw new Error('LIVE_DECISION_PROTOTYPE_INVALID');
      const png = await readPrivate(assets, prototype.file, 2_000_000);
      if (png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
          createHash('sha256').update(png).digest('hex') !== prototype.sha256)
        throw new Error('LIVE_DECISION_PROTOTYPE_INVALID');
      images.push({ name: prototype.file, mimeType: 'image/png', sha256: prototype.sha256, base64: png.toString('base64') });
    }
    decisions.push({ cardId, entryActionId, workerPin, title, summary, flow, dataChanges, images,
      ...(revision !== undefined && { revision }),
      ...(preparedFilesSha256 !== undefined && { preparedFilesSha256 }) });
  }
  return decisions;
}
