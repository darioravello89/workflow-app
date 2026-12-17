import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectLtsClosure } from '../../src/WorkflowApp.Runner/closure.mjs';

const owner = { owner: 'fixture', cardId: 'a'.repeat(24), cycleId: 'cycle-a', branch: 'release/189-lts', commit: 'a'.repeat(40) };
const commentId = 'b'.repeat(24);
const moveId = 'c'.repeat(24);
const jar = { verified: true, outsideCheckout: true, commit: owner.commit, branch: owner.branch, sha256: 'a'.repeat(64), sizeBytes: 10 };
const installer = { ...jar, sha256: 'b'.repeat(64), sizeBytes: 11, embeddedPayloadVerified: true, sourceJarSha256: jar.sha256 };
const closure = { ...owner, completeDelivery: true, phase: 'delivered', jar, installer, jarDriveReceipt: 'jar-drive',
  jarFtpsReceipt: 'jar-ftps', qaReceipt: 'qa', trelloFinalReceipt: 'trello', installerPublicationReceipt: 'installer-pub' };
const transfer = bytes => ({ status: 'verified', commit: bytes.commit, sha256: bytes.sha256, sizeBytes: bytes.sizeBytes });

test('keeps independently verified effects and flags only the missing destination', async () => {
  const receipts = {
    'jar-drive': { ...transfer(jar), fileId: 'jar-id', profile: 'Dario', uiUploadObserved: 'Subido; misma versión' },
    'jar-ftps': transfer(jar),
    qa: { cardId: owner.cardId, commit: owner.commit, sha256: jar.sha256, deliveryVerified: true,
      qaVerified: true, commentId, listId: 'qa-list' },
    trello: { cardId: `ari:cloud:trello::card/workspace/${'d'.repeat(24)}/${owner.cardId}`,
      sourceCommit: owner.commit, singleTextFence: true, commentId: `ari:cloud:trello::action/${commentId}`,
      deliveredToQaMove: { id: `ari:cloud:trello::action/${moveId}`, type: 'updateCard', listAfter: { id: 'qa-list' } } },
    'installer-pub': { ...transfer(installer), branch: owner.branch, artifactId: 'installer',
      driveVerified: true, ftpsVerified: true, driveReceipt: 'installer-drive', ftpsReceipt: 'installer-ftps' },
    'installer-drive': { ...transfer(installer), profile: 'Dario', fileId: 'installer-id', uploadObserved: true },
    'installer-ftps': { ...transfer(installer), sha256: 'c'.repeat(64) },
  };
  const projected = await projectLtsClosure(owner, closure, async ref => receipts[ref]);
  const effects = Object.fromEntries(projected.map(item => [item.key.split(':').at(-1), item.state]));
  assert.deepEqual(effects, { 'jar-seal': 'verified-local', 'jar-drive': 'verified-local', 'jar-ftps': 'verified-local',
    'qa-comment': 'verified-local', 'qa-move': 'verified-local', 'installer-seal': 'verified-local',
    'installer-drive': 'verified-local', 'installer-ftps': 'uncertain' });
  assert.ok(projected.every(item => item.details.providerReadback === 'required'));
  assert.deepEqual(await projectLtsClosure(owner, { ...closure, commit: 'f'.repeat(40) }, async () => assert.fail()), []);
});
