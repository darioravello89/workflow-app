import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createLiveDrive } from '../../src/WorkflowApp.Runner/live-drive.mjs';

const bytes = Buffer.from('synthetic package');
const artifact = { sha256: createHash('sha256').update(bytes).digest('hex'), sizeBytes: bytes.length, path: 'sealed' };
const step = 'jar-drive';
const target = { id: 'fixture-file-identifier', folderId: 'fixture-folder-identifier',
  name: '2.02.189-lts.jar', baselineSha256: 'a'.repeat(64) };
const scope = { commit: 'c'.repeat(40), targets: { [step]: target.id } };
const meta = (sha256Checksum) => ({ id: target.id, parents: [target.folderId], name: target.name,
  version: '17', size: String(artifact.sizeBytes), sha256Checksum });

test('publishes an existing Drive alias only through Dario after rechecking the baseline', async () => {
  let current = meta(target.baselineSha256);
  let transfers = 0;
  const reader = { metadata: async () => current, media: async () => [bytes] };
  const chrome = { profile: async () => 'Dario', async replaceVersion(request) {
    assert.equal(request.fileId, target.id);
    assert.equal(request.path, artifact.path);
    transfers++;
    current = meta(artifact.sha256);
  } };
  const drive = createLiveDrive({ reader, chrome, targets: { [step]: target } });
  assert.equal((await drive.observe(step, scope, artifact)).state, 'absent');
  await drive.apply(step, scope, artifact);
  assert.equal((await drive.observe(step, scope, artifact)).receipt.readBackVerified, true);
  await assert.rejects(drive.apply(step, scope, artifact), /TARGET_CHANGED/);
  assert.equal(transfers, 1);
});

test('refuses another profile, changed baseline, and checksum metadata without matching download', async () => {
  let current = meta(target.baselineSha256);
  const reader = { metadata: async () => current, media: async () => [Buffer.from('not a sealed package')] };
  const drive = createLiveDrive({ reader, targets: { [step]: target },
    chrome: { profile: async () => 'Persona 2', replaceVersion: () => assert.fail('wrong profile') } });
  await assert.rejects(drive.apply(step, scope, artifact), /CHROME_REQUIRED/);
  current = meta('d'.repeat(64));
  assert.equal((await drive.observe(step, scope, artifact)).state, 'unknown');
  current = meta(artifact.sha256);
  assert.equal((await drive.observe(step, scope, artifact)).state, 'unknown');
});
