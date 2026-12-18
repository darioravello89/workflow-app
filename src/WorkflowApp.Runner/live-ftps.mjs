import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('./live-ftps.py', import.meta.url));
const noClobberFeature = 'WORKFLOW-ATOMIC-NO-CLOBBER';
const failureReasons = new Set(['profile-mismatch', 'access-denied', 'absence-unverified', 'remote-different',
  'remote-rejected', 'tls-unverified', 'no-clobber-unverified', 'transfer-unverified', 'baseline-different', 'baseline-absent']);

const matches = (value, pattern) => typeof value === 'string' && pattern.exec(value)?.[0] === value;
const localPath = value => typeof value === 'string' && isAbsolute(value) && !/^[\\/]{2}|[\r\n\0]/.test(value);

function checkedTarget(target) {
  const { host, port, tlsServerName, directory, relativeDirectory = '' } = target ?? {};
  const hostname = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;
  const segment = /^[A-Za-z0-9_.-]{1,128}$/;
  const validSegments = value => value.split('/').every(part => matches(part, segment) && part !== '.' && part !== '..');
  if (![host, tlsServerName].every(value => matches(value, hostname)) || !Number.isSafeInteger(port) || port < 1 || port > 65_535 ||
    typeof directory !== 'string' || !directory.startsWith('/') || directory.length > 512 ||
    (directory !== '/' && !validSegments(directory.slice(1))) || typeof relativeDirectory !== 'string' ||
    relativeDirectory.length > 256 || (relativeDirectory && !validSegments(relativeDirectory))) {
    throw new Error('El perfil de destino FTPS es inválido.');
  }
  return { host, port, tlsServerName, directory, relativeDirectory };
}

const defaultFtpsTimeoutMs = 30 * 60_000;

export function ftpsOperationTimeoutMs({ kind, action }) {
  // An installer upload also reads the temporary and final copies in the same process.
  return kind === 'installer-ftps' && (action === 'apply' || action === 'replace-existing')
    ? 60 * 60_000 : defaultFtpsTimeoutMs;
}

function invoke(pythonExecutable, caPath, payload, timeout = defaultFtpsTimeoutMs) {
  const env = { ...process.env };
  delete env.SSLKEYLOGFILE;
  delete env.SSL_CERT_FILE;
  delete env.SSL_CERT_DIR;
  if (caPath) env.SSL_CERT_FILE = caPath;
  return new Promise(resolve => {
    const child = execFile(pythonExecutable, ['-I', '-B', helper],
      { windowsHide: true, timeout, maxBuffer: 8192, env }, (error, stdout) => {
        try { resolve(error ? null : JSON.parse(stdout)); }
        catch { resolve(null); }
      });
    child.stdin.on('error', () => { /* The child result reports a closed pipe. */ });
    child.stdin.end(JSON.stringify(payload));
  });
}

export async function readLiveFtpsProfile({ pythonExecutable, publisherPath, envPath, kind }) {
  if (![pythonExecutable, publisherPath, envPath].every(localPath) || !['jar-ftps', 'installer-ftps'].includes(kind))
    throw new Error('El perfil FTPS requiere las rutas locales y el tipo de artefacto.');
  const result = await invoke(pythonExecutable, undefined, { action: 'profile', publisherPath, envPath, kind });
  if (result?.state !== 'profile') throw new Error('No se pudo leer el perfil privado FTPS.');
  return checkedTarget(result.target);
}

