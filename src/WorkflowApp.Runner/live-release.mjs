import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { advanceLiveDelivery } from './live-delivery.mjs';

const releaseTag = /^release\/(\d{3})(-lts)?$/;
const sha256 = /^[a-f0-9]{64}$/;
const samePath = (left, right) => isAbsolute(left ?? '') && isAbsolute(right ?? '') && relative(left, right) === '';

function sameStage(stage, scope) {
  return stage && ['cardId', 'entryActionId', 'qaCommentId', 'branch', 'owner', 'commit']
    .every(field => stage[field] === scope[field]);
}

function inside(root, file) {
  const path = relative(root, file);
  return Boolean(path && !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep));
}

async function readReceipt(root, name) {
  const path = join(root, name);
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1 || info.size > 512 * 1024 || !inside(root, await realpath(path))) return null;
    return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

const artifactName = (step, branch) => {
  const release = releaseTag.exec(branch);
  return step.startsWith('installer-') ? 'XGestion2_Installer.exe' : release && `2.02.${release[1]}${release[2] ?? ''}.jar`;
};

async function verifyLocalArtifact(root, proof, scope, step, seen) {
  if (proof?.commit !== scope.commit || !isAbsolute(proof.path ?? '') ||
      !sha256.test(proof.sha256 ?? '') || basename(proof.path) !== artifactName(step, scope.branch)) return false;
  const path = await realpath(proof.path);
  if (!inside(root, path)) return false;
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || info.size !== proof.sizeBytes) return false;
  const key = `${path}:${info.mtimeMs}:${info.size}:${proof.sha256}`;
  if (!seen.has(key)) {
    const hash = createHash('sha256');
    for await (const bytes of createReadStream(path)) hash.update(bytes);
    if (hash.digest('hex') !== proof.sha256) return false;
    seen.add(key);
  }
  return true;
}

async function buildEvidence(proof, scope) {
  if (!isAbsolute(proof.validation ?? '') || basename(proof.validation) !== 'receipt.json' ||
      !isAbsolute(proof.snapshot ?? '') || basename(proof.snapshot) !== 'snapshot.json') return null;
  const [validationText, captureText] = await Promise.all([proof.validation, proof.snapshot].map(async path => {
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1 || info.size > 16 * 1024 * 1024) throw new Error('LIVE_RELEASE_BUILD_EVIDENCE_INVALID');
    return readFile(path, 'utf8');
  }));
  const validation = JSON.parse(validationText.replace(/^\uFEFF/, ''));
  const captured = JSON.parse(captureText.replace(/^\uFEFF/, ''));
  if (validation.status !== 'passed' || validation.snapshot?.repoId !== 'xgestion' ||
      validation.snapshot?.commit !== scope.commit || validation.snapshot?.branch !== scope.branch ||
      validation.summary?.failures !== 0 || validation.summary?.errors !== 0 || !(validation.summary?.executed > 0) ||
      captured.kind !== 'xsoft-build-worktree-v1' || captured.owner !== scope.owner ||
      captured.commit !== scope.commit || captured.branch !== scope.branch ||
      captured.repoRoot !== validation.snapshot.repoRoot ||
      (Array.isArray(scope.ltsMembers) && captured.publishedSnapshot !== true) ||
      (scope.ltsBatchMode === 'drive-qa' &&
        (captured.deliveryMode !== 'drive-qa' || captured.buildCheckoutReleased !== true))) return null;
  return captured.repoRoot;
}

// This provider imports independently verified effects from an ongoing
// delivery, including a build that is already running outside the new runner.
export async function createReceiptProvider(directory, adapters = {}) {
  const root = await realpath(directory);
  const seen = new Set();
  const receiptFile = {
    'jar-seal': 'jar-sealed.json', 'jar-drive': 'jar-drive-verified.json', 'jar-ftps': 'jar-ftps-verified.json',
    'qa-comment': 'qa-comment-verified.json', 'qa-move': 'qa-move-verified.json',
    'installer-seal': 'installer-payload-verified.json', 'installer-drive': 'installer-drive-verified.json',
    'installer-ftps': 'installer-ftps-verified.json',
  };
  return {
    async observe(step, scope, evidence) {
      const proof = receiptFile[step] && await readReceipt(root, receiptFile[step]);
      if (step.endsWith('-seal') && proof && await verifyLocalArtifact(root, proof, scope, step, seen)) {
        if (step === 'jar-seal') {
          const buildRoot = await buildEvidence(proof, scope);
          if (!buildRoot) return { state: 'unknown' };
          return { state: 'applied', receipt: { ...proof, branch: scope.branch, buildRoot } };
        }
        if (proof.verified !== true) return { state: 'unknown' };
        return { state: 'applied', receipt: { ...proof, branch: scope.branch } };
      }
      if (step === 'jar-seal') {
        const imported = await readReceipt(root, 'fat-stage.json');
        if (imported?.commit === scope.commit && imported.owner === scope.owner) return { state: 'unknown' };
      }
      const adapter = adapters[step];
      if (adapter) return adapter.observe(step, scope, evidence);
      if (proof?.status === 'verified' && proof.readBackVerified === true &&
          (step === 'qa-comment' || step === 'qa-move' ||
            (proof.fileName === artifactName(step, scope.branch) && proof.destination === scope.targets[step]))) {
        return { state: 'applied', receipt: proof };
      }
      return { state: 'unknown' };
    },
    apply(step, scope, evidence) {
      const adapter = adapters[step];
      if (!adapter?.apply) throw new Error('LIVE_RELEASE_ADAPTER_REQUIRED');
      return adapter.apply(step, scope, evidence);
    },
    awaitChrome: !adapters['jar-drive']?.apply,
    async developmentRelease(scope) {
      const stage = await readReceipt(root, 'fat-stage.json');
      if (!sameStage(stage, scope)) return adapters['jar-seal']?.developmentRelease?.(scope) ?? null;
      const verified = await readReceipt(root, 'build-verified-before.json');
      if (verified?.kind !== 'xsoft-build-worktree-v1' || verified.repoId !== 'xgestion' ||
          verified.developmentCheckoutReleased !== true || verified.buildCheckoutReleased !== false ||
          verified.commit !== scope.commit || verified.branch !== scope.branch || verified.owner !== scope.owner ||
          !samePath(verified.developmentRoot, stage.developmentRoot) || !samePath(verified.repoRoot, stage.buildRoot) ||
          samePath(verified.developmentRoot, verified.repoRoot) || !samePath(verified.receipt, stage.receipt)) return null;
      return { developmentRoot: verified.developmentRoot, commit: verified.commit };
    },
    async buildProgress(scope) {
      const stage = await readReceipt(root, 'fat-stage.json');
      if (stage?.phase !== 'fat_running' || stage.commit !== scope.commit || stage.owner !== scope.owner ||
          !Number.isSafeInteger(stage.pid) || stage.pid < 1 || !Number.isFinite(Date.parse(stage.startedAt)))
        return adapters['jar-seal']?.buildProgress?.(scope) ?? null;
      try { process.kill(stage.pid, 0); return { phase: 'fat_running', startedAt: stage.startedAt }; }
      catch { return null; }
    },
  };
}

