import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { basename, isAbsolute, relative, sep } from 'node:path';

const requiredChecks = ['deployment-policy', 'php-syntax'];
const digest = /^[a-f0-9]{64}$/;

async function sealedFile(root, path, sha256, parse = false) {
  if (!isAbsolute(path ?? '') || !digest.test(sha256 ?? '')) throw new Error('PORTAL_LAB_PROOF');
  const pathFromRoot = relative(root, path);
  if (!pathFromRoot || isAbsolute(pathFromRoot) || pathFromRoot === '..' || pathFromRoot.startsWith(`..${sep}`) ||
    !(await lstat(path)).isFile() || relative(await realpath(path), path) !== '') throw new Error('PORTAL_LAB_PROOF');
  const hash = createHash('sha256');
  if (parse) {
    const bytes = await readFile(path);
    if (hash.update(bytes).digest('hex') !== sha256) throw new Error('PORTAL_LAB_PROOF');
    return JSON.parse(bytes.toString('utf8'));
  }
  for await (const part of createReadStream(path)) hash.update(part);
  if (hash.digest('hex') !== sha256) throw new Error('PORTAL_LAB_PROOF');
}

function complete(counts) {
  return Number.isSafeInteger(counts?.tests) && counts.tests > 0 && counts.tests === counts.executed &&
    counts.failures === 0 && counts.errors === 0 && counts.skipped === 0;
}

export async function verifyPortalValidationProof(receipt, { cacheRoot, commit }) {
  try {
    if (receipt?.schemaVersion !== 1 || receipt.commit !== commit || receipt.branch !== 'master' ||
      receipt.status !== 'passed' || receipt.teardownVerified !== true || !complete(receipt.tests) ||
      basename(receipt.nativeReceipt ?? '') !== 'receipt.json' || basename(receipt.closingReceipt ?? '') !== 'receipt.json' ||
      !digest.test(receipt.fingerprint ?? '')) return false;
    const root = await realpath(cacheRoot);
    if (relative(root, cacheRoot) !== '') return false;
    const [native, closing] = await Promise.all([
      sealedFile(root, receipt.nativeReceipt, receipt.nativeSha256, true),
      sealedFile(root, receipt.closingReceipt, receipt.closingSha256, true),
    ]);
    const coverage = native.coverageSummary || native.summary;
    if (native.status !== 'passed' || native.snapshot?.repoId !== 'portal' || native.snapshot?.branch !== 'master' ||
      native.snapshot?.commit !== commit || !complete(coverage) || coverage.executed !== receipt.tests.executed ||
      closing.status !== 'passed' || closing.inputFingerprint !== receipt.fingerprint ||
      closing.checks?.length !== requiredChecks.length || receipt.checks?.length !== requiredChecks.length) return false;
    for (const id of requiredChecks) {
      const check = closing.checks.find(item => item.id === id);
      const summary = receipt.checks.find(item => item.id === id);
      if (check?.status !== 'passed' || summary?.status !== 'passed' || check.log !== summary.log || check.sha256 !== summary.sha256) return false;
      await sealedFile(root, check.log, check.sha256);
    }
    return true;
  } catch { return false; }
}
