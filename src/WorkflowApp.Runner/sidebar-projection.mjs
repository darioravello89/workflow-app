const trelloId = /^[0-9a-f]{24}$/;
const threadId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ticketNumber = /^[1-9]\d{0,11}$/;
const stageNames = new Map([
  ['queued', 'En cola'], ['running', 'En ejecución'], ['waiting', 'En espera'], ['paused', 'En pausa'],
  ['blocked', 'Con un bloqueo registrado'], ['approval_pending', 'Pendiente de aprobación'],
  ['approval_wait', 'Pendiente de aprobación'], ['prepared', 'Preparada'], ['delivery-building', 'En compilación'],
  ['delivery-publishing', 'En publicación'], ['post-qa-installer', 'Pendiente del instalador'],
]);
const knownIssues = new Set([
  'SIDEBAR_AMBIGUOUS', 'SIDEBAR_THREAD_UNVERIFIED', 'SIDEBAR_CREATE_PENDING', 'SIDEBAR_PIN_PENDING',
  'SIDEBAR_UNAVAILABLE', 'SIDEBAR_STATE_MISMATCH',
]);

const ticketOf = title => typeof title === 'string' && /^\s*#?(\d+)(?=$|[\s:–—-])/u.exec(title)?.[1];
const isLocal = thread => thread?.hostId === 'local' && (thread.kind === 'codex' || thread.source === 'codex');

function localRows(cards) {
  const rows = new Map();
  for (const card of cards) {
    if (!trelloId.test(card?.cardId ?? '') || !trelloId.test(card.entryActionId ?? '') ||
        !ticketNumber.test(String(card.ticket)) || typeof card.inLane !== 'boolean' || typeof card.finished !== 'boolean') continue;
    const previous = rows.get(card.cardId);
    // Prefer the observed ingress over any older delivery receipt for this ticket.
    if (!previous || (card.inLane && !previous.inLane) ||
        (card.inLane === previous.inLane && card.entryActionId > previous.entryActionId)) rows.set(card.cardId, card);
  }
  return rows.values();
}

async function recent(client) {
  const result = await client.call('list_threads', { mode: 'recent', limit: 50 });
  if (!Array.isArray(result?.threads) || !Array.isArray(result.pinnedThreads) ||
      result.unavailableHosts?.some(host => host === 'local' || host?.hostId === 'local') ||
      result.unavailableSources?.some(source => source === 'codex' || source?.source === 'codex')) {
    throw new Error('SIDEBAR_UNAVAILABLE');
  }
  return {
    visible: [...result.pinnedThreads, ...result.threads].filter(isLocal),
    pinned: new Set(result.pinnedThreads.filter(isLocal).map(thread => thread.id)),
  };
}

async function findChat(client, snapshot, card, record, ticket) {
  const listedIds = snapshot.visible.filter(thread => ticketOf(thread.title) === ticket).map(thread => thread.id);
  const ids = new Set([...listedIds, ...(Array.isArray(card.threadCandidates) ? card.threadCandidates : []),
    record.threadId, record.createPending?.threadId].filter(id => typeof id === 'string' && threadId.test(id)));
  const matches = [];
  for (const id of ids) {
    const result = await client.call('read_thread', { threadId: id, hostId: 'local', includeTurns: false, includeOutputs: false });
    const candidate = result?.thread;
    if (candidate?.id !== id) throw new Error('SIDEBAR_THREAD_UNVERIFIED');
    if (isLocal(candidate) && ticketOf(candidate.title) === ticket) matches.push(id);
  }
  if (matches.length > 1) throw new Error('SIDEBAR_AMBIGUOUS');
  if (record.threadId && matches[0] !== record.threadId) throw new Error('SIDEBAR_THREAD_UNVERIFIED');
  return matches[0];
}

