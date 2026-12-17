import { createHash, randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';

const scopeHeader = 'x-workflow-drive-sandbox';
const folderMimeType = 'application/vnd.google-apps.folder';
const binaryMimeType = 'application/octet-stream';
const fileFields = 'id,name,mimeType,parents,trashed,version,size,sha256Checksum,appProperties';
const maxFixtureBytes = 16 * 1024 * 1024;
const opaque = /^[a-zA-Z0-9_-]{8,128}$/;
const versionFormat = /^[1-9][0-9]{0,18}$/;
const etagFormat = /^"[\x21\x23-\x7e]{1,200}"$/;
const shaFormat = /^[a-f0-9]{64}$/;
const sizeFormat = /^(0|[1-9][0-9]{0,8})$/;

const sha256 = value => createHash('sha256').update(value).digest('hex');
const keyDigest = fields => sha256(JSON.stringify(fields));
const isSize = value => Number.isSafeInteger(value) && value >= 0 && value <= maxFixtureBytes;

function validateTarget(target, folderId) {
  if (typeof target?.operationId !== 'string' || !target.operationId.trim() ||
      !['jar-drive', 'installer-drive'].includes(target.kind) ||
      typeof target.fileId !== 'string' || !opaque.test(target.fileId) || target.fileId === folderId ||
      typeof target.name !== 'string' || !/^[\w.-]{1,120}$/.test(target.name) ||
      !['create', 'replace'].includes(target.mode) ||
      !Buffer.isBuffer(target.bytes) || !isSize(target.sizeBytes) || target.bytes.length !== target.sizeBytes) {
    throw new Error('Invalid fixed Drive sandbox target or artifact fingerprint.');
  }
  const bytes = Buffer.from(target.bytes);
  if (sha256(bytes) !== target.sha256)
    throw new Error('Invalid fixed Drive sandbox target or artifact fingerprint.');
  const baseline = target.baseline;
  if (target.mode === 'replace' ? (
    typeof baseline?.version !== 'string' || !versionFormat.test(baseline.version) ||
    typeof baseline.etag !== 'string' || !etagFormat.test(baseline.etag) ||
    typeof baseline.sha256 !== 'string' || !shaFormat.test(baseline.sha256) || !isSize(baseline.sizeBytes)
  ) : baseline != null) {
    throw new Error('Drive sandbox replacements require an exact versioned baseline.');
  }
  return {
    ...target,
    bytes,
    baseline: baseline && { ...baseline },
    marker: keyDigest(['drive-sandbox-operation-v1', target.operationId, target.kind, target.fileId]),
  };
}

async function consume(response, limit, handleChunk) {
  let sizeBytes = 0;
  for await (const chunk of response) {
    sizeBytes += chunk.length;
    if (sizeBytes > limit) throw new Error('Drive sandbox response exceeded its expected size.');
    handleChunk(chunk);
  }
  return sizeBytes;
}

async function metadataBody(response) {
  if (!response.headers['content-type']?.startsWith('application/json')) {
    response.destroy();
    throw new Error('Invalid Drive sandbox metadata response.');
  }
  const chunks = [];
  await consume(response, 32768, chunk => chunks.push(chunk));
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function multipart(metadata, bytes) {
  const boundary = 'workflow-' + randomUUID();
  const prefix = '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(metadata) + '\r\n--' + boundary + '\r\nContent-Type: ' + binaryMimeType + '\r\n\r\n';
  return {
    contentType: 'multipart/related; boundary=' + boundary,
    body: Buffer.concat([Buffer.from(prefix), bytes, Buffer.from('\r\n--' + boundary + '--\r\n')]),
  };
}

// This adapter speaks Drive v3 to a local fixture. XSoft production Drive transfers use Chrome Dario.
export function openDriveSandbox({ origin, folderId, sandboxKey, accessToken, targets } = {}) {
  if (typeof origin !== 'string' || !/^http:\/\/(?:127\.0\.0\.1|\[::1\]):[0-9]{1,5}\/?$/.test(origin))
    throw new Error('The Drive sandbox requires a literal HTTP loopback origin and port.');
  const base = new URL(origin);
  if (typeof folderId !== 'string' || !opaque.test(folderId) ||
      typeof sandboxKey !== 'string' || !opaque.test(sandboxKey) || !Array.isArray(targets))
    throw new Error('The Drive sandbox requires a fixed folder and sandbox scope.');
  if (accessToken !== undefined && (typeof accessToken !== 'string' || !/^workflow-fixture-[a-zA-Z0-9_-]{1,80}$/.test(accessToken)))
    throw new Error('The Drive sandbox accepts only a synthetic fixture credential.');

  const byOperation = new Map();
  const configuredIds = new Set();
  for (const raw of targets) {
    const target = validateTarget(raw, folderId);
    if (byOperation.has(target.operationId) || configuredIds.has(target.fileId))
      throw new Error('Duplicate fixed Drive sandbox target.');
    byOperation.set(target.operationId, target);
    configuredIds.add(target.fileId);
  }

  async function send(method, path, headers = {}, body) {
    const response = await new Promise((resolve, reject) => {
      const outgoing = httpRequest(new URL(path, base), {
        method, agent: false, signal: AbortSignal.timeout(10000),
        headers: {
          ...(accessToken ? { Authorization: 'Bearer ' + accessToken } : {}),
          [scopeHeader]: sandboxKey,
          ...headers,
        },
      }, resolve);
      outgoing.once('error', reject);
      outgoing.end(body);
    });
    if (response.headers[scopeHeader] !== sandboxKey ||
        response.statusCode >= 300 && response.statusCode < 400) {
      response.destroy();
      throw new Error('Unverified Drive sandbox response or redirect.');
    }
    return response;
  }

  async function getMetadata(fileId, fields) {
    const response = await send('GET', '/drive/v3/files/' + fileId + '?fields=' + encodeURIComponent(fields));
    if (response.statusCode !== 200 && response.statusCode !== 404) {
      response.destroy();
      throw new Error('Drive sandbox metadata could not be verified.');
    }
    const data = await metadataBody(response);
    if (response.statusCode === 404) {
      if (Array.isArray(data?.error?.errors) && data.error.errors.some(item => item?.reason === 'notFound')) return null;
      throw new Error('Drive sandbox did not prove absence of the requested ID.');
    }
    return { data, etag: response.headers.etag };
  }

  function fileState(result, target) {
    const data = result?.data;
    const marker = data?.appProperties?.workflowOperation ?? null;
    if (data?.id !== target.fileId || data.name !== target.name || data.trashed !== false ||
        data.mimeType !== binaryMimeType || data.appProperties?.workflowSandbox !== sandboxKey ||
        !Array.isArray(data.parents) || data.parents.length !== 1 || data.parents[0] !== folderId ||
        typeof data.version !== 'string' || !versionFormat.test(data.version) ||
        typeof result.etag !== 'string' || !etagFormat.test(result.etag) ||
        typeof data.size !== 'string' || !sizeFormat.test(data.size) || !isSize(Number(data.size)) ||
        (data.sha256Checksum !== undefined && (typeof data.sha256Checksum !== 'string' || !shaFormat.test(data.sha256Checksum))) ||
        (marker !== null && (typeof marker !== 'string' || !shaFormat.test(marker)))) {
      throw new Error('Unverified Drive sandbox file identity or metadata.');
    }
    return {
      version: data.version, etag: result.etag,
      sizeBytes: Number(data.size), sha256: data.sha256Checksum ?? null,
      marker,
    };
  }

  async function verifyFile(target, file) {
    const response = await send('GET', '/drive/v3/files/' + target.fileId + '?alt=media', { 'If-Match': file.etag });
    if (response.statusCode !== 200 || 'content-range' in response.headers) {
      response.destroy();
      throw new Error('Drive sandbox did not return a full download.');
    }
    const hash = createHash('sha256');
    const sizeBytes = await consume(response, file.sizeBytes, chunk => hash.update(chunk));
    const contentSha = hash.digest('hex');
    const after = fileState(await getMetadata(target.fileId, fileFields), target);
    if (JSON.stringify(after) !== JSON.stringify(file) || sizeBytes !== file.sizeBytes ||
        (file.sha256 !== null && file.sha256 !== contentSha)) {
      throw new Error('Drive sandbox changed during full readback.');
    }
    return contentSha;
  }

  function targetFor(operation) {
    const target = byOperation.get(operation?.id);
    return target?.kind === operation?.kind ? target : null;
  }

  async function observe(operation) {
    const target = targetFor(operation);
    if (!target) return { state: 'unknown' };
    try {
      const folder = (await getMetadata(folderId, 'id,mimeType,trashed,appProperties'))?.data;
      if (folder?.id !== folderId || folder.mimeType !== folderMimeType || folder.trashed !== false ||
          folder.appProperties?.workflowSandbox !== sandboxKey) return { state: 'unknown' };

      const metadata = await getMetadata(target.fileId, fileFields);
      if (!metadata) return { state: target.mode === 'create' ? 'absent' : 'unknown' };
      const current = fileState(metadata, target);
      const checksum = await verifyFile(target, current);
      const initial = target.baseline;
      if (current.marker === target.marker && checksum === target.sha256 && current.sizeBytes === target.sizeBytes &&
          (!initial || BigInt(current.version) > BigInt(initial.version))) {
        const digest = keyDigest(['drive-sandbox-receipt-v1', sandboxKey, folderId, target.fileId,
          target.marker, current.version, current.etag, checksum, current.sizeBytes]);
        return { state: 'applied', receipt: { operationId: target.operationId, digest } };
      }
      if (initial && current.marker !== target.marker && current.version === initial.version &&
          current.etag === initial.etag && checksum === initial.sha256 && current.sizeBytes === initial.sizeBytes)
        return { state: 'absent' };
    } catch {
      // Connectivity, inconsistent metadata, and invalid bytes cannot prove absence.
    }
    return { state: 'unknown' };
  }

  return {
    observe,
    async apply(operation) {
      const target = targetFor(operation);
      if (!target || (await observe(operation)).state !== 'absent')
        throw new Error('The Drive sandbox operation is not verified absent.');
      const create = target.mode === 'create';
      const metadata = {
        ...(create ? { id: target.fileId, name: target.name, parents: [folderId] } : {}),
        appProperties: { workflowSandbox: sandboxKey, workflowOperation: target.marker },
      };
      const upload = multipart(metadata, target.bytes);
      const path = '/upload/drive/v3/files' + (create ? '' : '/' + target.fileId) + '?uploadType=multipart';
      const response = await send(create ? 'POST' : 'PATCH', path, {
        'Content-Type': upload.contentType, 'Content-Length': upload.body.length,
        ...(target.baseline ? { 'If-Match': target.baseline.etag } : {}),
      }, upload.body);
      response.destroy();
      if (response.statusCode < 200 || response.statusCode >= 300)
        throw new Error('The conditional Drive sandbox upload did not complete. Read back before retrying.');
    },
  };
}
