import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = /^[a-f0-9]{64}$/;
const commit = /^[a-f0-9]{40}$/;
const trelloId = /^[a-f0-9]{24}$/;
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const equalPath = (left, right) => relative(left, right) === '';

function isQaGuide(job) {
  const { card, prepared, receipt, resource } = job;
  const files = receipt?.files;
  return card?.kind === 'qa-correction' &&
    card.source === 'xgestion' && isAbsolute(resource ?? '') && isAbsolute(prepared?.checkout ?? '') &&
    equalPath(resource, prepared.checkout) && prepared.cardId === card.cardId &&
    prepared.entryActionId === card.entryActionId && trelloId.test(prepared.pendingQaCommentId ?? '') &&
    (card.pendingQaCommentId == null || prepared.pendingQaCommentId === card.pendingQaCommentId) &&
    prepared.branch === card.branch && digest.test(prepared.pin ?? '') && receipt?.pin === prepared.pin &&
    !receipt.commit && commit.test(prepared.head ?? '') &&
    Array.isArray(files) && files.length > 0 && files.length <= 16 &&
    files.every(file => file.change === '??' && /^docs\/qa[-/][A-Za-z0-9][A-Za-z0-9._-]*\.md$/.test(file.path) &&
      digest.test(file.sha256 ?? '')) && new Set(files.map(file => file.path)).size === files.length;
}

export function isExitedQaGuide(job) {
  return job.inLane === false && job.phase === 'prepared' && !job.receipt?.partial && isQaGuide(job);
}

export function isBlockedQaGuide(job) {
  return job.inLane === true && job.phase === 'blocked' && job.receipt?.partial === true && isQaGuide(job);
}

async function readChecked(path) {
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || info.size > 512 * 1024 || !equalPath(await realpath(path), path))
    throw new Error('WORKER_QA_GUIDE_FILE_INVALID');
  const bytes = await readFile(path);
  if (bytes.length !== info.size) throw new Error('WORKER_QA_GUIDE_FILE_CHANGED');
  return bytes;
}

async function writeChecked(path, bytes) {
  try {
    const file = await open(path, 'wx', 0o600);
    try { await file.writeFile(bytes); await file.sync(); }
    finally { await file.close(); }
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  return (await readChecked(path)).equals(bytes);
}

async function parkQaGuide({ stateDir, job, inspect, authorize,
  git = async (checkout, args) => (await exec('git', ['-C', checkout, ...args], { windowsHide: true })).stdout }) {
  const { card, prepared, receipt, resource } = job;
  const archive = join(stateDir, 'archived-qa-guides', hash(JSON.stringify([card.cardId, card.entryActionId, prepared.pin])));
  const docs = join(archive, 'docs');
  const checkpoint = join(archive, 'receipt.json');
  const proof = { archive, pin: prepared.pin, head: prepared.head,
    cardId: card.cardId, entryActionId: card.entryActionId, qaReturnId: prepared.pendingQaCommentId, files: receipt.files };
  const expected = receipt.files.map(file => '?? ' + file.path);
  const status = async () => {
    if ((await git(resource, ['rev-parse', 'HEAD'])).trim() !== prepared.head ||
        (await git(resource, ['symbolic-ref', '--short', 'HEAD'])).trim() !== prepared.branch ||
        !equalPath(await realpath(resource), resource))
      throw new Error('WORKER_QA_GUIDE_BASE_CHANGED');
    return (await git(resource, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all']))
      .split('\0').filter(Boolean);
  };
  let prior;
  try { prior = JSON.parse(await readChecked(checkpoint)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const current = await status();
  if (current.some(change => !expected.includes(change)) || (prior && !same(prior, proof))) return null;
  if (!prior) {
    if (current.length !== expected.length) return null;
    const closed = await inspect({ jobId: prepared.jobId, prepared });
    if (closed?.state !== 'applied' || closed.result?.phase !== job.phase || !same(closed.result.receipt, receipt)) return null;
    await mkdir(docs, { recursive: true, mode: 0o700 });
    if (!equalPath(await realpath(docs), docs)) return null;
    for (const file of receipt.files) {
      const bytes = await readChecked(join(resource, file.path));
      const destination = join(archive, file.path);
      const parent = dirname(destination);
      await mkdir(parent, { recursive: true, mode: 0o700 });
      if (!equalPath(await realpath(parent), parent) || hash(bytes) !== file.sha256 ||
          !await writeChecked(destination, bytes)) return null;
    }
    if (!await writeChecked(checkpoint, Buffer.from(JSON.stringify(proof) + '\n'))) return null;
  }
  for (const file of receipt.files) {
    if (hash(await readChecked(join(archive, file.path))) !== file.sha256) return null;
  }
  if (!same(await status(), current) || !await authorize()) return null;
  for (const file of receipt.files) {
    if (!current.includes('?? ' + file.path)) continue;
    const path = join(resource, file.path);
    if (hash(await readChecked(path)) !== file.sha256 || !await authorize()) return null;
    await unlink(path);
  }
  return (await status()).length ? null : proof;
}

export async function parkExitedQaGuide(input) {
  return isExitedQaGuide(input.job) ? parkQaGuide(input) : null;
}

export async function parkBlockedQaGuide(input) {
  return isBlockedQaGuide(input.job) ? parkQaGuide(input) : null;
}
