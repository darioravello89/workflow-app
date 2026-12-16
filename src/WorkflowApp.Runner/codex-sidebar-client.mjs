import { spawn } from 'node:child_process';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { win32 as path } from 'node:path';

const threadId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const bundleVersion = /^\d{1,4}\.\d{1,6}\.\d{1,6}$/;
const localPath = /^[a-z]:[\\/]/i;
const pipeDirectory = '\\\\.\\pipe\\';
const pipeName = /^codex-app-tools-[a-z0-9-]{1,100}$/i;
const maxFrame = 2 * 1024 * 1024;
const maxRequest = 64 * 1024;
const connectTimeoutMs = 10_000;

function samePath(left, right) {
  return path.normalize(left).toLowerCase() === path.normalize(right).toLowerCase();
}

async function bundleFiles(serverPath) {
  const root = path.join(homedir(), '.codex', 'plugins', 'cache', 'openai-bundled', 'codex-app-tools');
  if (serverPath !== undefined) {
    if (typeof serverPath !== 'string' || !localPath.test(serverPath) ||
        !samePath(root, path.dirname(path.dirname(serverPath))) ||
        !bundleVersion.test(path.basename(path.dirname(serverPath))) || path.basename(serverPath) !== 'server.mjs') return [];
  }
  const versions = (await readdir(root, { withFileTypes: true }))
    .filter(item => item.isDirectory() && bundleVersion.test(item.name))
    .map(item => item.name)
    .sort((left, right) => right.localeCompare(left, 'en', { numeric: true }));
  const candidates = versions.slice(0, 3).map(version => path.join(root, version, 'server.mjs'));
  if (serverPath && !candidates.some(candidate => samePath(candidate, serverPath))) candidates.push(serverPath);
  const checks = await Promise.all(candidates.map(async candidate => {
    try {
      return (await lstat(candidate)).isFile() && samePath(await realpath(candidate), candidate) ? candidate : null;
    } catch {
      return null;
    }
  }));
  return checks.filter(Boolean);
}

function permittedOperation(name, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  switch (name) {
    case 'list_threads':
      return (args.source === undefined || args.source === 'codex') &&
        (args.hostId === undefined || args.hostId === 'local');
    case 'read_thread':
      return args.hostId === 'local' && threadId.test(args.threadId ?? '');
    case 'create_thread':
      return args.target?.type === 'projectless' ||
        (args.target?.type === 'project' && args.target.environment?.type === 'local');
    case 'move_thread_to_sidebar_section':
      return args.source === 'codex' && args.hostId === 'local' && threadId.test(args.threadId ?? '') &&
        (args.sectionId === 'pinned' || args.sectionId === null);
    default:
      return false;
  }
}

export function createCodexSidebarSession(child, callerThreadId, timeoutMs = 15_000) {
  const requests = new Map();
  let nextId = 0;
  let buffer = '';
  let closed = false;

  function close(error = new Error('CODEX_SIDEBAR_CLOSED')) {
    if (closed) return;
    closed = true;
    for (const request of requests.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    requests.clear();
    child.stdin.end();
    child.kill();
  }

  child.once('error', () => close());
  child.once('close', () => close());
  child.stdin.on('error', () => close());
  child.stdout.on('error', () => close());
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    if (closed) return;
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (Buffer.byteLength(line) > maxFrame) return close(new Error('CODEX_SIDEBAR_FRAME'));
      let response;
      try {
        response = JSON.parse(line);
      } catch {
        return close(new Error('CODEX_SIDEBAR_PROTOCOL'));
      }
      const request = requests.get(response?.id);
      if (!request) continue;
      clearTimeout(request.timer);
      requests.delete(response.id);
      if (response.jsonrpc !== '2.0' || response.error || response.result === undefined) {
        request.reject(new Error('CODEX_SIDEBAR_RPC'));
      } else {
        request.resolve(response.result);
      }
    }
    if (Buffer.byteLength(buffer) > maxFrame) close(new Error('CODEX_SIDEBAR_FRAME'));
  });

  function rpc(method, params, waitMs = timeoutMs) {
    if (closed) return Promise.reject(new Error('CODEX_SIDEBAR_CLOSED'));
    if (requests.size >= 4) return Promise.reject(new Error('CODEX_SIDEBAR_BUSY'));
    const id = ++nextId;
    const line = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    if (Buffer.byteLength(line) > maxRequest) return Promise.reject(new Error('CODEX_SIDEBAR_REQUEST_SIZE'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => close(new Error('CODEX_SIDEBAR_TIMEOUT')), waitMs);
      requests.set(id, { resolve, reject, timer });
      child.stdin.write(line);
    });
  }

  return {
    async initialize(waitMs) {
      const result = await rpc('initialize', {
        protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'workflow-app-sidebar', version: '1' },
      }, waitMs);
      if (result.serverInfo?.name !== 'codex-app-tools') throw new Error('CODEX_SIDEBAR_SERVER');
      child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    },
    async call(name, args, waitMs) {
      if (!permittedOperation(name, args)) throw new Error('CODEX_SIDEBAR_OPERATION');
      const result = await rpc('tools/call', { name, arguments: args, _meta: { 'openai/threadId': callerThreadId } }, waitMs);
      if (result.isError) throw new Error('CODEX_SIDEBAR_REJECTED');
      if (result.structuredContent !== undefined) return result.structuredContent;
      try {
        return JSON.parse(result.content.find(item => item.type === 'text').text);
      } catch {
        throw new Error('CODEX_SIDEBAR_RESPONSE');
      }
    },
    close,
  };
}

export async function connectCodexSidebar({ serverPath, callerThreadId } = {}) {
  if (process.platform !== 'win32' || !threadId.test(callerThreadId ?? '')) return null;
  let servers;
  let pipes;
  try {
    [servers, pipes] = await Promise.all([
      bundleFiles(serverPath),
      readdir(pipeDirectory).then(names => names.filter(name => pipeName.test(name)).slice(0, 4)),
    ]);
  } catch {
    return null;
  }
  const deadline = Date.now() + connectTimeoutMs;
  for (const server of servers) {
    for (const pipe of pipes) {
      if (Date.now() >= deadline) return null;
      const child = spawn(process.execPath, [server], {
        cwd: path.dirname(server), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
        env: {
          SystemRoot: process.env.SystemRoot,
          CODEX_APP_TOOLS_PIPE_PATH: pipeDirectory + pipe,
          CODEX_APP_TOOLS_CALLER_HOST_ID: 'local',
        },
      });
      const client = createCodexSidebarSession(child, callerThreadId);
      try {
        await client.initialize(Math.min(2500, Math.max(1, deadline - Date.now())));
        const result = await client.call('read_thread', {
          threadId: callerThreadId, hostId: 'local', includeTurns: false, includeOutputs: false,
        }, Math.min(4500, Math.max(1, deadline - Date.now())));
        if (result.thread?.id === callerThreadId && result.thread.hostId === 'local') {
          return { call: client.call, close: client.close };
        }
      } catch {
        // The desktop can be unavailable, restarting or upgrading its local bridge.
      }
      client.close();
    }
  }
  return null;
}
