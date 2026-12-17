import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { openDriveSandbox } from './drive-sandbox.mjs';
import { openFtpsRehearsalProvider } from './ftps-rehearsal.mjs';
import { openTrelloSandbox } from './trello-sandbox.mjs';

const limit = 16 * 1024 * 1024;
const unknown = Object.freeze({ state: 'unknown' });

async function readSeal(artifact) {
  if (typeof artifact?.path !== 'string' || !isAbsolute(artifact.path) || /^[\\/]{2}/.test(artifact.path) ||
      !Number.isSafeInteger(artifact.sizeBytes) || artifact.sizeBytes < 1 || artifact.sizeBytes > limit ||
      !/^[a-f0-9]{64}$/.test(artifact.sha256 ?? '')) throw new Error('Sello de ensayo inválido.');
  const handle = await open(artifact.path, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size !== artifact.sizeBytes) throw new Error('El tamaño del sello de ensayo cambió.');
    const bytes = Buffer.alloc(artifact.sizeBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const digest = createHash('sha256').update(bytes.subarray(0, length)).digest('hex');
    if (length !== artifact.sizeBytes || digest !== artifact.sha256)
      throw new Error('La huella del sello de ensayo cambió.');
    return bytes.subarray(0, length);
  } finally { await handle.close(); }
}

export async function openDeliverySandbox({ scope, config }) {
  const { cardId, cycleId, commit } = scope;
  if (scope.branch !== 'release/189-lts' || !/^[a-f0-9]{24}$/.test(cardId ?? '') ||
      !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(cycleId ?? '') || !/^[a-f0-9]{40}$/.test(commit ?? ''))
    throw new Error('El alcance del ensayo de transporte LTS es inválido.');
  const { artifacts, drive, ftps, trello } = config;
  const { files: driveFiles, ...driveScope } = drive;
  const { files: ftpsFiles, ...ftpsScope } = ftps;
  const id = kind => `${cycleId}:${cardId}:${commit}:${kind}`;
  const seals = {
    jar: { ...artifacts.jar },
    installer: { ...artifacts.installer },
  };
  if (seals.installer.sourceJarSha256 !== seals.jar.sha256)
    throw new Error('El instalador de ensayo requiere el sello del mismo JAR.');
  const sealed = await Promise.all(Object.values(seals).map(readSeal));
  const types = ['jar', 'installer'];
  const driveAdapter = openDriveSandbox({ ...driveScope, targets: types.map((type, index) => ({
    ...driveFiles[type], bytes: sealed[index], sha256: seals[type].sha256, sizeBytes: seals[type].sizeBytes,
    kind: `${type}-drive`, operationId: id(`${type}-drive`),
  })) });
  const trelloAdapter = openTrelloSandbox({ ...trello, cardId, cycleId, commit });
  if (typeof ftpsFiles.jar !== 'string' || typeof ftpsFiles.installer !== 'string' ||
      ftpsFiles.jar.toLowerCase() === ftpsFiles.installer.toLowerCase())
    throw new Error('El JAR y el instalador requieren destinos FTPS distintos.');

  const ftpsAdapters = Object.fromEntries(types.map(type => {
    const kind = `${type}-ftps`;
    const { path, sha256, sizeBytes } = seals[type];
    return [kind, openFtpsRehearsalProvider({ ...ftpsScope, kind, operationId: id(kind), filename: ftpsFiles[type],
      artifactPath: path, sha256, sizeBytes })];
  }));
  const routes = new Map([
    ['jar-drive', driveAdapter], ['installer-drive', driveAdapter],
    ['qa-comment', trelloAdapter], ['qa-move', trelloAdapter],
    ...Object.entries(ftpsAdapters),
  ]);
  const sealKinds = new Map([['jar-seal', seals.jar], ['installer-seal', seals.installer]]);
  if (trello.cardId !== undefined && trello.cardId !== cardId)
    throw new Error('La tarjeta de ensayo no coincide con el alcance de la entrega.');

  return {
    async observe(operation) {
      if (!operation || operation.id !== id(operation.kind)) return unknown;
      const seal = sealKinds.get(operation.kind);
      if (seal) {
        try {
          await readSeal(seal);
          return { state: 'applied', receipt: { operationId: operation.id, digest: seal.sha256 } };
        } catch { return unknown; }
      }
      return routes.get(operation.kind)?.observe(operation) ?? unknown;
    },
    apply(operation) {
      const adapter = operation && operation.id === id(operation.kind) && routes.get(operation.kind);
      if (!adapter) throw new Error('La etapa no admite escrituras del adaptador de ensayo.');
      return adapter.apply(operation);
    },
  };
}
