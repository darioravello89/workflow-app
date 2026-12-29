import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const branchPattern = /^release\/(\d{3}(?:-lts)?)$/;
const receiptPattern = /^2\.02\.(\d{3}(?:-lts)?)\.jar\.publicacion\.json$/;
const commitPattern = /^[a-f0-9]{40}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const idPattern = /^[a-f0-9]{24}$/;
const samePath = (a, b) => relative(a, b) === '';
const unverified = () => new Error('LIVE_RUNTIME_JAR_UNVERIFIED');

export function publishedJarName(branch) {
  const match = branchPattern.exec(branch ?? '');
  return match ? `2.02.${match[1]}.jar` : null;
}

export function liveRuntimeDirectory(stateDir) {
  if (process.platform === 'win32' && process.env.LOCALAPPDATA &&
      samePath(stateDir, join(process.env.LOCALAPPDATA, 'WorkflowApp', 'live'))) return 'C:/XGESTION2';
}

async function runtimeRoot(path) {
  if (!isAbsolute(path ?? '')) throw unverified();
  const root = await realpath(path);
  if (!samePath(path, root) || !(await lstat(path)).isDirectory()) throw unverified();
  return root;
}

async function fileInfo(path) {
  const stat = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || !samePath(path, await realpath(path)))) throw unverified();
  return stat;
}

const sameFile = (first, last) => !first || !last ? first === last :
  ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every(field => first[field] === last[field]);

async function fingerprint(path, info) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  if (!sameFile(info, await fileInfo(path))) throw unverified();
  return hash.digest('hex');
}

export async function verifyPublishedJarFile(path, receipt) {
  const info = await fileInfo(path);
  return Boolean(info && info.size === receipt.sizeBytes && await fingerprint(path, info) === receipt.sha256);
}

export async function readRuntimeReceipt(runtimeDirectory, branch) {
  const name = publishedJarName(branch);
  if (!name) throw unverified();
  const root = await runtimeRoot(runtimeDirectory);
  const path = join(root, `${name}.publicacion.json`);
  const info = await fileInfo(path);
  if (!info || info.size > 16 * 1024) return null;
  const receipt = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  if (!sameFile(info, await fileInfo(path)) || receipt?.schemaVersion !== 1 || receipt.file !== name ||
      receipt.branch !== branch || !commitPattern.test(receipt.commit ?? '') || !digestPattern.test(receipt.sha256 ?? '') ||
      !Number.isSafeInteger(receipt.sizeBytes) || receipt.sizeBytes < 1 ||
      ![receipt.delivery?.cardId, receipt.delivery?.entryActionId].every(value => idPattern.test(value ?? '')) ||
      !receipt.drive?.fileId || !receipt.drive.revision || receipt.drive.readBackVerified !== true ||
      typeof receipt.ftps?.path !== 'string' || !receipt.ftps.path.startsWith('/') || receipt.ftps.readBackVerified !== true ||
      (receipt.journalSequence !== undefined &&
        (!Number.isSafeInteger(receipt.journalSequence) || receipt.journalSequence < 1))) return null;
  return { receipt, jarPath: join(root, name) };
}

export async function runtimeReceiptBranches(runtimeDirectory) {
  const root = await runtimeRoot(runtimeDirectory);
  return (await readdir(root)).flatMap(name => {
    const match = receiptPattern.exec(name);
    return match ? [`release/${match[1]}`] : [];
  });
}

async function backupJar(stateDir, destination, name, oldHash, sizeBytes) {
  const dir = join(stateDir, 'runtime-backups', name);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!samePath(dir, await realpath(dir))) throw unverified();
  const backup = join(dir, `${oldHash}.jar`);
  await copyFile(destination, backup, constants.COPYFILE_EXCL).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
  if (!await verifyPublishedJarFile(backup, { sha256: oldHash, sizeBytes })) throw unverified();
}

export async function archivePublishedJar({ stateDir, runtimeDirectory, source, receipt }) {
  const root = await runtimeRoot(runtimeDirectory);
  const name = publishedJarName(receipt.branch);
  if (!name || receipt.file !== name || !isAbsolute(source ?? '')) throw unverified();
  const destination = join(root, name);
  const sidecar = `${destination}.publicacion.json`;
  const originalSidecar = await fileInfo(sidecar);
  const previous = await readRuntimeReceipt(root, receipt.branch).catch(error => {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  });
  const existing = await fileInfo(destination);
  const existingHash = existing && await fingerprint(destination, existing);
  const alreadyCopied = existingHash === receipt.sha256 && existing.size === receipt.sizeBytes;
  const { recordedAt, ...saved } = previous?.receipt ?? {};
  if (alreadyCopied && isDeepStrictEqual(saved, receipt)) return;

  const stage = await mkdtemp(join(root, '.workflow-jar-'));
  try {
    const stagedJar = join(stage, name);
    const stagedReceipt = join(stage, `${name}.publicacion.json`);
    if (!alreadyCopied) {
      const sourceInfo = await fileInfo(source);
      if (!sourceInfo || sourceInfo.size !== receipt.sizeBytes) throw unverified();
      await copyFile(source, stagedJar, constants.COPYFILE_EXCL);
      if (!sameFile(sourceInfo, await fileInfo(source)) || !await verifyPublishedJarFile(stagedJar, receipt)) throw unverified();
      if (existing) await backupJar(stateDir, destination, name, existingHash, existing.size);
    }
    await writeFile(stagedReceipt, `${JSON.stringify({ ...receipt, recordedAt: new Date().toISOString() }, null, 2)}\n`,
      { flag: 'wx', flush: true });
    if (!sameFile(originalSidecar, await fileInfo(sidecar)) || !sameFile(existing, await fileInfo(destination))) throw unverified();
    if (!alreadyCopied) await rename(stagedJar, destination);
    await rename(stagedReceipt, sidecar);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
