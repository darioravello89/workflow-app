import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { connectCodexSidebar, createCodexSidebarSession } from '../../src/WorkflowApp.Runner/codex-sidebar-client.mjs';

const caller = '01a25cb2-65d6-71d0-833c-4d86da55a4fe';

function fixture(respond, timeoutMs = 1000) {
  const requests = [];
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.kill = () => {
    child.stdin.end();
    child.stdout.end();
    child.emit('close');
  };
  const input = createInterface({ input: child.stdin });
  input.on('line', line => {
    const request = JSON.parse(line);
    requests.push(request);
    const result = respond(request);
    if (result !== undefined) child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
  });
  return { requests, client: createCodexSidebarSession(child, caller, timeoutMs) };
}

test('negotiates the local desktop context and returns MCP data', async () => {
  const { requests, client } = fixture(request => {
    if (request.method === 'initialize') return { serverInfo: { name: 'codex-app-tools' } };
    return { content: [{ type: 'text', text: JSON.stringify({ thread: { id: caller, hostId: 'local' } }) }] };
  });
  try {
    await client.initialize();
    assert.deepEqual(await client.call('read_thread', { threadId: caller, hostId: 'local' }), {
      thread: { id: caller, hostId: 'local' },
    });
    assert.deepEqual(requests.map(x => x.method), ['initialize', 'notifications/initialized', 'tools/call']);
    assert.deepEqual(requests.at(-1).params._meta, { 'openai/threadId': caller });
  } finally {
    client.close();
  }
});

test('rejects unsupported operations and nonlocal moves before sending', async () => {
  const { requests, client } = fixture(() => undefined);
  try {
    await assert.rejects(client.call('send_message_to_thread', {}), /CODEX_SIDEBAR_OPERATION/);
    await assert.rejects(client.call('move_thread_to_sidebar_section', {
      source: 'chatgpt', hostId: 'local', threadId: caller, sectionId: 'pinned',
    }), /CODEX_SIDEBAR_OPERATION/);
    assert.deepEqual(requests, []);
  } finally {
    client.close();
  }
});

test('a create timeout is uncertain and the transport sends it once', async () => {
  const { requests, client } = fixture(() => undefined, 30);
  try {
    await assert.rejects(client.call('create_thread', { target: { type: 'projectless' }, prompt: 'Estado' }), /CODEX_SIDEBAR_TIMEOUT/);
    assert.equal(requests.filter(x => x.params?.name === 'create_thread').length, 1);
  } finally {
    client.close();
  }
});

test('missing explicit caller context keeps the integration disabled', async () => {
  assert.equal(await connectCodexSidebar(), null);
});
