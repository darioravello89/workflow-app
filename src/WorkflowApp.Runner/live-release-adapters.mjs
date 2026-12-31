import { createRequire } from 'node:module';
import { readFile, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { createXGestionBuild } from './live-build.mjs';
import { createOfficialDriveReader } from './live-drive-api.mjs';
import { createLiveDrive } from './live-drive.mjs';
import { createChromeDriveWriter } from './live-drive-chrome.mjs';
import { createLiveFtps, readLiveFtpsProfile } from './live-ftps.mjs';
import { createXGestionInstaller } from './live-installer.mjs';
import { createManagedQaProvider, createQaSteps, qaPlanFingerprint } from './live-qa.mjs';
import { readPriorAliasEvidence, readXGestionDelivery } from './live-delivery.mjs';
import { withRecoveryLease } from './recovery.mjs';

const unavailable = { state: 'unknown' };
const input = name => name.startsWith('installer-') ? 'installer-seal' : 'jar-seal';
const verified = receipt => ({ state: 'applied', receipt });

async function privateJson(path) {
  if (!isAbsolute(path ?? '')) throw new Error('LIVE_RELEASE_PRIVATE_CONFIG_REQUIRED');
  return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
}

export async function previousXGestionQueuePriorities(stateDir, qaListId, cardIds) {
  const prior = new Map();
  const selected = new Set(cardIds);
  const config = await privateJson(join(stateDir, 'executor.json')).catch(() => null);
  if (!Array.isArray(config?.xgestionDeliveries)) return prior;
  for (const file of config.xgestionDeliveries) {
    if (typeof file !== 'string' || !/^[a-z0-9_-]+\.json$/.test(file)) continue;
    const plan = await privateJson(join(stateDir, 'xgestion-deliveries', file)).catch(() => null);
    if (!selected.has(plan?.cardId) || plan.qa?.qaListId !== qaListId ||
        !['bugfix', 'client', 'internal'].includes(plan.qa?.priorityKind)) continue;
    const delivered = readXGestionDelivery(stateDir, {
      source: 'xgestion', cardId: plan.cardId, entryActionId: plan.entryActionId, branch: plan.branch,
      pendingQaCommentId: plan.qaReturnId,
    });
    if (!delivered?.closed || delivered.listId !== qaListId) continue;
    const proof = { qaCommentId: delivered.commentId, branch: delivered.branch, priorityKind: plan.qa.priorityKind };
    const existing = prior.get(plan.cardId) ?? [];
    existing.push(proof);
    prior.set(plan.cardId, existing);
  }
  return prior;
}

function containsNovelty(document, title) {
  if (Array.isArray(document)) return document.some(item => containsNovelty(item, title));
  if (!document || typeof document !== 'object') return false;
  return document.titulo === title || Object.values(document).some(item => containsNovelty(item, title));
}

function readNovelty(archive, jar, title) {
  return new Promise((resolve, reject) => {
    archive.open(jar, { lazyEntries: true }, (error, file) => {
      if (error) { reject(error); return; }
      let entries = 0;
      let confirmed = false;
      file.once('error', reject);
      file.once('end', () => resolve(entries === 1 && confirmed));
      file.on('entry', entry => {
        if (entry.fileName !== 'META-INF/xsoft/novedades.json') { file.readEntry(); return; }
        if (++entries !== 1 || entry.uncompressedSize > 2 * 1024 * 1024) {
          file.close();
          resolve(false);
          return;
        }
        file.openReadStream(entry, (failure, stream) => {
          if (failure) { file.close(); reject(failure); return; }
          const chunks = [];
          stream.on('data', chunk => chunks.push(chunk));
          stream.once('error', reject);
          stream.once('end', () => {
            try { confirmed = containsNovelty(JSON.parse(Buffer.concat(chunks).toString('utf8')), title); }
            catch { confirmed = false; }
            file.readEntry();
          });
        });
      });
      file.readEntry();
    });
  });
}

export async function releaseAdapters({ plan, stateDir, powershell, verifyAuthority }) {
  const adapters = {};
  const driveOnly = plan.scope.ltsBatchMode === 'drive-qa';
  const grouped = Array.isArray(plan.scope.ltsMembers);
  const currentBaseline = step => (plan.scope.ltsBatchMode || plan.scope.qaFirst) && readPriorAliasEvidence(stateDir, plan.scope).get(step);
  if (plan.build) {
    adapters['jar-seal'] = createXGestionBuild({
      ...plan.build, powershell, stateDir: join(stateDir, 'builds'),
      route: async () => ({ developmentRoot: plan.build.developmentRoot }),
    });
  }
  if (plan.installer && !driveOnly) {
    adapters['installer-seal'] = createXGestionInstaller({
      ...plan.installer, powershell, stateDir: join(stateDir, 'installers'),
    });
  }
  if (plan.drive) {
    let reader;
    const connected = () => reader ??= createOfficialDriveReader(plan.drive).catch(error => { reader = null; throw error; });
    const writer = plan.drive.chrome && createChromeDriveWriter({
      ...plan.drive.chrome, powershell, verifyAuthority, stateDir: join(stateDir, 'drive-chrome'),
    });
    const chrome = writer && { ...writer, replaceVersion: input =>
      withRecoveryLease(join(stateDir, 'drive-chrome-authority.sqlite'), () => writer.replaceVersion(input)) };
    for (const [step, target] of Object.entries(plan.drive.targets)) {
      if (driveOnly && step !== 'jar-drive') continue;
      let drive, priorSha;
      const adapter = () => {
        const baseline = currentBaseline(step);
        if (!drive || priorSha !== baseline?.sha256) {
          priorSha = baseline?.sha256;
          const pinned = baseline?.destination === target.id
            ? { ...target, baselineSha256: baseline.sha256, baselineSizeBytes: baseline.sizeBytes } : target;
          drive = createLiveDrive({ targets: { [step]: pinned }, chrome, reader: {
            metadata: async file => (await connected()).metadata(file),
            media: async file => (await connected()).media(file),
          } });
        }
        return drive;
      };
      adapters[step] = {
        observe: (kind, scope, evidence) => adapter().observe(kind, scope, evidence.get(input(kind))),
        ...(chrome && { apply: (kind, scope, evidence) => adapter().apply(kind, scope, evidence.get(input(kind))) }),
      };
    }
  }
  if (plan.ftps && !driveOnly) {
    const { pythonExecutable, publisherPath, envPath } = plan.ftps;
    const local = { pythonExecutable, publisherPath, envPath };
    const original = await privateJson(plan.ftps.baselinePath);
    for (const pinned of original.receipts ?? []) {
      const step = pinned.kind;
      if (!['jar-ftps', 'installer-ftps'].includes(step) || pinned.filename !== plan.scope.targets[step]) continue;
      const verifiedBaseline = () => {
        const previous = currentBaseline(step);
        return previous ? { ...pinned, digest: previous.sha256, sizeBytes: previous.sizeBytes, path: previous.path } : pinned;
      };
      const operation = { id: `${plan.scope.owner}:${step}`, kind: step };
      const target = await readLiveFtpsProfile({ ...local, kind: step });
      const packageOptions = artifact => ({ artifactPath: artifact.path, filename: pinned.filename, sha256: artifact.sha256,
        sizeBytes: artifact.sizeBytes });
      const remote = receipt => verified({ commit: plan.scope.commit, sha256: receipt.digest, sizeBytes: receipt.sizeBytes,
        destination: pinned.filename, path: receipt.path, readBackVerified: true });
      const ftps = (artifact, write = false) => createLiveFtps({ ...local, ...packageOptions(artifact),
        operationId: operation.id, kind: step, target, write });
      let confirmed;
      let confirmedBaseline;
      adapters[step] = {
        async observe(kind, scope, evidence) {
          const artifact = evidence.get(input(kind));
          if (confirmed?.digest === artifact.sha256) return remote(confirmed);
          const current = await ftps(artifact).observe(operation);
          if (current.state === 'applied') { confirmed = current.receipt; return remote(confirmed); }
          if (current.reason !== 'remote-different') return unavailable;
          const baseline = verifiedBaseline();
          if (confirmedBaseline !== baseline.digest) {
            const prior = await ftps({ ...artifact, sha256: baseline.digest,
              sizeBytes: baseline.sizeBytes }).observe(operation);
            confirmedBaseline = prior.state === 'applied' && prior.receipt.targetKey === baseline.targetKey ? baseline.digest : null;
          }
          return confirmedBaseline ? { state: 'absent', safeToRetry: false } : unavailable;
        },
        async apply(kind, scope, evidence) {
          const artifact = evidence.get(input(kind));
          const client = ftps(artifact, { mode: 'replace-existing', baseline: verifiedBaseline(), async withAuthority(effect, perform) {
            if (effect.operationId !== operation.id || !await verifyAuthority())
              throw new Error('LIVE_RELEASE_AUTHORITY_REQUIRED');
            await perform(); // advanceLiveDelivery holds the persisted effect intent and alias lease.
          } });
          confirmed = await client.apply(operation);
        },
      };
    }
  }
  if (plan.qa && plan.drive) {
    const inputQa = plan.qa.planPath ? await privateJson(plan.qa.planPath) : plan.qa;
    const qaPlan = { ...inputQa, ltsBatchMode: plan.scope.ltsBatchMode, qaFirst: plan.scope.qaFirst };
    for (const field of ['cardId', 'entryActionId', 'branch', 'commit', 'qaListId'])
      if (qaPlan[field] !== plan.scope[field]) throw new Error('LIVE_RELEASE_QA_MISMATCH');
    const req = createRequire(join(await realpath(plan.drive.packageRoot), 'package.json'));
    const archive = req('yauzl');
    const provider = createManagedQaProvider({ ...plan.qa.provider,
      previousQueuePriorities: cardIds => previousXGestionQueuePriorities(stateDir, qaPlan.qaListId, cardIds),
    });
    let checkedSha;
    async function steps(evidence, canPublishBaseline = false) {
      const jar = evidence.get('jar-seal');
      const drive = evidence.get('jar-drive');
      const ftps = evidence.get('jar-ftps');
      if (checkedSha !== jar.sha256) {
        if (!await readNovelty(archive, jar.path, qaPlan.noveltyTitle)) throw new Error('LIVE_RELEASE_JAR_WITHOUT_NOVELTY');
        checkedSha = jar.sha256;
      }
      let resolved = qaPlan;
      if (qaPlan.qaReturnId === null) {
        const matchesCard = card => card?.id === qaPlan.cardId && card.boardId === qaPlan.boardId &&
          card.closed === false && card.entryActionId === qaPlan.entryActionId && card.qaReturnId === null;
        const [card, context] = await Promise.all([provider.inspectCard(qaPlan), provider.inspectQa(qaPlan)]);
        if (!matchesCard(card, qaPlan) || ![qaPlan.sourceListId, qaPlan.qaListId].includes(card.listId))
          throw new Error('LIVE_RELEASE_QA_MISMATCH');
        let current = context;
        if (!current.qa) {
          if (card.listId !== qaPlan.sourceListId || current.cardId !== qaPlan.cardId || current.comments?.length ||
              !qaPlan.baseline) throw new Error('LIVE_RELEASE_QA_MISMATCH');
          if (!canPublishBaseline) return null;
          if (!await verifyAuthority()) throw new Error('LIVE_RELEASE_AUTHORITY_REQUIRED');
          try { await provider.publishBaseline({ cardId: qaPlan.cardId, baseline: qaPlan.baseline }); }
          catch { /* Reconcile the same initial matrix before doing anything else. */ }
          current = await provider.inspectQa(qaPlan);
        }
        const prior = current.qa;
        if (current.complete !== true || prior?.cardId !== qaPlan.cardId ||
            !Number.isSafeInteger(prior.id) || !Number.isSafeInteger(prior.revision) ||
            qaPlanFingerprint({ baseline: qaPlan.baseline }) !== qaPlanFingerprint({ baseline: prior.baseline }))
          throw new Error('LIVE_RELEASE_QA_MISMATCH');
        resolved = { ...qaPlan, qaId: prior.id, qaRevision: prior.revision,
          priorIteration: 0, priorCommentId: null, qaPlanHash: qaPlanFingerprint(prior) };
      }
      const downloaded = proof => ({ ...proof, branch: qaPlan.branch, downloadVerified: proof.readBackVerified });
      return createQaSteps({ plan: resolved, provider,
        artifacts: { jar: { ...jar, name: basename(jar.path), noveltyVerified: true, noveltyTitle: qaPlan.noveltyTitle },
          drive: downloaded(drive), ...(ftps && { ftps: downloaded(ftps) }) },
        async authorize(scope) {
          return scope.cardId === qaPlan.cardId && scope.entryActionId === qaPlan.entryActionId &&
            scope.commit === jar.commit && scope.sha256 === checkedSha && await verifyAuthority();
        },
      });
    }
    for (const step of ['qa-comment', 'qa-move']) {
      const comment = step === 'qa-comment';
      adapters[step] = {
        async observe(kind, scope, evidence) {
          const qa = await steps(evidence);
          if (!qa) return comment ? { state: 'absent', safeToRetry: true } : unavailable;
          const result = await (comment ? qa.observeQaComment() : qa.observeQaMove());
          if (result.state !== 'verified') return result;
          return verified({ commit: scope.commit, sha256: checkedSha, cardId: scope.cardId, entryActionId: scope.entryActionId,
            commentId: result.commentId, listId: result.listId, position: result.index });
        },
        async apply(kind, scope, evidence) {
          const qa = await steps(evidence, comment);
          return comment ? qa.applyQaComment() : qa.applyQaMove();
        },
      };
    }
  }
  if (grouped) {
    for (const [index, member] of (plan.qaMembers ?? []).entries()) {
      const projected = { ...plan, scope: { ...plan.scope, ...plan.scope.ltsMembers[index], ltsMembers: undefined },
        qa: member, qaMembers: undefined, build: undefined, ftps: undefined, installer: undefined,
        drive: { ...plan.drive, targets: {}, chrome: undefined } };
      const qa = await releaseAdapters({ plan: projected, stateDir, powershell, verifyAuthority });
      for (const step of ['qa-comment', 'qa-move']) {
        adapters[`${step}:${index}`] = {
          observe: (_kind, _scope, evidence) => qa[step].observe(step, projected.scope, evidence),
          apply: (_kind, _scope, evidence) => qa[step].apply(step, projected.scope, evidence),
        };
      }
    }
  }
  return adapters;
}
