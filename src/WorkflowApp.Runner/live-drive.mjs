import { createHash } from 'node:crypto';

const fileId = /^[A-Za-z0-9_-]{10,100}$/;
const hashPattern = /^[a-f0-9]{64}$/;
const unknown = { state: 'unknown' };

function identity(file, target) {
  return file?.id === target.id && file.name === target.name && Array.isArray(file.parents) &&
    file.parents.includes(target.folderId) && typeof file.version === 'string' && Boolean(file.version);
}

async function downloaded(media, artifact) {
  let size = 0;
  const hash = createHash('sha256');
  for await (const bytes of media) {
    size += bytes.length;
    if (size > artifact.sizeBytes) return false;
    hash.update(bytes);
  }
  return size === artifact.sizeBytes && hash.digest('hex') === artifact.sha256;
}

// Reads use the official API. The sole supported writer is the verified
// Chrome profile, which changes the version of an existing file.
export function createLiveDrive({ reader, chrome, targets }) {
  for (const target of Object.values(targets)) {
    if (!fileId.test(target.id ?? '') || !fileId.test(target.folderId ?? '') ||
      !/^[A-Za-z0-9_.-]{1,120}$/.test(target.name ?? '') ||
      !hashPattern.test(target.baselineSha256 ?? '')) throw new Error('LIVE_DRIVE_TARGET_INVALID');
  }
  const checked = new Map();

  async function observe(step, scope, artifact) {
    const target = targets[step];
    if (!target || target.id !== scope.targets[step] || !artifact) return unknown;
    const metadata = await reader.metadata(target.id);
    if (!identity(metadata, target)) return unknown;
    if (metadata.sha256Checksum !== artifact.sha256 || Number(metadata.size) !== artifact.sizeBytes) {
      if (metadata.sha256Checksum !== target.baselineSha256) return unknown;
      return { state: 'absent', safeToRetry: Boolean(await chrome?.canRetry?.({
        fileId: target.id, expectedSha256: artifact.sha256,
      })) };
    }

    const signature = [target.id, metadata.version, artifact.sha256, artifact.sizeBytes].join(':');
    if (!checked.has(signature)) {
      if (!await downloaded(await reader.media(target.id), artifact)) return unknown;
      const after = await reader.metadata(target.id);
      if (!identity(after, target) || after.version !== metadata.version || after.sha256Checksum !== artifact.sha256)
        return unknown;
      checked.set(signature, true);
    }
    return { state: 'applied', receipt: { commit: scope.commit, sha256: artifact.sha256,
      sizeBytes: artifact.sizeBytes, destination: target.id, readBackVerified: true,
      revision: metadata.headRevisionId ?? metadata.version,
      url: `https://drive.google.com/file/d/${target.id}/view` } };
  }

  return {
    observe,
    async apply(step, scope, artifact) {
      if (!chrome || await chrome.profile() !== 'Dario') throw new Error('LIVE_DRIVE_CHROME_REQUIRED');
      const target = targets[step];
      const available = await observe(step, scope, artifact);
      if (available.state !== 'absent') throw new Error('LIVE_DRIVE_TARGET_CHANGED');
      const baseline = await reader.metadata(target.id);
      if (!identity(baseline, target) || baseline.sha256Checksum !== target.baselineSha256)
        throw new Error('LIVE_DRIVE_TARGET_CHANGED');
      const options = { fileId: target.id, fileName: target.name, path: artifact.path,
        expectedSha256: artifact.sha256, expectedBaselineSha256: target.baselineSha256 };
      if (!chrome.canRetry) return chrome.replaceVersion(options);
      return chrome.replaceVersion({ ...options, folderId: target.folderId, sizeBytes: artifact.sizeBytes,
        baselineVersion: baseline.version, async confirmBaseline() {
          const latest = await reader.metadata(target.id);
          return identity(latest, target) && latest.version === baseline.version &&
            latest.sha256Checksum === target.baselineSha256 && latest.size === baseline.size;
        } });
    },
    enabled: Boolean(chrome),
  };
}
