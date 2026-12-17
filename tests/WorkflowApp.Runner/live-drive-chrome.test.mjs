import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createChromeDriveWriter } from '../../src/WorkflowApp.Runner/live-drive-chrome.mjs';
import { createLiveDrive } from '../../src/WorkflowApp.Runner/live-drive.mjs';

const target = { id: 'CanonicalFileID', folderId: 'CanonicalFolderID', name: '2.02.189.jar',
  baselineSha256: '1'.repeat(64) };
const sha256 = createHash('sha256').update('sealed jar').digest('hex');
const snapshot = { id: target.id, name: target.name, parents: [target.folderId], version: '9',
  sha256Checksum: target.baselineSha256, size: '7' };
const state = { commit: 'a'.repeat(40), targets: { 'jar-drive': target.id } };
const dario = { profile: 'Dario', account: 'darioravello@gmail.com', fileId: target.id, folderId: target.folderId };

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'workflow-drive-chrome-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const userDataDir = join(directory, 'profile');
  await mkdir(userDataDir);
  await writeFile(join(userDataDir, 'Local State'), JSON.stringify({ profile: { info_cache: {
    'Profile 2': { name: 'Dario', user_name: dario.account },
  } } }));
  const path = join(directory, target.name);
  await writeFile(path, 'sealed jar');
  const artifact = { path, sha256, sizeBytes: Buffer.byteLength('sealed jar') };
  const config = { stateDir: join(directory, 'state'), userDataDir, chromeExecutable: resolve('chrome.exe'),
    powershell: resolve('powershell.exe') };
  return { artifact, config };
}

test('rechecks the exact Drive baseline after Chrome verifies the account and alias', async t => {
  const { artifact, config } = await fixture(t);
  let metadata = { ...snapshot };
  const chrome = createChromeDriveWriter({ ...config, verifyAuthority: async () => true,
    bridge: async ({ request, approve }) => {
      metadata = { ...metadata, version: '10' };
      await approve({ ...dario, nonce: request.nonce });
    } });
  const drive = createLiveDrive({ reader: { metadata: async () => metadata },
    chrome, targets: { 'jar-drive': target } });
  await drive.observe('jar-drive', state, artifact);
  await assert.rejects(drive.apply('jar-drive', state, artifact), /LIVE_DRIVE_TARGET_CHANGED/);
  assert.equal(await chrome.canRetry({ fileId: target.id, expectedSha256: sha256 }), true);
});

test('persists the approved boundary, then independently recovers an uncertain upload', async t => {
  const { artifact, config } = await fixture(t);
  let metadata = { ...snapshot };
  let submits = 0;
  const chrome = createChromeDriveWriter({ ...config, verifyAuthority: async () => true,
    bridge: async ({ request, approve }) => {
      await approve({ ...dario, nonce: request.nonce });
      assert.equal(JSON.parse(await readFile(request.approvalPath)).nonce, request.nonce);
      submits++;
      throw new Error('The upload response was lost');
    } });
  const drive = createLiveDrive({ reader: { metadata: async () => metadata, media: async () => [Buffer.from('sealed jar')] },
    chrome, targets: { 'jar-drive': target } });
  assert.deepEqual(await drive.observe('jar-drive', state, artifact), { state: 'absent', safeToRetry: true });
  await assert.rejects(drive.apply('jar-drive', state, artifact), /response was lost/);
  assert.deepEqual(await drive.observe('jar-drive', state, artifact), { state: 'absent', safeToRetry: false });
  await assert.rejects(drive.apply('jar-drive', state, artifact), /uncertain|UNCERTAIN/);
  metadata = { ...metadata, version: '10', sha256Checksum: sha256, size: String(artifact.sizeBytes) };
  const observed = await drive.observe('jar-drive', state, artifact);
  assert.equal(observed.state, 'applied');
  assert.equal(observed.receipt.readBackVerified, true);
  assert.equal(submits, 1);
});

test('stops before selecting a file when Chrome identifies a different signed-in account', async t => {
  const { artifact, config } = await fixture(t);
  const chrome = createChromeDriveWriter({ ...config, verifyAuthority: async () => true,
    bridge: ({ request, approve }) => approve({ ...dario, account: 'other@example.com', nonce: request.nonce }) });
  const drive = createLiveDrive({ reader: { metadata: async () => snapshot }, chrome, targets: { 'jar-drive': target } });
  await assert.rejects(drive.apply('jar-drive', state, artifact), /LIVE_DRIVE_CHROME_SCOPE/);
  assert.equal(await chrome.canRetry({ fileId: target.id, expectedSha256: sha256 }), true);
});
