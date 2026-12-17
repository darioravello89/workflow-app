import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDeliverySandbox } from '../../src/WorkflowApp.Runner/delivery-sandbox.mjs';

const scope = { cycleId: 'cycle-a', cardId: 'a'.repeat(24), commit: 'b'.repeat(40), branch: 'release/189-lts' };
const boardId = 'c'.repeat(24);
const sourceListId = 'd'.repeat(24);
const qaListId = 'e'.repeat(24);
const op = kind => ({ kind, id: `${scope.cycleId}:${scope.cardId}:${scope.commit}:${kind}` });

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'workflow-app-delivery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function seal(name, bytes) {
    const path = join(root, name);
    await writeFile(path, bytes);
    return { path, sha256: createHash('sha256').update(bytes).digest('hex'), sizeBytes: Buffer.byteLength(bytes) };
  }
  const jar = await seal('fixture.jar', 'sealed JAR');
  const installer = await seal('fixture.exe', 'sealed EXE');
  return {
    artifacts: { jar, installer: { ...installer, sourceJarSha256: jar.sha256 } },
    drive: {
      origin: 'http://127.0.0.1:32001', folderId: 'folder-fixture', sandboxKey: 'sandbox-fixture',
      files: {
        jar: { fileId: 'jar-file-fixture', name: 'fixture.jar', mode: 'create' },
        installer: { fileId: 'exe-file-fixture', name: 'fixture.exe', mode: 'create' },
      },
    },
    ftps: {
      port: 32002, pythonExecutable: join(root, 'unused-python'), caPath: join(root, 'unused-ca'),
      username: 'fixture-user', password: 'fixture-password', files: { jar: 'fixture.jar', installer: 'fixture.exe' },
    },
    trello: {
      baseUrl: 'http://127.0.0.1:32003', boardId, sourceListId, qaListId, position: 1024, commentText: 'QA Manual local.',
    },
  };
}

async function trelloFixture(t) {
  const actions = [];
  let requests = 0;
  const card = `/1/cards/${scope.cardId}`;
  const server = createServer((request, response) => {
    requests++;
    const url = new URL(request.url, 'http://127.0.0.1');
    const tag = () => `"revision-${actions.length}"`;
    function send(status, data) {
      response.writeHead(status, { ETag: tag(), 'X-WorkflowApp-Sandbox': 'trello-v1', 'Content-Type': 'application/json' });
      response.end(JSON.stringify(data));
    }
    if (request.method === 'GET' && url.pathname === card)
      return send(200, { id: scope.cardId, idBoard: boardId, idList: sourceListId, pos: 512, closed: false });
    if (request.method === 'GET' && url.pathname === card + '/actions') return send(200, actions);
    if (request.method === 'GET' && [`/1/lists/${sourceListId}`, `/1/lists/${qaListId}`].includes(url.pathname))
      return send(200, { id: url.pathname.split('/').at(-1), idBoard: boardId, closed: false });
    if (request.method === 'POST' && url.pathname === card + '/actions/comments' && request.headers['if-match'] === tag()) {
      actions.push({ id: 'f'.repeat(24), type: 'commentCard', date: '2026-12-10T15:00:00Z',
        data: { card: { id: scope.cardId }, board: { id: boardId }, text: url.searchParams.get('text') } });
      return send(200, actions.at(-1));
    }
    send(404, {});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { origin: `http://127.0.0.1:${server.address().port}`, actions, requestCount: () => requests };
}

test('binds routed requests to the delivery identity and verifies a real loopback response', async t => {
  const config = await fixture(t);
  const trello = await trelloFixture(t);
  config.trello.baseUrl = trello.origin;
  const adapter = await openDeliverySandbox({ scope, config });
  const comment = op('qa-comment');

  assert.deepEqual(await adapter.observe({ ...comment, id: comment.id.replace(scope.commit, '1'.repeat(40)) }), { state: 'unknown' });
  assert.throws(() => adapter.apply({ kind: 'qa-move', id: comment.id }), /no admite escrituras/);
  assert.equal(trello.requestCount(), 0);
  assert.deepEqual(await adapter.observe(comment), { state: 'absent' });
  await adapter.apply(comment);
  assert.equal((await adapter.observe(comment)).receipt.operationId, comment.id);
  assert.equal(trello.actions.length, 1);
  assert.match(trello.actions[0].data.text, /^```text\nQA Manual local\./);
});

test('rejects foreign scopes, altered seals and real provider hosts before writes', async t => {
  const config = await fixture(t);
  const open = overrides => openDeliverySandbox({ scope, config: { ...config, ...overrides } });
  await assert.rejects(openDeliverySandbox({ scope: { ...scope, branch: 'release/189' }, config }), /transporte LTS/);
  await assert.rejects(open({ drive: { ...config.drive, origin: 'https://www.googleapis.com' } }), /loopback/);
  await assert.rejects(open({ trello: { ...config.trello, baseUrl: 'https://api.trello.com' } }), /loopback/);
  await assert.rejects(open({ trello: { ...config.trello, cardId: '0'.repeat(24) } }), /tarjeta/);
  await assert.rejects(open({ artifacts: {
    ...config.artifacts, installer: { ...config.artifacts.installer, sourceJarSha256: '0'.repeat(64) },
  } }), /mismo JAR/);
  await assert.rejects(open({ artifacts: {
    ...config.artifacts, installer: { ...config.artifacts.installer, sha256: '0'.repeat(64) },
  } }), /huella/);

  const adapter = await open({});
  assert.equal((await adapter.observe(op('jar-seal'))).state, 'applied');
  assert.throws(() => adapter.apply(op('jar-seal')), /no admite escrituras/);
  await writeFile(config.artifacts.jar.path, 'sealed BAD');
  assert.deepEqual(await adapter.observe(op('jar-seal')), { state: 'unknown' });
});
