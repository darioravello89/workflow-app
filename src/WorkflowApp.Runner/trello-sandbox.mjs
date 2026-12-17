import { createHash } from 'node:crypto';

const pageSize = 50;
const maxPages = 30;
const maxBytes = 1_048_576;
const fixtureHeader = 'X-WorkflowApp-Sandbox';
const fixtureContract = 'trello-v1';
const trelloId = /^[a-f0-9]{24}$/;
const strongTag = /^"[A-Za-z0-9._:-]{1,120}"$/;
const markerPrefix = '[workflow-app:';
const fence = '```';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
const unavailable = () => new Error('Trello de ensayo devolvió un resultado que no se pudo verificar.');

function localOrigin(value) {
  if (!matches(value, /^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9][0-9]{0,4}\/?$/))
    throw new Error('Trello de ensayo requiere una dirección loopback con puerto explícito.');
  return new URL(value).origin;
}

async function readJson(response) {
  const parts = [];
  let length = 0;
  for await (const chunk of response.body ?? []) {
    length += chunk.byteLength;
    if (length > maxBytes) throw unavailable();
    parts.push(chunk);
  }
  return JSON.parse(Buffer.concat(parts, length).toString('utf8'));
}

function aliasedId(primary, secondary) {
  if (primary !== undefined && !matches(primary, trelloId) ||
      secondary !== undefined && !matches(secondary, trelloId) ||
      primary !== undefined && secondary !== undefined && primary !== secondary) throw unavailable();
  return primary ?? secondary;
}

function listTransition(action) {
  if (action.type !== 'updateCard') return null;
  const data = action.data;
  const before = aliasedId(data.listBefore?.id, data.old?.idList);
  if (before === undefined && data.listAfter === undefined) return null;
  const after = aliasedId(data.listAfter?.id, data.card.idList);
  if (!before || !after || before === after) throw unavailable();
  return { before, after };
}

