import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('./ftps-rehearsal.py', import.meta.url));
const keys = ['pythonExecutable', 'port', 'caPath', 'username', 'password', 'operationId', 'kind',
  'artifactPath', 'filename', 'sha256', 'sizeBytes'];
const filePath = value => typeof value === 'string' && isAbsolute(value) && !/^[\\/]{2}|[\r\n\0]/.test(value);
const credential = value => typeof value === 'string' && /^[\x21-\x7e]{1,128}$/.test(value);
const unknown = Object.freeze({ state: 'unknown' });

function invoke(python, request) {
  return new Promise((resolve, reject) => {
    const child = execFile(python, ['-I', helper], { windowsHide: true, timeout: 25_000, maxBuffer: 4096 }, (error, stdout) => {
      if (error) return reject(new Error('FTPS sandbox helper failed.'));
      try { resolve(JSON.parse(stdout)); }
      catch { reject(new Error('FTPS sandbox helper returned invalid proof.')); }
    });
    child.stdin.on('error', () => { /* The process result handles a closed stdin. */ });
    child.stdin.end(JSON.stringify(request));
  });
}

export function openFtpsRehearsalProvider(options) {
  if (!options || Object.keys(options).some(key => !keys.includes(key))) {
    throw new Error('Unsupported FTPS sandbox options. The connection is loopback-only.');
  }
  const { pythonExecutable, port, caPath, username, password, operationId, kind = 'installer-ftps',
    artifactPath, filename, sha256, sizeBytes } = options;
  if (![pythonExecutable, caPath, artifactPath].every(filePath)) throw new Error('FTPS sandbox requires absolute local paths.');
  if (!Number.isInteger(port) || port <= 1024 || port > 65535) throw new Error('Invalid FTPS sandbox port.');
  if (!credential(username) || !credential(password)) throw new Error('Invalid FTPS sandbox credentials.');
  if (typeof operationId !== 'string' || !/^[A-Za-z0-9:._-]{1,400}$/.test(operationId)) throw new Error('Invalid FTPS operation ID.');
  if (!['jar-ftps', 'installer-ftps'].includes(kind)) throw new Error('Invalid FTPS sandbox operation kind.');
  if (typeof filename !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(filename) || filename.endsWith('.')) {
    throw new Error('Invalid FTPS sandbox filename.');
  }
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
    throw new Error('FTPS sandbox requires a verified artifact size and SHA-256.');
  }

  const request = { port, caPath, username, password, operationId, artifactPath, filename, sha256, sizeBytes };
  const validateOperation = operation => {
    if (operation?.id !== operationId || operation.kind !== kind) throw new Error('Operation is outside this FTPS sandbox provider.');
  };
  const receipt = result => result.state === 'applied' && result.sha256 === sha256 && result.sizeBytes === sizeBytes
    ? { state: 'applied', receipt: { operationId, digest: result.sha256 } }
    : null;

  return {
    async observe(operation) {
      try {
        validateOperation(operation);
        const result = await invoke(pythonExecutable, { ...request, action: 'observe' });
        return receipt(result) ?? (result.state === 'absent' ? { state: 'absent' } : unknown);
      } catch {
        return unknown;
      }
    },
    apply(operation) {
      validateOperation(operation);
      return invoke(pythonExecutable, { ...request, action: 'apply' }).then(result => {
        if (!receipt(result)) throw new Error(result.reason ?? 'FTPS sandbox did not verify the final artifact.');
      });
    },
  };
}