export function createLiveFtps({ pythonExecutable, publisherPath, envPath, caPath, operationId, kind, artifactPath,
  filename, sha256, sizeBytes, target, absentReply, write = false }) {
  const profile = checkedTarget(target);
  const nameOK = kind === 'installer-ftps' ? filename === 'XGestion2_Installer.exe' :
    kind === 'jar-ftps' && matches(filename, /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\.jar$/);
  const replace = write?.mode === 'replace-existing';
  if (![pythonExecutable, publisherPath, envPath, artifactPath].every(localPath) || (caPath !== undefined && !localPath(caPath)) ||
    !matches(operationId, /^[A-Za-z0-9][A-Za-z0-9:._-]{0,399}$/) || !nameOK || !matches(sha256, /^[a-f0-9]{64}$/) ||
    !Number.isSafeInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > 2 ** 31 || (!replace && typeof write !== 'boolean') ||
    (absentReply !== undefined && !matches(absentReply, /^550 [\x20-\x7E]{2,150}$/))) {
    throw new Error('La operación FTPS requiere una captura sellada y un perfil válido.');
  }
  const path = `${profile.directory === '/' ? '' : profile.directory}/${profile.relativeDirectory ? `${profile.relativeDirectory}/` : ''}${filename}`;
  const targetKey = createHash('sha256').update(JSON.stringify({ ...profile, filename })).digest('hex');
  const original = write?.baseline;
  const withAuthority = write?.withAuthority;
  if (replace && (profile.relativeDirectory || original?.targetKey !== targetKey || original.path !== path ||
    original.verification !== 'RETR-SHA256' || !matches(original.digest, /^[a-f0-9]{64}$/) ||
    !Number.isSafeInteger(original.sizeBytes) || original.sizeBytes < 1 || original.sizeBytes > 2 ** 31 ||
    typeof withAuthority !== 'function')) {
    throw new Error('El reemplazo FTPS requiere la lectura de referencia del mismo alias y autoridad exclusiva.');
  }
  const baseline = replace ? Object.freeze({ sha256: original.digest, sizeBytes: original.sizeBytes }) : null;
  const artifact = { localPath: artifactPath, fileName: filename, sha256, sizeBytes,
    relativeDirectory: profile.relativeDirectory, immutable: !replace };
  let replacementStarted = false;

  function verifyOperation(operation) {
    if (operation?.id !== operationId || operation.kind !== kind)
      throw new Error('La operación está fuera del alcance del perfil FTPS.');
  }

  async function run(action) {
    const result = await invoke(pythonExecutable, caPath,
      { action, publisherPath, envPath, artifact, profile, absentReply: absentReply ?? null, noClobberFeature, baseline },
      ftpsOperationTimeoutMs({ kind, action }));
    if (result?.state === 'applied' && result.sha256 === sha256 && result.sizeBytes === sizeBytes)
      return { state: 'applied', receipt: { operationId, digest: sha256, sizeBytes, path, targetKey, verification: 'RETR-SHA256' } };
    if (result?.state === 'absent' && action === 'observe') return { state: 'absent' };
    return { state: 'unknown', reason: failureReasons.has(result?.reason) ? result.reason : 'transfer-unverified' };
  }

  async function apply(action) {
    const result = await run(action);
    if (result.state !== 'applied') throw new Error(`Escritura FTPS sin confirmación (${result.reason}).`);
    return result.receipt;
  }

  async function replaceWithAuthority() {
    const rejectDuplicate = () => {
      if (replacementStarted) throw new Error('El reemplazo FTPS ya tuvo un intento. Conciliá el destino antes de continuar.');
    };
    rejectDuplicate();
    let effect;
    // The caller checks its durable journal and owns the exclusive alias
    // lease for the entire promise, including the independent final read.
    const scope = Object.freeze({ operationId, kind, targetKey, path, baseline, sha256, sizeBytes });
    await withAuthority(scope, () => {
      rejectDuplicate();
      replacementStarted = true;
      effect = apply('replace-existing');
      return effect;
    });
    if (!effect) throw new Error('El reemplazo FTPS requiere autoridad exclusiva vigente.');
    return effect;
  }

  return {
    observe(operation) {
      verifyOperation(operation);
      return run('observe');
    },
    apply(operation) {
      verifyOperation(operation);
      if (!write) throw new Error('Perfil FTPS configurado para lectura.');
      return replace ? replaceWithAuthority() : apply('apply');
    },
  };
}
