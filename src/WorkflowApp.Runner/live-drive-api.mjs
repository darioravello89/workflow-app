import { createRequire } from 'node:module';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { addAbortSignal } from 'node:stream';
import { pathToFileURL } from 'node:url';

const mib = 1024 * 1024;
const rangesInFlight = 3;
const header = (response, name) => response.headers?.get?.(name) ?? response.headers?.[name];

async function readRange(get, params, { start, end, size, timeoutMs, batchSignal }) {
  const signal = AbortSignal.any([batchSignal, AbortSignal.timeout(timeoutMs)]);
  const response = await get(params, { responseType: 'stream', timeout: timeoutMs, signal,
    headers: { Range: `bytes=${start}-${end}`, 'Accept-Encoding': 'identity' } });
  const length = end - start + 1;
  const encoding = header(response, 'content-encoding');
  const lengthHeader = header(response, 'content-length');
  if (response.status !== 206 || header(response, 'content-range') !== `bytes ${start}-${end}/${size}` ||
      encoding && encoding !== 'identity' || lengthHeader != null && Number(lengthHeader) !== length) {
    response.data?.destroy?.();
    throw new Error('LIVE_DRIVE_RANGE_RESPONSE');
  }
  const body = addAbortSignal(signal, response.data);
  const bytes = Buffer.allocUnsafe(length);
  let received = 0;
  for await (const chunk of body) {
    if (!(chunk instanceof Uint8Array) || received + chunk.length > length) throw new Error('LIVE_DRIVE_RANGE_SIZE');
    bytes.set(chunk, received);
    received += chunk.length;
  }
  if (received !== length) throw new Error('LIVE_DRIVE_RANGE_SIZE');
  return bytes;
}

async function* byRange(get, params, size, rangeBytes, timeoutMs) {
  let start = 0;
  while (start < size) {
    const abort = new AbortController();
    const requests = [];
    while (requests.length < rangesInFlight && start < size) {
      const end = Math.min(start + rangeBytes, size) - 1;
      requests.push(readRange(get, params, { start, end, size, timeoutMs, batchSignal: abort.signal }));
      start = end + 1;
    }
    let chunks;
    try { chunks = await Promise.all(requests); }
    catch (error) {
      abort.abort();
      await Promise.allSettled(requests);
      throw error;
    }
    yield* chunks;
  }
}

export function createDriveReadTransport(get, { mediaTimeoutMs = 240_000, rangeThresholdBytes = 256 * mib,
  rangeBytes = 16 * mib, rangeTimeoutMs = 120_000 } = {}) {
  // The caller reads metadata immediately before and after hashing the media.
  const sizes = new Map();
  return {
    async metadata(fileId) {
      const { data } = await get({ fileId, fields: 'id,name,size,sha256Checksum,parents,version,headRevisionId',
        supportsAllDrives: true }, { timeout: 25_000 });
      sizes.set(fileId, Number(data?.size));
      return data;
    },
    async media(fileId) {
      const params = { fileId, alt: 'media', supportsAllDrives: true };
      const size = sizes.get(fileId);
      if (Number.isSafeInteger(size) && size > rangeThresholdBytes)
        return byRange(get, params, size, rangeBytes, rangeTimeoutMs);
      return (await get(params, { responseType: 'stream', timeout: mediaTimeoutMs })).data;
    },
  };
}

// Use the existing OAuth configuration only to read metadata and download.
export async function createOfficialDriveReader({ packageRoot, envPath, javaProjectRoot, mediaTimeoutMs = 240_000 }) {
  if (![packageRoot, envPath, javaProjectRoot].every(path => isAbsolute(path ?? '')) ||
      !Number.isSafeInteger(mediaTimeoutMs) || mediaTimeoutMs < 240_000 || mediaTimeoutMs > 900_000)
    throw new Error('LIVE_DRIVE_READER_CONFIG');
  const root = await realpath(packageRoot);
  if (!root.replaceAll('\\', '/').endsWith('/tools/xgestion-release-mcp'))
    throw new Error('LIVE_DRIVE_RELEASE_PACKAGE_REQUIRED');
  const req = createRequire(join(root, 'package.json'));
  const { tsImport } = req('tsx/esm/api');
  const [{ loadEnv }, { GoogleAuthService }] = await Promise.all(
    ['config/env', 'services/google-auth.service'].map(name =>
      tsImport(pathToFileURL(join(root, 'src', name + '.ts')).href, import.meta.url)));
  const settings = req('dotenv').parse(await readFile(envPath));
  const { GOOGLE_DRIVE_CREDENTIALS_PATH: credentials, GOOGLE_DRIVE_TOKEN_PATH: token } = settings;
  if (!credentials || !token) throw new Error('LIVE_DRIVE_READER_CREDENTIALS_REQUIRED');
  const env = loadEnv({ ...process.env, ENV_FILE: envPath, JAVA_PROJECT_PATH: javaProjectRoot,
    GOOGLE_DRIVE_ENABLED: 'true', GOOGLE_DRIVE_CREDENTIALS_PATH: resolve(dirname(envPath), credentials),
    GOOGLE_DRIVE_TOKEN_PATH: resolve(dirname(envPath), token) });
  const auth = await new GoogleAuthService().create(env);
  const drive = req('googleapis').google.drive({ version: 'v3', auth });
  return createDriveReadTransport((params, options) => drive.files.get(params, options), { mediaTimeoutMs });
}