function newChat(card, ticket) {
  const title = (typeof card.title === 'string' ? card.title : '')
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').trim()
    .replace(/^#?\d+\s*(?:[-–—:]\s*)?/u, '').trim();
  const label = stageNames.get(card.phase) ?? 'Pendiente';
  return {
    target: { type: 'projectless' },
    title: `${ticket} - ${title || 'Seguimiento en Workflow App'}`.slice(0, 160),
    prompt: `Seguimiento de la tarjeta ${ticket} en Workflow App. Etapa inicial ${label}. ` +
      'Workflow App tiene a cargo la ejecución. Respondé únicamente «Seguimiento de Workflow App».',
  };
}

export async function reconcileSidebar({ client, cards, state, save }) {
  if (state?.schemaVersion !== 1 || !state.cards || typeof state.cards !== 'object' || Array.isArray(state.cards)) {
    throw new Error('SIDEBAR_STATE_MISMATCH');
  }
  let snapshot = await recent(client);
  const report = { creationAttempts: 0, created: 0, pinned: 0, unpinned: 0, issues: [] };
  for (const card of localRows(cards)) {
    const ticket = String(card.ticket);
    let record = state.cards[card.cardId] ?? { ticket, ownsPin: false };
    if (!card.inLane && !record.createPending && !record.pinIntent && !(card.finished && record.ownsPin)) continue;

    const persist = async changes => {
      const proposed = { ...record, ...changes };
      const next = { ...state, cards: { ...state.cards, [card.cardId]: proposed } };
      await save(next);
      state.cards = next.cards;
      record = proposed;
    };

    try {
      if (String(record.ticket) !== ticket) throw new Error('SIDEBAR_STATE_MISMATCH');
      let id = await findChat(client, snapshot, card, record, ticket);
      if (!id) {
        if (record.createPending) throw new Error('SIDEBAR_CREATE_PENDING');
        if (!card.inLane || report.creationAttempts >= 4) continue;
        await persist({ createPending: { entryActionId: card.entryActionId } });
        report.creationAttempts++;
        let result;
        try {
          result = await client.call('create_thread', newChat(card, ticket));
        } catch {
          throw new Error('SIDEBAR_CREATE_PENDING');
        }
        const createdId = result?.thread?.id ?? result?.threadId ?? result?.id;
        if (typeof createdId === 'string' && threadId.test(createdId)) {
          await persist({ createPending: { ...record.createPending, threadId: createdId } });
        }
        snapshot = await recent(client);
        id = await findChat(client, snapshot, card, record, ticket);
        if (!id) throw new Error('SIDEBAR_CREATE_PENDING');
        report.created++;
      }
      const otherOwner = Object.entries(state.cards).some(([otherCard, value]) => otherCard !== card.cardId && value?.threadId === id);
      if (otherOwner) throw new Error('SIDEBAR_AMBIGUOUS');
      if (record.threadId !== id || record.createPending) await persist({ threadId: id, createPending: null });

      const wasPinned = snapshot.pinned.has(id);
      if (record.pinIntent && wasPinned === (record.pinIntent.sectionId === 'pinned')) {
        await persist({ ownsPin: wasPinned, pinIntent: null });
      } else if (!wasPinned && record.ownsPin && !record.pinIntent) {
        await persist({ ownsPin: false });
      }

      const pin = card.inLane && !card.finished && !wasPinned;
      const unpin = !card.inLane && card.finished && wasPinned && record.ownsPin;
      if (!pin && !unpin) continue;
      const sectionId = pin ? 'pinned' : null;
      if (!record.pinIntent || record.pinIntent.sectionId !== sectionId) await persist({ pinIntent: { sectionId } });
      try {
        await client.call('move_thread_to_sidebar_section', { sectionId, threadId: id, source: 'codex', hostId: 'local' });
      } catch {
        // The sidebar itself is the receipt even if the tool response was lost.
      }
      snapshot = await recent(client);
      if (snapshot.pinned.has(id) !== pin) throw new Error('SIDEBAR_PIN_PENDING');
      await persist({ ownsPin: pin, pinIntent: null });
      if (pin) report.pinned++;
      else report.unpinned++;
    } catch (error) {
      const code = knownIssues.has(error?.message) ? error.message : 'SIDEBAR_UNAVAILABLE';
      report.issues.push({ cardId: card.cardId, code });
    }
  }
  return report;
}
