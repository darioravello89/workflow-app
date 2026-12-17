import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcileSidebar } from '../../src/WorkflowApp.Runner/sidebar-projection.mjs';

const first = {
  cardId: '6b21492da7d4796a05012e4b', entryActionId: '6b2149532995b2a9d62cd434',
  ticket: 25872, title: '25872 - Importe pagado', shortLink: '0bKLcPTE',
  inLane: true, finished: false, phase: 'running', threadCandidates: [],
};
const second = {
  ...first, cardId: '6b21818c8ae0c6f31e0ca2a3', ticket: 25873, title: '25873 - Opciones de productos',
};
const firstThread = '01a25cb2-65d6-71d0-833c-4d86da55a4fe';
const secondThread = '01a1ad55-60b5-7311-adad-224a39498d34';

function fixture() {
  const state = { schemaVersion: 1, cards: {} };
  const calls = [];
  const saved = [];
  const threads = new Map();
  const pinned = new Set();
  const client = {
    async call(name, args) {
      calls.push({ name, args, persisted: saved.at(-1) });
      if (name === 'list_threads') return {
        pinnedThreads: [...pinned].map(id => threads.get(id)), threads: [...threads.values()],
        unavailableHosts: [], unavailableSources: [],
      };
      if (name === 'read_thread') return { thread: threads.get(args.threadId) };
      if (name === 'move_thread_to_sidebar_section') {
        if (args.sectionId === 'pinned') pinned.add(args.threadId);
        else pinned.delete(args.threadId);
        return {};
      }
      throw new Error('unexpected call');
    },
  };
  const remember = (id, title, isPinned = false) => {
    threads.set(id, { kind: 'codex', id, hostId: 'local', title });
    if (isPinned) pinned.add(id);
  };
  const run = cards => reconcileSidebar({ client, state, cards, save: async snapshot => saved.push(structuredClone(snapshot)) });
  return { calls, client, pinned, remember, run, state };
}

test('an uncertain create is never sent again and is reconciled before pinning', async () => {
  const f = fixture();
  const originalCall = f.client.call;
  let createCount = 0;
  f.client.call = async (name, args) => {
    if (name !== 'create_thread') return originalCall(name, args);
    createCount++;
    assert.ok(f.state.cards[first.cardId].createPending);
    assert.equal(args.title, first.title);
    assert.doesNotMatch(args.prompt, /Importe pagado/);
    throw new Error('timeout');
  };
  await f.run([first]);
  await f.run([first]);
  assert.equal(createCount, 1);
  assert.ok(f.state.cards[first.cardId].createPending);
  f.remember(firstThread, first.title);
  await f.run([{ ...first, threadCandidates: [firstThread] }]);
  assert.equal(createCount, 1);
  assert.equal(f.pinned.has(firstThread), true);
  assert.equal(f.state.cards[first.cardId].threadId, firstThread);
  const pin = f.calls.find(call => call.name === 'move_thread_to_sidebar_section');
  assert.equal(pin.persisted.cards[first.cardId].threadId, firstThread);
  assert.ok(pin.persisted.cards[first.cardId].pinIntent);
});

test('a new local chat is bound and pinned, with at most four creations per run', async () => {
  const f = fixture();
  const originalCall = f.client.call;
  let createCount = 0;
  f.client.call = async (name, args) => {
    if (name !== 'create_thread') return originalCall(name, args);
    const id = `01a25cb2-65d6-71d0-833c-${String(++createCount).padStart(12, '0')}`;
    f.remember(id, args.title);
    return { threadId: id };
  };
  const cards = Array.from({ length: 5 }, (_, index) => ({
    ...first, cardId: String(index + 1).padStart(24, '0'), ticket: first.ticket + index,
  }));
  const firstPass = await f.run(cards);
  assert.equal(firstPass.created, 4);
  assert.equal(f.pinned.size, 4);
  assert.deepEqual(firstPass.issues, []);
  const secondPass = await f.run(cards);
  assert.equal(secondPass.created, 1);
  assert.equal(f.pinned.size, 5);
});

test('the chat is reused on QA return and only an owned pin closes after delivery', async () => {
  const f = fixture();
  f.remember(firstThread, first.title);
  f.remember(secondThread, second.title, true);
  await f.run([first, second]);
  const reentry = { ...first, entryActionId: '6b228bddc404fd294d886aa0' };
  await f.run([{ ...reentry, inLane: false, phase: 'post-qa-installer' }, second]);
  assert.equal(f.pinned.has(firstThread), true);
  await f.run([reentry, second]);
  assert.equal(f.state.cards[first.cardId].threadId, firstThread);
  assert.equal(f.calls.filter(x => x.name === 'move_thread_to_sidebar_section').length, 1);
  await f.run([{ ...reentry, inLane: false, finished: true }, { ...second, inLane: false, finished: true }]);
  assert.equal(f.pinned.has(firstThread), false);
  assert.equal(f.pinned.has(secondThread), true);
});

test('multiple verified chats for one ticket are reported without pinning either', async () => {
  const f = fixture();
  f.remember(firstThread, first.title);
  f.remember(secondThread, `${first.ticket} - Retest anterior`);
  const result = await f.run([{ ...first, threadCandidates: [secondThread] }]);
  assert.ok(result.issues.some(issue => issue.cardId === first.cardId && issue.code === 'SIDEBAR_AMBIGUOUS'));
  assert.equal(f.pinned.size, 0);
});
