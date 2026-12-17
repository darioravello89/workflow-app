import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { openTrelloSandbox } from '../../src/WorkflowApp.Runner/trello-sandbox.mjs';

const boardId = 'a'.repeat(24);
const cardId = 'b'.repeat(24);
const sourceListId = 'c'.repeat(24);
const qaListId = 'd'.repeat(24);
const cycleId = 'sandbox-cycle';
const commit = 'e'.repeat(40);
const position = 1024;
const commentText = 'QA Manual\n\nRevisar el caso de ensayo.';
const op = kind => ({ kind, id: `${cycleId}:${cardId}:${commit}:${kind}` });
const comment = op('qa-comment');
const move = op('qa-move');

async function fixture(t) {
  let revision = 1;
  let sequence = 1;
  const card = { id: cardId, idBoard: boardId, idList: sourceListId, pos: 2048, closed: false };
  const history = [];
  const writes = [];
  const cursors = [];
  const control = {};
  const tag = () => `"${revision}"`;
  const addAction = (type, data) => {
    const id = (++sequence).toString(16).padStart(24, '0');
    const date = new Date(Date.UTC(2026, 0, 1) + sequence * 1000).toISOString();
    const action = { id, date, type, data: { ...data, card: { id: cardId, ...data.card }, board: { id: boardId } } };
    history.unshift(action);
    revision++;
    return action;
  };
  const send = (response, status, data) => {
    response.writeHead(status, {
      'Content-Type': 'application/json', 'X-WorkflowApp-Sandbox': 'trello-v1', ETag: tag(),
    });
    response.end(JSON.stringify(data));
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const route = url.pathname;
    if (request.method === 'GET') {
      if (control.redirect && route === `/1/cards/${cardId}`) {
        response.writeHead(302, { Location: '/redirect-target' }).end();
      } else if (route === '/redirect-target') {
        control.followed = true;
        send(response, 200, {});
      } else if (route === `/1/cards/${cardId}`) {
        send(response, 200, card);
      } else if (route === `/1/lists/${sourceListId}` || route === `/1/lists/${qaListId}`) {
        send(response, 200, { id: route.split('/').at(-1), idBoard: boardId, closed: false });
      } else if (route === `/1/cards/${cardId}/actions`) {
        const before = url.searchParams.get('before');
        if (before) cursors.push(before);
        const offset = before && !control.repeatPage ? history.findIndex(action => action.id === before) + 1 : 0;
        send(response, 200, history.slice(offset, offset + Number(url.searchParams.get('limit'))));
      } else send(response, 404, {});
      return;
    }
    if (control.switchScopeAtWrite) {
      card.idList = 'f'.repeat(24);
      revision++;
    }
    if (request.headers['if-match'] !== tag()) {
      send(response, 412, {});
      return;
    }
    if (route === `/1/cards/${cardId}/actions/comments` && request.method === 'POST') {
      addAction('commentCard', { text: url.searchParams.get('text') });
      writes.push({ kind: 'comment', text: url.searchParams.get('text') });
    } else if (route === `/1/cards/${cardId}` && request.method === 'PUT') {
      const listBefore = card.idList;
      const listAfter = url.searchParams.get('idList');
      card.idList = listAfter;
      card.pos = Number(url.searchParams.get('pos'));
      addAction('updateCard', { listBefore: { id: listBefore }, listAfter: { id: listAfter }, card: { pos: card.pos } });
      writes.push({ kind: 'move', idList: listAfter, position: card.pos });
    } else {
      send(response, 404, {});
      return;
    }
    if (control.timeoutAfterWrite) return;
    send(response, 200, {});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  });
  const config = {
    baseUrl: `http://127.0.0.1:${server.address().port}`, boardId, cardId, sourceListId,
    qaListId, position, cycleId, commit, commentText, timeoutMs: 450,
  };
  return { adapter: openTrelloSandbox(config), config, card, addAction, writes, cursors, control };
}

test('adopts a lost comment response, scans to the end and refuses duplicate markers', async t => {
  const { adapter, config, addAction, writes, cursors, control } = await fixture(t);
  assert.deepEqual(await adapter.observe(comment), { state: 'absent' });
  control.timeoutAfterWrite = true;
  await assert.rejects(adapter.apply(comment));
  control.timeoutAfterWrite = false;
  assert.match(writes[0].text, /^```text\nQA Manual\n\nRevisar el caso de ensayo\.\n\n\[workflow-app:[a-f0-9]{64}\]\n```$/);
  for (let i = 0; i < 55; i++) addAction('commentCard', { text: `historical ${i}` });
  const restarted = openTrelloSandbox(config);
  const adopted = await restarted.observe(comment);
  assert.equal(adopted.state, 'applied');
  assert.equal(adopted.receipt.operationId, comment.id);
  assert.ok(cursors.length > 0);
  await restarted.apply(comment);
  assert.equal(writes.length, 1);
  addAction('commentCard', { text: writes[0].text });
  assert.deepEqual(await restarted.observe(comment), { state: 'unknown' });
  await assert.rejects(restarted.apply(comment));
  assert.equal(writes.length, 1);
});

test('requires the managed comment and confirms the exact move and position on restart', async t => {
  const { adapter, config, card, writes, control } = await fixture(t);
  assert.deepEqual(await adapter.observe(move), { state: 'unknown' });
  await assert.rejects(adapter.apply(move));
  await adapter.apply(comment);
  assert.deepEqual(await adapter.observe(move), { state: 'absent' });
  control.timeoutAfterWrite = true;
  await assert.rejects(adapter.apply(move));
  control.timeoutAfterWrite = false;
  const restarted = openTrelloSandbox(config);
  assert.equal((await restarted.observe(move)).state, 'applied');
  assert.deepEqual(writes[1], { kind: 'move', idList: qaListId, position });
  card.pos += 1;
  assert.deepEqual(await restarted.observe(move), { state: 'unknown' });
  await assert.rejects(restarted.apply(move));
  assert.equal(writes.length, 2);
});

test('blocks scope changes, repeated pages, external hosts and redirects', async t => {
  const { adapter, config, addAction, writes, control } = await fixture(t);
  assert.throws(() => openTrelloSandbox({ ...config, baseUrl: 'https://api.trello.com' }));
  assert.throws(() => openTrelloSandbox({ ...config, baseUrl: 'http://localhost:443' }));
  assert.throws(() => openTrelloSandbox({ ...config, commentText: 'texto\n```text' }));
  assert.deepEqual(await adapter.observe({ ...comment, id: comment.id.replace(commit, '1'.repeat(40)) }), { state: 'unknown' });
  control.redirect = true;
  assert.deepEqual(await adapter.observe(comment), { state: 'unknown' });
  assert.equal(control.followed, undefined);
  control.redirect = false;
  for (let i = 0; i < 55; i++) addAction('commentCard', { text: `other ${i}` });
  control.repeatPage = true;
  assert.deepEqual(await adapter.observe(comment), { state: 'unknown' });
  control.repeatPage = false;
  control.switchScopeAtWrite = true;
  await assert.rejects(adapter.apply(comment));
  assert.deepEqual(writes, []);
  assert.deepEqual(await adapter.observe(comment), { state: 'unknown' });
});
