import { constants, createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

const requiredFiles = ['setup-state.json', 'branch-patches/integration-checkpoint.json', 'local-coordinator/state.json'];
const shutdownFiles = ['request.json', 'status.json', 'attempt.json'];
const maxBytes = 64 * 1024 * 1024;
const sourceRetryCount = 3;
const pathFor = (root, name) => join(root, ...name.split('/'));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const noFollow = constants.O_NOFOLLOW ?? 0;

function absolute(value, label) {
  if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0')) throw new Error(`${label} requires an absolute path`);
  return resolve(value);
}

function inside(root, path) {
  const difference = relative(root, path);
  return difference === '' || (!isAbsolute(difference) && difference !== '..' && !difference.startsWith(`..${sep}`));
}

async function guardPath(path, { createDirectories = false } = {}) {
  const root = parse(path).root;
  const parts = relative(root, path).split(sep).filter(Boolean);
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    let information;
    try { information = await lstat(current); }
    catch (error) {
      if (!createDirectories || error.code !== 'ENOENT') throw error;
      try { await mkdir(current, { mode: 0o700 }); }
      catch (createError) { if (createError.code !== 'EEXIST') throw createError; }
      information = await lstat(current);
    }
    if (information.isSymbolicLink()) throw new Error('Capture paths must not contain a symbolic link or junction');
    if ((createDirectories || index < parts.length - 1) && !information.isDirectory()) throw new Error('Invalid capture directory');
  }
  const canonical = await realpath(path);
  if (!inside(path, canonical) || !inside(canonical, path)) throw new Error('Capture path resolves outside its declared location');
  return path;
}

function sameFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size &&
    left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

async function sourceInformation(path) {
  await guardPath(path);
  const information = await lstat(path, { bigint: true });
  if (!information.isFile() || information.isSymbolicLink()) throw new Error('Capture source is not a regular file');
  return information;
}

class ChangedSource extends Error {}

async function readStable(path, { json = true, expected } = {}) {
  const original = expected ?? await sourceInformation(path);
  if (original.size > BigInt(maxBytes)) throw new Error('Capture source exceeds the supported size');
  const handle = await open(path, constants.O_RDONLY | noFollow);
  try {
    if (!sameFile(original, await handle.stat({ bigint: true }))) throw new ChangedSource('Capture source changed before reading');
    const bytes = await handle.readFile();
    if (bytes.length !== Number(original.size) || !sameFile(original, await handle.stat({ bigint: true })) ||
        !sameFile(original, await sourceInformation(path))) throw new ChangedSource('Capture source changed while reading');
    if (json) {
      try { JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); }
      catch { throw new ChangedSource('Capture source JSON is not complete'); }
    }
    return bytes;
  } finally { await handle.close(); }
}

async function captureRequired(root) {
  const paths = requiredFiles.map(name => pathFor(root, name));
  for (let attempt = 0; attempt < sourceRetryCount; attempt++) {
    try {
      const before = await Promise.all(paths.map(sourceInformation));
      const reads = await Promise.allSettled(paths.map((path, index) => readStable(path, { expected: before[index] })));
      const failed = reads.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
      const after = await Promise.all(paths.map(sourceInformation));
      if (before.some((value, index) => !sameFile(value, after[index]))) throw new ChangedSource('Required capture sources changed');
      return reads.map(result => result.value);
    } catch (error) {
      if (!(error instanceof ChangedSource) && error.code !== 'ENOENT') throw error;
      if (attempt + 1 === sourceRetryCount) throw new Error('Could not read a consistent required checkpoint group', { cause: error });
      await new Promise(done => setTimeout(done, 35));
    }
  }
}

async function readOptional(path, options) {
  for (let attempt = 0; attempt < sourceRetryCount; attempt++) {
    try { return await readStable(path, options); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      if (!(error instanceof ChangedSource) || attempt + 1 === sourceRetryCount) throw error;
      await new Promise(done => setTimeout(done, 35));
    }
  }
}

async function writeCaptured(directory, name, bytes, source) {
  const target = pathFor(directory, name);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const handle = await open(target, 'wx', 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); }
  finally { await handle.close(); }
  return { name, sha256: digest(bytes), bytes: bytes.length, ...(source ? { source } : {}) };
}