// This adapter speaks the Trello card/action shape to a loopback fixture. The extra
// fixture handshake and If-Match contract deliberately do not assume support in real Trello.
export function openTrelloSandbox({
  baseUrl, boardId, cardId, sourceListId, qaListId, cycleId, commit, position, commentText, timeoutMs = 3000,
}) {
  const origin = localOrigin(baseUrl);
  if (![boardId, cardId, sourceListId, qaListId].every(value => matches(value, trelloId)) ||
      sourceListId === qaListId || !matches(cycleId, /^[a-z0-9][a-z0-9._-]{0,127}$/i) ||
      !matches(commit, /^[a-f0-9]{40}$/) || !Number.isFinite(position) || position <= 0 ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 20_000 ||
      typeof commentText !== 'string' || !commentText.trim() || commentText.length > 12_000 ||
      commentText.includes(fence) || commentText.includes(markerPrefix)) {
    throw new Error('El alcance o comentario de Trello de ensayo es inválido.');
  }
  const cardPath = `/1/cards/${cardId}`;
  const operationId = kind => `${cycleId}:${cardId}:${commit}:${kind}`;
  const marker = `${markerPrefix}${digest(operationId('qa-comment'))}]`;
  const text = `${fence}text\n${commentText.replace(/\r\n?/g, '\n').trim()}\n\n${marker}\n${fence}`;

  async function request(method, path, query, tag) {
    const url = new URL(path, origin);
    url.search = new URLSearchParams(query);
    const response = await fetch(url, {
      method, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: 'application/json', [fixtureHeader]: fixtureContract, ...(tag ? { 'If-Match': tag } : {}) },
    });
    if (!response.ok || response.headers.get(fixtureHeader) !== fixtureContract) {
      await response.body?.cancel();
      throw unavailable();
    }
    if (method !== 'GET') {
      await response.body?.cancel();
      return null;
    }
    return { value: await readJson(response), tag: response.headers.get('etag') };
  }

  async function cardSnapshot() {
    const { value: card, tag } = await request('GET', cardPath, { fields: 'id,idBoard,idList,pos,closed' });
    if (card?.id !== cardId || card.idBoard !== boardId || card.closed !== false ||
        ![sourceListId, qaListId].includes(card.idList) || !Number.isFinite(card.pos) || !matches(tag, strongTag)) {
      throw unavailable();
    }
    return { card, tag };
  }

  async function verifyList(id) {
    const { value: list } = await request('GET', `/1/lists/${id}`, { fields: 'id,idBoard,closed' });
    if (list?.id !== id || list.idBoard !== boardId || list.closed !== false) throw unavailable();
  }

  async function actionsAt(tag) {
    const actions = [];
    const seen = new Set();
    let latest = Infinity;
    let before;
    for (let index = 0; index < maxPages; index++) {
      const query = { fields: 'id,type,date,data', filter: 'commentCard,updateCard:idList,updateCard:pos',
        member: 'false', memberCreator: 'false', limit: pageSize, ...(before ? { before } : {}) };
      const page = await request('GET', `${cardPath}/actions`, query);
      if (page.tag !== tag || !Array.isArray(page.value) || page.value.length > pageSize) throw unavailable();
      for (const action of page.value) {
        const at = typeof action?.date === 'string' ? Date.parse(action.date) : NaN;
        if (!matches(action?.id, trelloId) || seen.has(action.id) || !Number.isFinite(at) || at > latest ||
            !['commentCard', 'updateCard'].includes(action.type) || action.data?.card?.id !== cardId ||
            action.data.board && action.data.board.id !== boardId ||
            action.type === 'commentCard' && typeof action.data.text !== 'string') throw unavailable();
        const transition = listTransition(action);
        seen.add(action.id);
        actions.push({ id: action.id, type: action.type, data: action.data, transition });
        before = action.id;
        latest = at;
      }
      if (page.value.length < pageSize) return actions;
    }
    throw unavailable();
  }

  function identify(op) {
    if (!['qa-comment', 'qa-move'].includes(op?.kind) || op.id !== operationId(op.kind)) throw unavailable();
  }

  async function inspect(op) {
    identify(op);
    const first = await cardSnapshot();
    const [actions] = await Promise.all([actionsAt(first.tag), verifyList(sourceListId), verifyList(qaListId)]);
    const { card, tag } = await cardSnapshot();
    if (tag !== first.tag || card.idList !== first.card.idList || card.pos !== first.card.pos) throw unavailable();
    const comments = actions.filter(action => action.type === 'commentCard' && action.data.text.includes(marker));
    if (comments.length > 1 || comments.length === 1 && comments[0].data.text !== text) throw unavailable();
    const comment = comments[0];
    const acknowledge = (action, evidence) => ({
      state: 'applied',
      receipt: { operationId: op.id, digest: digest([op.id, boardId, cardId, action.id, evidence]) },
    });
    const absent = { state: 'absent', tag };
    if (op.kind === 'qa-comment') {
      if (comment) return acknowledge(comment, text);
      if (card.idList === sourceListId) return absent;
      throw unavailable();
    }
    if (!comment) throw unavailable();

    const sinceComment = actions.slice(0, actions.indexOf(comment));
    const moves = sinceComment.filter(action => action.transition);
    if (!moves.length && card.idList === sourceListId) return absent;
    if (moves.length !== 1 || card.idList !== qaListId || card.pos !== position) throw unavailable();
    const move = moves[0];
    if (move.transition.before !== sourceListId || move.transition.after !== qaListId ||
        move.data.card.pos !== undefined && move.data.card.pos !== position ||
        sinceComment.slice(0, sinceComment.indexOf(move)).some(action => action.data.old?.pos !== undefined)) {
      throw unavailable();
    }
    return acknowledge(move, [sourceListId, qaListId, position, comment.id]);
  }

  return {
    async observe(op) {
      try {
        const result = await inspect(op);
        return result.state === 'absent' ? { state: 'absent' } : result;
      } catch {
        return { state: 'unknown' };
      }
    },
    async apply(op) {
      const result = await inspect(op);
      if (result.state === 'applied') return;
      if (op.kind === 'qa-comment') {
        await request('POST', `${cardPath}/actions/comments`, { text }, result.tag);
      } else {
        await request('PUT', cardPath, { idList: qaListId, pos: position }, result.tag);
      }
    },
  };
}