function report(outcome, awaitChrome, build, scope) {
  const state = new Map(outcome.operations.map(op => [op.step, op.verified]));
  if (outcome.complete) return { phase: 'delivered', reason: null, next: 'QA debe verificar la entrega.' };
  if (outcome.runtimeCopyPending) return { phase: 'delivery-blocked',
    reason: 'Falta guardar el JAR verificado y su recibo en C:\\XGESTION2.',
    next: 'Reintentar la copia local con los mismos recibos de Drive y FTPS.' };
  if (outcome.qaVerified && (scope.ltsBatchMode === 'batch-final' || scope.qaFirst) && !state.get('jar-ftps'))
    return { phase: 'delivery-publishing', reason: null, next: 'Verificar el JAR de la entrega en FTPS.' };
  if (outcome.qaVerified) return { phase: 'post-qa-installer', reason: null, next: 'Sellar y verificar el instalador de la misma entrega.' };
  if (!state.get('jar-seal')) {
    if (build?.phase === 'freeze') return { phase: 'delivery-checking', reason: null, updatedAt: build.startedAt,
      next: 'Verificar la copia de compilación para este commit antes de generar el FAT JAR.' };
    if (build?.phase === 'fat_running') return { phase: 'delivery-building', reason: null, updatedAt: build.startedAt,
      next: 'Terminar el FAT JAR y verificar sus pruebas y SHA.' };
    if (build?.reason === 'BUILD_WORKTREE_BUSY') return { phase: 'delivery-build',
      reason: 'La copia de compilación está reservada por otra entrega.',
      next: 'Comprobar las copias alternativas autorizadas para continuar con el mismo commit.', updatedAt: build.startedAt };
    if (build?.phase === 'blocked') return { phase: 'delivery-build',
      reason: build.validationFailed ? 'Falló la validación local del FAT JAR.' : 'La compilación terminó sin un JAR verificado.',
      next: 'Revisar el log y los recibos del intento de compilación.', updatedAt: build.startedAt };
    return { phase: 'delivery-build', reason: 'Falta un JAR sellado para este commit.', next: 'Verificar la compilación y su recibo.' };
  }
  if (!state.get('jar-drive') && awaitChrome) return { phase: 'delivery-chrome', reason: 'Falta la revisión de Drive en Chrome Dario.',
    next: 'Publicar la copia sellada con el mismo ID y verificar los bytes descargados.' };
  return { phase: 'delivery-publishing', reason: null, next: 'Verificar los destinos y registrar el pase a QA.' };
}

export async function openLiveRelease({ stateDir, plan, adapters = {}, authorize, runtimeDirectory }) {
  const directory = await realpath(resolve(plan.directory));
  const provider = await createReceiptProvider(directory, adapters);
  return {
    matches: job => job.card.cardId === plan.scope.cardId && job.card.entryActionId === plan.scope.entryActionId &&
      job.card.branch === plan.scope.branch &&
      job.receipt?.commit === plan.scope.commit,
    async step() {
      const outcome = await advanceLiveDelivery({ stateDir, scope: plan.scope, provider, runtimeDirectory,
        authorize: (effect, scope) => Boolean(adapters[effect]?.apply) && authorize?.(effect, scope) });
      const [build, developmentRelease] = await Promise.all([
        provider.buildProgress(plan.scope), provider.developmentRelease(plan.scope),
      ]);
      return { ...report(outcome, provider.awaitChrome, build, plan.scope), developmentRelease, timing: outcome.timing };
    },
  };
}