async function captureSqlite(directory, source) {
  await sourceInformation(source);
  // SQLite opens auxiliary WAL readers in the same directory. Verify any existing auxiliaries as well.
  for (const extension of ['-wal', '-shm']) {
    try { await sourceInformation(`${source}${extension}`); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const name = 'workflow.sqlite';
  const target = pathFor(directory, name);
  const database = new DatabaseSync(source, { readOnly: true, timeout: 5000 });
  try { await backup(database, target, { rate: 256 }); }
  finally { database.close(); }
  // A WAL-mode source can transfer that mode to the copy. Normalize only the new database so replay is a read-only file operation.
  const copy = new DatabaseSync(target, { timeout: 5000 });
  try {
    if (copy.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode !== 'delete') throw new Error('Could not finalize the standalone SQLite backup');
  } finally { copy.close(); }
  const handle = await open(target, 'r+');
  try { await handle.sync(); }
  finally { await handle.close(); }
  const sha = createHash('sha256');
  let bytes = 0;
  for await (const part of createReadStream(target)) { bytes += part.length; sha.update(part); }
  return { name, sha256: sha.digest('hex'), bytes };
}

async function questionFiles(root) {
  const directory = pathFor(root, 'local-coordinator/questions');
  try { await guardPath(directory); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return (await readdir(directory)).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).sort()
    .map(name => `local-coordinator/questions/${name}`);
}

function explicitReceipts(paths) {
  if (!Array.isArray(paths)) throw new Error('Evidence paths must be an array');
  return [...new Set(paths.map(path => absolute(path, 'Evidence receipt')))].map(source => {
    const filename = basename(source);
    if (!/^[a-z0-9][a-z0-9 ._-]{0,95}\.json$/i.test(filename)) throw new Error('Evidence receipt requires a JSON filename');
    return { source, name: `external-receipts/${digest(source).slice(0, 16)}-${filename}` };
  });
}

export async function captureSources({ legacyRoot, stateDirectory, sqlitePath, shutdownDirectory, observationPath, evidencePaths = [] }) {
  const source = absolute(legacyRoot, 'Legacy root');
  const destination = absolute(stateDirectory, 'State directory');
  const shutdown = shutdownDirectory ? absolute(shutdownDirectory, 'Shutdown directory') : null;
  const sqlite = sqlitePath ? absolute(sqlitePath, 'SQLite source') : null;
  const observation = observationPath ? absolute(observationPath, 'Trello observations source') : null;
  const receipts = explicitReceipts(evidencePaths);
  if ([source, shutdown, sqlite, observation, ...receipts.map(receipt => receipt.source)]
    .filter(Boolean).some(path => inside(path, destination))) throw new Error('Capture output cannot be placed inside a source');

  await guardPath(source);
  const required = await captureRequired(source);
  const capturedAt = new Date().toISOString();
  const parent = join(destination, 'captures');
  await guardPath(parent, { createDirectories: true });
  const id = randomUUID();
  const directory = join(parent, id);
  const staging = await mkdtemp(join(parent, '.pending-'));
  const files = [];
  async function addOptional(path, name, options) {
    const bytes = await readOptional(path, options);
    if (bytes !== null) files.push(await writeCaptured(staging, name, bytes));
  }
  try {
    for (const [index, name] of requiredFiles.entries()) files.push(await writeCaptured(staging, name, required[index]));
    await addOptional(pathFor(source, 'local-coordinator/pause.json'), 'local-coordinator/pause.json');
    await addOptional(pathFor(source, 'local-coordinator/events.jsonl'), 'local-coordinator/events.jsonl', { json: false });
    for (const name of await questionFiles(source)) await addOptional(pathFor(source, name), name);
    if (shutdown) for (const name of shutdownFiles) await addOptional(pathFor(shutdown, name), `windows-shutdown/${name}`);
    if (observation) await addOptional(observation, 'trello/observations.json');
    for (const receipt of receipts) files.push(await writeCaptured(staging, receipt.name, await readStable(receipt.source), receipt.source));
    if (sqlite) files.push(await captureSqlite(staging, sqlite));

    const manifest = { id, directory, capturedAt, files };
    await writeCaptured(staging, 'manifest.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
    await rename(staging, directory);
    return manifest;
  } catch (error) {
    if (dirname(staging) === parent && basename(staging).startsWith('.pending-')) await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
