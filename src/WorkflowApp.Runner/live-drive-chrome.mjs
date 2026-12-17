import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';

const profileName = 'Dario';
const account = 'darioravello@gmail.com';
const driveId = /^[A-Za-z0-9_-]{10,100}$/;
const digest = /^[a-f0-9]{64}$/;
const transferName = /^(?:2\.02\.\d{3}(?:-lts)?\.jar|XGestion2_Installer\.exe)$/;
const helper = fileURLToPath(new URL('./Invoke-DriveChrome.ps1', import.meta.url));

const samePath = (left, right) => relative(left, right) === '';
const attemptKey = (fileId, sha256) => createHash('sha256').update(JSON.stringify([fileId, sha256])).digest('hex');

async function durableJson(path, body) {
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(JSON.stringify(body), 'utf8');
    await file.sync();
  } finally {
    await file.close();
  }
}

async function ordinaryFolder(path) {
  await mkdir(path, { recursive: true });
  if (!samePath(path, await realpath(path)) || !(await lstat(path)).isDirectory())
    throw new Error('LIVE_DRIVE_CHROME_STATE');
}

async function exists(path) {
  try { await lstat(path); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function checkSource(path, sizeBytes, sha256) {
  const info = await lstat(path);
  if (!info.isFile() || info.size !== sizeBytes || !samePath(path, await realpath(path)))
    throw new Error('LIVE_DRIVE_CHROME_ARTIFACT');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  if (hash.digest('hex') !== sha256) throw new Error('LIVE_DRIVE_CHROME_ARTIFACT');
}

// The helper can select a file only after the parent creates the durable approval
// marker for that exact attempt. A lost helper response never authorizes replay.
async function runChrome({ requestPath, request, powershell, approve }) {
  const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-STA', '-File', helper,
    '-RequestPath', requestPath], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] });
  let finished = false;
  let exitCode = null;
  child.once('error', () => { finished = true; });
  child.once('exit', code => { exitCode = code; finished = true; });
  try {
    const deadline = Date.now() + 135_000;
    let approved = false;
    while (!finished && Date.now() < deadline) {
      if (!approved && await exists(request.readyPath)) {
        await approve(JSON.parse(await readFile(request.readyPath, 'utf8')));
        approved = true;
      }
      await pause(250);
    }
    if (!approved || exitCode !== 0) {
      const boundary = approved ? 'LIVE_DRIVE_CHROME_UPLOAD_UNCERTAIN' : 'LIVE_DRIVE_CHROME_UNAVAILABLE';
      throw new Error(boundary);
    }
  } finally {
    if (!finished) child.kill();
  }
}

export function createChromeDriveWriter({ stateDir, userDataDir, chromeExecutable, powershell, verifyAuthority,
  bridge = runChrome }) {
  if (![stateDir, userDataDir, chromeExecutable, powershell].every(value => isAbsolute(value ?? '')) ||
      basename(chromeExecutable).toLowerCase() !== 'chrome.exe' || typeof verifyAuthority !== 'function')
    throw new Error('LIVE_DRIVE_CHROME_CONFIG');

  async function profileDirectory() {
    const path = join(userDataDir, 'Local State');
    if (!samePath(path, await realpath(path)) || (await stat(path)).size > 25 * 1024 * 1024)
      throw new Error('LIVE_DRIVE_CHROME_PROFILE');
    const settings = JSON.parse(await readFile(path, 'utf8'));
    const matches = Object.entries(settings.profile?.info_cache ?? {}).filter(([directory, details]) =>
      /^(?:Default|Profile \d{1,4})$/.test(directory) && details.name === profileName && details.user_name === account);
    if (matches.length !== 1) throw new Error('LIVE_DRIVE_CHROME_PROFILE');
    return matches[0][0];
  }

  const approved = ({ fileId, expectedSha256 }) => join(stateDir, attemptKey(fileId, expectedSha256), 'approval.json');
  async function canRetry({ fileId, expectedSha256 }) {
    if (!driveId.test(fileId) || !digest.test(expectedSha256)) return false;
    return !await exists(approved({ fileId, expectedSha256 }));
  }

  return {
    canRetry,
    async profile() { await profileDirectory(); return profileName; },
    async replaceVersion({ fileId, folderId, fileName, path, sizeBytes, expectedSha256,
      expectedBaselineSha256, baselineVersion, confirmBaseline }) {
      if (!driveId.test(fileId) || !driveId.test(folderId) || !transferName.test(fileName) ||
          !isAbsolute(path ?? '') || basename(path) !== fileName || !Number.isSafeInteger(sizeBytes) || sizeBytes < 1 ||
          !digest.test(expectedSha256) || !digest.test(expectedBaselineSha256) || !/^\d+$/.test(baselineVersion) ||
          typeof confirmBaseline !== 'function') throw new Error('LIVE_DRIVE_CHROME_SCOPE');
      const scope = { fileId, folderId, fileName, expectedSha256 };
      const directory = join(stateDir, attemptKey(fileId, expectedSha256));
      await ordinaryFolder(directory);
      if (!await canRetry(scope)) throw new Error('LIVE_DRIVE_CHROME_UPLOAD_UNCERTAIN');
      if (!await verifyAuthority()) throw new Error('LIVE_RELEASE_AUTHORITY_REQUIRED');
      const profileDirectoryName = await profileDirectory();
      const nonce = randomUUID();
      const requestPath = join(directory, nonce + '-request.json');
      const request = { ...scope, chromeExecutable, userDataDir, profileDirectoryName, profile: profileName, account,
        path, sizeBytes, nonce, readyPath: join(directory, nonce + '-ready.json'), approvalPath: approved(scope) };
      await durableJson(requestPath, request);
      await bridge({ requestPath, request, powershell, async approve(ready) {
        if (ready?.nonce !== nonce || ready.fileId !== fileId || ready.folderId !== folderId ||
            ready.profile !== profileName || ready.account !== account)
          throw new Error('LIVE_DRIVE_CHROME_SCOPE');
        await checkSource(path, sizeBytes, expectedSha256);
        if (!await verifyAuthority()) throw new Error('LIVE_RELEASE_AUTHORITY_REQUIRED');
        if (!await confirmBaseline()) throw new Error('LIVE_DRIVE_TARGET_CHANGED');
        await durableJson(request.approvalPath, { ...scope, nonce, expectedBaselineSha256, baselineVersion });
      } });
    },
  };
}
