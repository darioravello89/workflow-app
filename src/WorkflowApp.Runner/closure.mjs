const text = value => typeof value === 'string' && value.length > 0;
const hash = (value, size) => typeof value === 'string' && value.length === size && /^[a-f0-9]+$/i.test(value);

function sealed(artifact, owner) {
  return artifact?.verified === true && artifact.outsideCheckout === true && artifact.commit === owner.commit &&
    artifact.branch === owner.branch && hash(artifact.sha256, 64) && Number.isSafeInteger(artifact.sizeBytes) && artifact.sizeBytes > 0;
}

function transferred(artifact, receipt) {
  return receipt?.status === 'verified' && receipt.commit === artifact.commit &&
    receipt.sha256 === artifact.sha256 && receipt.sizeBytes === artifact.sizeBytes;
}

function uploadObserved(value) {
  return value === true || (typeof value === 'string' && /^subid[oa]\b/i.test(value));
}

function trelloId(value, type) {
  if (hash(value, 24)) return value.toLowerCase();
  if (typeof value !== 'string') return undefined;
  const matched = type === 'card'
    ? /^ari:cloud:trello::card\/workspace\/[a-f0-9]{24}\/([a-f0-9]{24})$/i.exec(value)
    : /^ari:cloud:trello::action\/([a-f0-9]{24})$/i.exec(value);
  return matched?.[1].toLowerCase();
}

export async function projectLtsClosure(owner, closure, readReceipt) {
  if (owner.branch !== 'release/189-lts' || !text(owner.cardId) || !text(owner.cycleId) || !text(owner.owner) ||
      !hash(owner.commit, 40) || closure.owner !== owner.owner || closure.branch !== owner.branch ||
      closure.commit !== owner.commit || closure.cardId !== owner.cardId ||
      closure.phase !== 'delivered' || closure.completeDelivery !== true) return [];

  const load = async ref => text(ref) ? readReceipt(ref) : undefined;
  const [jarDrive, jarFtps, qa, trello, installerPublication] = await Promise.all([
    load(closure.jarDriveReceipt), load(closure.jarFtpsReceipt), load(closure.qaReceipt),
    load(closure.trelloFinalReceipt), load(closure.installerPublicationReceipt),
  ]);
  const [installerDrive, installerFtps] = await Promise.all([
    load(installerPublication?.driveReceipt), load(installerPublication?.ftpsReceipt),
  ]);
  const { jar, installer } = closure;
  const jarSealed = sealed(jar, owner);
  const installerSealed = jarSealed && sealed(installer, owner) && installer.embeddedPayloadVerified === true &&
    installer.sourceJarSha256 === jar.sha256;
  const qaIdentity = jarSealed && qa?.cardId === owner.cardId && qa.commit === owner.commit && qa.sha256 === jar.sha256;
  const commentId = trelloId(qa?.commentId, 'action');
  const commentVerified = qaIdentity && qa.deliveryVerified === true && trelloId(trello?.cardId, 'card') === qa.cardId &&
    trello.sourceCommit === qa.commit && trello.singleTextFence === true && commentId &&
    trelloId(trello.commentId, 'action') === commentId;
  const move = trello?.deliveredToQaMove;
  const moveId = trelloId(move?.id, 'action');
  const installerManifestMatches = installerSealed && installerPublication?.branch === owner.branch &&
    installerPublication.commit === owner.commit && installerPublication.artifactId === 'installer' &&
    installerPublication.sha256 === installer.sha256 && installerPublication.sizeBytes === installer.sizeBytes;

  const steps = [
    ['jar-seal', jarSealed],
    ['jar-drive', jarSealed && transferred(jar, jarDrive) && jarDrive.profile === 'Dario' &&
      text(jarDrive.fileId) && uploadObserved(jarDrive.uiUploadObserved)],
    ['jar-ftps', jarSealed && transferred(jar, jarFtps)],
    ['qa-comment', commentVerified, commentId],
    ['qa-move', commentVerified && qa.qaVerified === true && move?.type === 'updateCard' &&
      moveId && text(qa.listId) && move.listAfter?.id === qa.listId, moveId],
    ['installer-seal', installerSealed],
    ['installer-drive', installerManifestMatches && installerPublication.driveVerified === true &&
      transferred(installer, installerDrive) && installerDrive.profile === 'Dario' &&
      text(installerDrive.fileId) && uploadObserved(installerDrive.uploadObserved)],
    ['installer-ftps', installerManifestMatches && installerPublication.ftpsVerified === true &&
      transferred(installer, installerFtps)],
  ];
  return steps.map(([step, verified, actionId]) => ({
    kind: 'delivery-proof',
    key: `${owner.cycleId}:${owner.cardId}:${owner.commit}:${step}`,
    state: verified ? 'verified-local' : 'uncertain',
    details: { step, commit: owner.commit, branch: owner.branch, actionId, providerReadback: 'required' },
  }));
}
