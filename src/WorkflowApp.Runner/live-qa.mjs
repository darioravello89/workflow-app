import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { isQaReport, trelloAuthorization } from './live-trello.mjs';

const id = /^[a-f0-9]{24}$/;
const sha = /^[a-f0-9]{64}$/;
const commitId = /^[a-f0-9]{40}$/;
const branchName = /^[a-z0-9][a-z0-9._/-]{0,100}$/i;
const priority = new Map([['bugfix', 0], ['client', 1], ['internal', 2]]);
const fences = String.fromCharCode(96).repeat(3);
const normalize = text => (typeof text === 'string' ? text : '').replace(/\r\n?/g, '\n').trim();
const digest = value => createHash('sha256').update(value).digest('hex');
const plainLine = (value, limit = 120) => typeof value === 'string' && value.trim() === value && value.length > 0 &&
  value.length <= limit && !/[\u0000-\u001f\u007f]/.test(value) && !value.includes(fences);

function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(key =>
    JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  return JSON.stringify(value);
}

export function qaPlanFingerprint(qa) {
  return digest(canonicalJson({ baseline: qa?.baseline ?? null, currentPlan: qa?.currentPlan ?? null }));
}

export async function readQaBaselineIntent(path) {
  if (!path) return null;
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function recordQaBaselineIntent(path, evidence, previous, now) {
  if (!path) return;
  await mkdir(dirname(path), { recursive: true });
  const value = JSON.stringify({ ...evidence, retryAt: now + 60_000 });
  const target = previous ? `${path}.${randomUUID()}.tmp` : path;
  await writeFile(target, value, { flag: 'wx', flush: true });
  if (previous) await rename(target, path);
}

export function verifiedBaseline(card, context, plan) {
  const rows = context.comments.filter(row => row.deliveryKey === 'baseline');
  const [row] = rows;
  if (rows.length !== 1 || row.iteration !== 0 || row.trelloStatus !== 'SINCRONIZADO' ||
      !id.test(row.trelloCommentId ?? '')) return false;
  const suffix = `\n\nReferencia: XSOFT-QA:${plan.cardId}:BASE`;
  const markers = card.comments.filter(comment => commentBody(comment.text)?.endsWith(suffix));
  const body = commentBody(row.content);
  return Boolean(body?.endsWith(suffix) && !body.includes(fences) && markers.length === 1 &&
    markers[0].id === row.trelloCommentId && commentBody(markers[0].text) === body);
}

function verifiedArtifact(artifact, jar) {
  return artifact?.downloadVerified === true && artifact.branch === jar.branch && artifact.commit === jar.commit &&
    artifact.sha256 === jar.sha256 && artifact.sizeBytes === jar.sizeBytes;
}

function driveUrl(value) {
  try {
    const url = new URL(value);
    return url.origin === 'https://drive.google.com' && !url.username && !url.password &&
      /^\/file\/d\/[a-zA-Z0-9_-]+\/(?:view|preview)$/.test(url.pathname) && !url.search && !url.hash;
  } catch { return false; }
}

export function xGestionQaGuide(value) {
  const guide = normalize(value);
  if (guide.includes(fences)) return guide;
  const body = guide.replace(/^QA Manual(?:[ \t]+[—–-][ \t]+[^\n]+)?(?:\n|$)/i, '').trim();
  return /^QA Manual\b/i.test(body) ? guide : body;
}

export function prepareQaDelivery(plan, artifacts) {
  const initial = plan.qaReturnId === null;
  const ftpAtBatchClose = plan.ltsBatchMode !== undefined;
  const driveFirst = ftpAtBatchClose || plan.qaFirst === true;
  if (![plan.cardId, plan.boardId, plan.sourceListId, plan.qaListId, plan.entryActionId]
    .every(value => id.test(value ?? '')) || plan.sourceListId === plan.qaListId ||
      !plainLine(plan.qaListName) || !Number.isSafeInteger(plan.qaId) || plan.qaId <= 0 ||
      !Number.isSafeInteger(plan.qaRevision) || plan.qaRevision < 0 ||
      (initial ? plan.priorIteration !== 0 || plan.priorCommentId !== null
        : !id.test(plan.qaReturnId ?? '') || !id.test(plan.priorCommentId ?? '') ||
          !Number.isSafeInteger(plan.priorIteration) || plan.priorIteration <= 0) ||
      !sha.test(plan.qaPlanHash ?? '') || !branchName.test(plan.branch ?? '') || !commitId.test(plan.commit ?? '') ||
      !priority.has(plan.priorityKind) || !plainLine(plan.noveltyTitle) ||
      (plan.qaFirst !== undefined && (plan.qaFirst !== true || plan.branch.endsWith('-lts') || plan.historicalRetest)) ||
      (ftpAtBatchClose && (plan.branch !== 'release/189-lts' || plan.historicalRetest ||
        !['drive-qa', 'batch-final'].includes(plan.ltsBatchMode))))
    throw new Error('El alcance administrado de QA no está verificado.');
  const { jar, drive, ftps, archive } = artifacts ?? {};
  if (!jar || jar.branch !== plan.branch || jar.commit !== plan.commit || !sha.test(jar.sha256 ?? '') ||
      !Number.isSafeInteger(jar.sizeBytes) || jar.sizeBytes <= 0 || !plainLine(jar.name) ||
      jar.noveltyVerified !== true || jar.noveltyTitle !== plan.noveltyTitle ||
      !verifiedArtifact(drive, jar) || !driveUrl(drive.url) || !plainLine(drive.revision) ||
      (!driveFirst && (!verifiedArtifact(ftps, jar) || !plainLine(ftps.path, 500) ||
        !ftps.path.startsWith('/') || /[@?#]/.test(ftps.path))))
    throw new Error(driveFirst ? 'Falta verificar el JAR exacto y su novedad en Drive.' :
      'Falta verificar el mismo SHA y tamaño del artefacto y la novedad en Drive y FTPS.');
  if (plan.historicalRetest && (initial || !verifiedArtifact(archive, jar) || !driveUrl(archive.url) ||
      !plainLine(archive.revision) || new URL(archive.url).pathname.split('/')[3] === new URL(drive.url).pathname.split('/')[3]))
    throw new Error('La guía requiere una copia histórica de Drive con el mismo SHA y tamaño.');
  const destinations = plan.historicalRetest
    ? [`Drive (copia de esta entrega): ${archive.url}`]
    : driveFirst
    ? [`Drive: ${drive.url}`, `Revisión de Drive: ${drive.revision}`,
      ftpAtBatchClose ? 'FTPS se actualiza con el JAR final al cerrar la tanda.' : 'FTPS se actualiza después del pase a QA.']
    : [`Drive: ${drive.url}`, `FTPS: ${ftps.path}`];
  const guide = xGestionQaGuide(plan.guide);
  if (!guide || guide.length > 12_000 || guide.includes(fences) || /^QA Manual\b/i.test(guide))
    throw new Error('La guía debe contener texto plano y no superar el presupuesto del Backend QA.');
  const deliveryKey = `xgestion:${plan.commit}:${initial ? 'ingreso-' + plan.entryActionId : 'qa-' + plan.qaReturnId}`;
  const qaManual = [
    'QA Manual', '', initial ? 'Primera entrega a QA' : 'Correctivo de QA', `Entrega: ${deliveryKey}`,
    ...(initial ? [] : [`Devolución: ${plan.qaReturnId}`]), `Rama: ${plan.branch}`, `Commit: ${plan.commit}`, '',
    `JAR: ${jar.name}, ${jar.sizeBytes} bytes`, `SHA-256: ${jar.sha256}`,
    ...destinations, `Novedad verificada en el JAR: ${plan.noveltyTitle}`, '',
    guide,
  ].join('\n');
  if (qaManual.length > 14_500) throw new Error('La guía completa excede el límite de QA.');
  return { deliveryKey, qaManual, scope: { cardId: plan.cardId, entryActionId: plan.entryActionId,
    commit: plan.commit, sha256: jar.sha256 } };
}

const unknown = reason => ({ state: 'unknown', reason });
const absent = extra => ({ state: 'absent', ...extra });

function commentBody(text) {
  const current = normalize(text);
  const header = fences + 'text\n';
  const footer = '\n' + fences;
  return current.startsWith(header) && current.endsWith(footer) ?
    current.slice(header.length, -footer.length) : null;
}

function verifiedCard(card, plan) {
  return card?.id === plan.cardId && card.boardId === plan.boardId && card.closed === false &&
    [plan.sourceListId, plan.qaListId].includes(card.listId) && card.entryActionId === plan.entryActionId &&
    card.qaReturnId === plan.qaReturnId;
}

function branchRank(value) {
  const match = /^release\/(?:2\.02\.)?(\d+)(-lts)?$/.exec(value ?? '');
  return match ? Number(match[1]) * 2 + (match[2] ? 0 : 1) : Infinity;
}

function precedes(candidate, plan) {
  const ours = priority.get(plan.priorityKind);
  const theirs = priority.get(candidate.priorityKind);
  const oursBranch = branchRank(plan.branch);
  const theirsBranch = branchRank(candidate.branch);
  if (candidate.unversionedExternal && ours !== 0 && (theirs === undefined || theirs === ours)) return true;
  if (theirs === undefined) {
    // A generic improvement can follow ours only when both client and internal do.
    if (candidate.feature === true && (ours === 0 || ours === 1 &&
        (Number.isFinite(theirsBranch) ? theirsBranch > oursBranch : oursBranch === branchRank('release/189-lts'))))
      return false;
    if (ours !== 0 || oursBranch !== branchRank('release/189-lts')) return null;
    return theirsBranch <= oursBranch;
  }
  if (ours !== theirs) return theirs < ours;
  if (!Number.isFinite(oursBranch) || !Number.isFinite(theirsBranch))
    return oursBranch === branchRank('release/189-lts') ? false : null;
  return theirsBranch <= oursBranch;
}

export function lanePlacement(lane, plan) {
  if (!lane || lane.id !== plan.qaListId || lane.name !== plan.qaListName || lane.boardId !== plan.boardId ||
      lane.closed !== false || !Array.isArray(lane.cards)) return unknown('destino-qa-no-verificado');
  const order = [...lane.cards].sort((left, right) => left.pos - right.pos);
  if (new Set(order.map(card => card.id)).size !== order.length ||
      order.some((card, index) => !id.test(card.id ?? '') || !Number.isFinite(card.pos) || card.pos <= 0 ||
        index > 0 && order[index - 1].pos >= card.pos)) return unknown('posiciones-qa-no-verificadas');
  const incumbent = order.findIndex(card => card.id === plan.cardId);
  const remaining = order.filter(card => card.id !== plan.cardId);
  const keepUnclassified = plan.product === 'portal' || plan.product === 'backend' && plan.priorityKind === 'internal';
  const higher = remaining.map(card => keepUnclassified ? portalPrecedes(card, plan) : precedes(card, plan));
  if (higher.includes(null)) return unknown('prioridad-qa-no-verificada');
  const destination = higher.lastIndexOf(true) + 1;
  if (incumbent === destination) return { state: 'verified', index: destination, listId: lane.id,
    previousId: remaining[destination - 1]?.id ?? null, nextId: remaining[destination]?.id ?? null };
  const before = remaining[destination - 1]?.pos;
  const after = remaining[destination]?.pos;
  const position = before === undefined ? (after ?? 131_072) / 2 :
    after === undefined ? before + 65_536 : before + (after - before) / 2;
  if (!Number.isFinite(position) || position <= (before ?? 0) || after !== undefined && position >= after)
    return unknown('posicion-qa-sin-espacio');
  return absent({ position, listId: lane.id, index: destination, moved: incumbent >= 0 });
}

function portalPrecedes(candidate, plan) {
  const ours = priority.get(plan.priorityKind);
  const theirs = priority.get(candidate.priorityKind);
  const ownVersion = branchRank(plan.priorityBranch);
  const theirVersion = branchRank(candidate.branch);
  // An unclassified card keeps its place relative to incoming improvements.
  if (theirs === undefined) return ours === 0 ? theirVersion <= ownVersion : true;
  if (ours !== theirs) return theirs < ours;
  return theirVersion <= ownVersion;
}

export function createQaSteps({ plan, artifacts, provider, authorize }) {
  const { deliveryKey, qaManual, scope } = prepareQaDelivery(plan, artifacts);
  return createManagedQaSteps({ plan, deliveryKey, qaManual, scope, provider, authorize });
}

export function createManagedQaSteps({ plan, deliveryKey, qaManual, scope, provider, authorize }) {
  // TicketQaService appends the managed reference, then the repository
  // rewrites the first line using the stored iteration number.
  const backend = plan.product === 'backend';
  const marker = `XSOFT-QA:${plan.cardId}:ENTREGA:${digest(JSON.stringify(deliveryKey)).slice(0, 32)}`;
  const managedBody = qaManual.replace('QA Manual\n', `QA Manual — Iteración ${plan.priorIteration + 1}\n`) +
    `\n\nReferencia: ${marker}`;

  async function observeQaComment() {
    try {
      const [card, context] = await Promise.all([provider.inspectCard(plan), provider.inspectQa(plan)]);
      if (!verifiedCard(card, plan) || (!backend && context.complete !== true) || context.qa?.id !== plan.qaId ||
          context.qa?.revision !== plan.qaRevision || qaPlanFingerprint(context.qa) !== plan.qaPlanHash ||
          !Array.isArray(context.comments) || !Array.isArray(card.comments))
        return unknown('alcance-qa-no-verificado');
      const comments = context.comments.filter(row => row.deliveryKey === deliveryKey);
      const earlier = context.comments.filter(row => row.deliveryKey !== deliveryKey && row.iteration > 0)
        .sort((left, right) => right.iteration - left.iteration);
      if (plan.priorIteration === 0 ? earlier.length !== 0
        : earlier[0]?.iteration !== plan.priorIteration || earlier[0]?.trelloCommentId !== plan.priorCommentId)
        return unknown('historial-qa-cambio');
      if (backend && (context.qa.cardId !== plan.cardId || (plan.priorIteration === 0
        ? context.qa.ticketId !== plan.ticketId || context.qa.linkStatus !== 'VINCULADO' || !verifiedBaseline(card, context, plan)
        : earlier[0]?.trelloStatus !== 'SINCRONIZADO' || earlier[1]?.iteration === plan.priorIteration ||
          !card.comments.some(row => row.id === plan.priorCommentId))))
        return unknown('historial-qa-no-verificado');
      const onCard = card.comments.filter(comment => {
        const body = normalize(comment.text);
        return body.includes(`Entrega: ${deliveryKey}`) || body.includes(marker);
      });
      if (!comments.length && !onCard.length) return card.listId === plan.sourceListId && context.complete === true
        ? absent({ safeToRetry: true }) : unknown('qa-sin-guia');
      if (comments.length === 1 && comments[0].trelloStatus !== 'SINCRONIZADO' && typeof provider.sync === 'function' &&
          comments[0].iteration === plan.priorIteration + 1 && commentBody(comments[0].content) === managedBody &&
          onCard.length <= 1 && (!onCard.length || commentBody(onCard[0].text) === managedBody) &&
          card.listId === plan.sourceListId && (!backend || context.qa.linkStatus === 'VINCULADO' &&
            context.comments.filter(row => row.deliveryKey !== deliveryKey).every(row => row.trelloStatus === 'SINCRONIZADO')))
        return absent({ safeToRetry: true, syncOnly: true });
      if (context.complete !== true || comments.length !== 1 || onCard.length !== 1 || comments[0].iteration !== plan.priorIteration + 1 ||
          comments[0].trelloStatus !== 'SINCRONIZADO' || comments[0].trelloCommentId !== onCard[0].id ||
          !id.test(onCard[0].id ?? '') || commentBody(onCard[0].text) !== managedBody ||
          commentBody(comments[0].content) !== managedBody)
        return unknown('guia-aun-no-conciliada');
      return { state: 'verified', qaId: plan.qaId, iteration: comments[0].iteration, commentId: onCard[0].id, deliveryKey };
    } catch {
      return unknown('lectura-qa-no-disponible');
    }
  }

  async function requireAuthority(effect, listId) {
    if (typeof authorize !== 'function' || await authorize(scope, effect, listId) !== true)
      throw new Error('No se verificó la autorización de la entrega.');
  }

  async function applyQaComment() {
    const observed = await observeQaComment();
    if (observed.state === 'verified') return observed;
    if (observed.state !== 'absent') throw new Error('La guía no se pudo verificar antes de publicar.');
    await requireAuthority('qa-comment', plan.sourceListId);
    try {
      if (observed.syncOnly) await provider.sync(plan.qaId);
      else await provider.publish({ qaId: plan.qaId, deliveryKey, qaManual });
    }
    catch { /* Reconcile with the provider even when the POST response is lost. */ }
    const after = await observeQaComment();
    return after.state === 'absent' ? unknown('publicacion-enviada-sin-confirmacion') : after;
  }

  async function observeQaMove() {
    const guide = await observeQaComment();
    if (guide.state !== 'verified') return unknown('guia-qa-no-verificada');
    try {
      const [card, lane] = await Promise.all([provider.inspectCard(plan), provider.inspectLane(plan)]);
      if (!verifiedCard(card, plan)) return unknown('ingreso-qa-no-verificado');
      const placement = lanePlacement(lane, plan);
      if (card.listId === plan.qaListId && placement.state === 'verified')
        return { ...placement, cardId: plan.cardId, commentId: guide.commentId };
      if (backend && card.listId === plan.qaListId && placement.state === 'absent' && placement.moved) {
        const posted = card.comments.find(row => row.id === guide.commentId);
        if (id.test(card.qaMove?.id ?? '') && Date.parse(card.qaMove.date) >= Date.parse(posted?.date)) {
          const position = lane.cards.find(row => row.id === plan.cardId).pos;
          const index = lane.cards.filter(row => row.pos < position).length;
          return { state: 'verified', index, listId: plan.qaListId, cardId: plan.cardId,
            commentId: guide.commentId, moveId: card.qaMove.id };
        }
      }
      if (placement.state !== 'absent' || placement.moved !== (card.listId === plan.qaListId))
        return unknown('lista-y-posicion-qa-no-concordantes');
      // An exact desktop admission still in Development can repeat the verified list transition.
      if (!backend && plan.product !== 'portal' && card.listId === plan.sourceListId)
        return { ...placement, safeToRetry: true };
      return placement;
    } catch {
      return unknown('lectura-destino-qa-no-disponible');
    }
  }

  async function applyQaMove() {
    const observed = await observeQaMove();
    if (observed.state === 'verified') return observed;
    if (observed.state !== 'absent') throw new Error('Falta verificar la guía o el destino de QA.');
    await requireAuthority('qa-move', observed.moved ? plan.qaListId : plan.sourceListId);
    try { await provider.move({ cardId: plan.cardId, listId: observed.listId, position: observed.position, moved: observed.moved }); }
    catch { /* A PUT timeout is not a reason to move twice. */ }
    const after = await observeQaMove();
    return after.state === 'absent' ? unknown('movimiento-enviado-sin-confirmacion') : after;
  }

  return { deliveryKey, qaManual, observeQaComment, applyQaComment, observeQaMove, applyQaMove };
}

const legacyQaFeedback = /^[#*\s]*Devoluci[oó]n\s+de\s+QA\b/iu;
const qaGuide = /^[#*\s]*QA\s+Manual\b/iu;
const listTransition = action => action.type === 'updateCard' ? {
  from: action.data?.listBefore?.id ?? action.data?.old?.idList,
  to: action.data?.listAfter?.id ?? action.data?.card?.idList,
} : {};
const creationTypes = ['createCard', 'copyCard', 'convertToCardFromCheckItem', 'emailCard'];
function portalTransition(action) {
  if (creationTypes.includes(action.type) || action.type === 'moveCardToBoard')
    return { from: action.data?.listBefore?.id, to: action.data?.list?.id ?? action.data?.card?.idList };
  if (action.type === 'moveCardFromBoard') return { from: action.data?.list?.id ?? action.data?.card?.idList };
  return listTransition(action);
}
const bodyLimit = 2_097_152;

function checkedId(value) {
  if (!id.test(value ?? '')) throw new Error('Falta la identidad canónica de Trello.');
  return value;
}

async function responseJson(response) {
  if (!response.ok) throw new Error('El proveedor QA o Trello no confirmó la operación.');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > bodyLimit) throw new Error('La respuesta del proveedor excede el límite verificable.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
}

async function readQaEnvironment(path) {
  const values = {};
  const raw = await readFile(path, 'utf8');
  if (raw.length > 65_536) throw new Error('El archivo privado de QA excede el límite.');
  for (const row of raw.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const match = /^\s*(XSOFT_QA_API_BASE_URL|TICKETS_QA_MCP_SERVICE_TOKEN)\s*=\s*(.+?)\s*$/.exec(row);
    if (match) values[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return { base: values.XSOFT_QA_API_BASE_URL, token: values.TICKETS_QA_MCP_SERVICE_TOKEN };
}

const releaseLabel = name => /^(?:v|release\/|2\.02\.)?(\d{3,4})(-lts)?$/i.exec(normalize(name));

function labelBranch(labels) {
  const versions = labels.flatMap(label => {
    const match = releaseLabel(label.name);
    return match ? [`release/${match[1]}${match[2]?.toLowerCase() ?? ''}`] : [];
  });
  return new Set(versions).size === 1 ? versions[0] : null;
}

function labelPriority(labels) {
  const kinds = new Set(labels.map(label => normalize(label.name).toLowerCase()).flatMap(name => {
    if (/^(bug|bugfix|bug fix|error)$/.test(name)) return ['bugfix'];
    if (/^(mejora interna|xsoft interna)$/.test(name)) return ['internal'];
    if (/^(mejora cliente|mejora externa)$/.test(name)) return ['client'];
    return [];
  }));
  return kinds.size === 1 ? [...kinds][0] : null;
}

export function portalQaPriority(labels, name) {
  const explicit = labelPriority(labels);
  const version = labelBranch(labels);
  const feature = labels.some(label => /^(?:new feature|mejora)$/i.test(normalize(label.name)));
  const company = /\s[-–—]\s+(\d+)\s+\S[^–—]*$/u.exec(normalize(name));
  const reported = feature && company ? (Number(company[1]) === 1 ? 'internal' : 'client') : null;
  return { branch: version, priorityKind: explicit ?? reported };
}

function actionText(row) {
  return normalize(row.data?.text);
}

function isQaFeedback(row) {
  if (row.type !== 'commentCard') return false;
  const text = actionText(row);
  const body = commentBody(text) ?? text;
  return isQaReport(body) || legacyQaFeedback.test(body);
}

function scopeFromHistory(card, history, plan) {
  if (plan.product === 'portal' || plan.qaReturnId === null) {
    const moves = history.filter(row => {
      const { from, to } = portalTransition(row);
      return id.test(from ?? '') || id.test(to ?? '');
    });
    const entry = moves.find(row => {
      const { from, to } = portalTransition(row);
      return to === plan.sourceListId && from !== to;
    });
    const latest = portalTransition(moves[0] ?? {});
    const active = card.idList === plan.sourceListId && moves[0]?.id === entry?.id ||
      card.idList === plan.qaListId && latest.from === plan.sourceListId && latest.to === plan.qaListId &&
        moves[1]?.id === entry?.id;
    if (!active) return { entryActionId: null, qaReturnId: null };
    const feedback = history.find(isQaFeedback);
    return { entryActionId: entry?.id ?? null, qaReturnId: feedback?.id ?? null,
      ...(card.idList === plan.qaListId && { qaMove: { id: moves[0].id, date: moves[0].date } }) };
  }
  const moves = history.filter(row => {
    if (row.type !== 'updateCard') return false;
    const value = listTransition(row);
    return checkedId(value.to) && checkedId(value.from);
  });
  const entry = moves.find(row => listTransition(row).to === plan.sourceListId);
  const latestMove = listTransition(moves[0] ?? {});
  const latestEligible = card.idList === plan.sourceListId && moves[0]?.id === entry?.id ||
    card.idList === plan.qaListId && latestMove.from === plan.sourceListId && latestMove.to === plan.qaListId &&
      moves[1]?.id === entry?.id;
  if (!latestEligible) return { entryActionId: null, qaReturnId: null };
  const feedback = history.find(isQaFeedback);
  return { entryActionId: entry?.id ?? null, qaReturnId: feedback?.id ?? null,
    ...(plan.product === 'backend' && card.idList === plan.qaListId && { qaMove: { id: moves[0].id, date: moves[0].date } }) };
}

// Uses the same managed Backend endpoint as xsoft-skills. Trello reads are
// independent GETs and PUT is restricted to the card, scoped list and position.
export function createManagedQaProvider({
  qaEnvPath = join(homedir(), '.config', 'trello-mcp', 'qa.env'),
  getQaEnvironment = () => readQaEnvironment(qaEnvPath),
  getTrelloAuthorization = trelloAuthorization,
  fetchImpl = fetch,
  previousQueuePriorities,
} = {}) {
  async function trello(path, query = {}, method = 'GET') {
    const url = new URL(`https://api.trello.com/1/${path}`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
    const response = await fetchImpl(url, { method, redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { accept: 'application/json', authorization: await getTrelloAuthorization() } });
    return responseJson(response);
  }

  async function qa(method, endpoint, body) {
    const { base, token } = await getQaEnvironment();
    const url = new URL(base);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !plainLine(token, 2048))
      throw new Error('La configuración privada del Backend QA no es verificable.');
    const response = await fetchImpl(url.href.replace(/\/$/, '') + '/internal/tickets/qa' + endpoint, {
      method, redirect: 'error', signal: AbortSignal.timeout(30_000),
      cache: 'no-store',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await responseJson(response);
    if (result.success !== true || !result.data) throw new Error('El Backend QA no confirmó el resultado.');
    return result.data;
  }

  async function actions(cardId, includeCreation = false) {
    const all = [];
    const seen = new Set();
    let before;
    for (let page = 0; page < 12; page++) {
      const rows = await trello(`cards/${checkedId(cardId)}/actions`, {
        filter: ['updateCard:idList', 'commentCard',
          ...(includeCreation ? [...creationTypes, 'moveCardToBoard', 'moveCardFromBoard'] : [])].join(','),
        fields: 'id,type,date,data', limit: 100,
        ...(before ? { before } : {}),
      });
      if (!Array.isArray(rows) || rows.length > 100) throw new Error('Historial de Trello inesperado.');
      for (const row of rows) {
        if (!id.test(row.id ?? '') || seen.has(row.id) || !Number.isFinite(Date.parse(row.date)))
          throw new Error('No se pudo verificar el orden del historial QA.');
        seen.add(row.id);
        all.push(row);
      }
      if (rows.length < 100) return all.sort((left, right) => right.date.localeCompare(left.date) ||
        right.id.localeCompare(left.id));
      before = rows.at(-1)?.id;
    }
    throw new Error('Historial QA incompleto.');
  }

  return {
    async inspectCard(plan) {
      const cardId = checkedId(plan.cardId);
      const [card, history] = await Promise.all([
        trello(`cards/${cardId}`, { fields: 'id,idList,idBoard,closed,pos,labels' }),
        actions(cardId, plan.product === 'portal' || plan.qaReturnId === null),
      ]);
      return { id: card.id, boardId: card.idBoard, listId: card.idList, closed: card.closed,
        pointsLabels: (card.labels ?? []).map(label => Number(label.name)).filter(points => [1, 2, 3, 5, 8, 13, 21].includes(points)),
        ...scopeFromHistory(card, history, plan),
        comments: history.filter(row => row.type === 'commentCard').map(row => ({ id: row.id, text: actionText(row),
          ...(['portal', 'backend'].includes(plan.product) && { date: row.date }) })) };
    },
    inspectQa(plan) { return qa('GET', `/context?cardId=${checkedId(plan.cardId)}`); },
    async inspectLane(plan) {
      const laneId = checkedId(plan.qaListId);
      const desktop = !['backend', 'portal'].includes(plan.product);
      const [lane, cards] = await Promise.all([
        trello(`lists/${laneId}`, { fields: 'id,idBoard,name,closed' }),
        trello(`lists/${laneId}/cards`, { filter: 'open', fields: `id,idBoard,idList,pos,labels,closed${plan.product === 'backend' ? '' : ',name'}` }),
      ]);
      if (!Array.isArray(cards) || !cards.every(card => card.idBoard === plan.boardId &&
        card.idList === laneId && card.closed === false && Array.isArray(card.labels)))
        throw new Error('No se pudo verificar la lista de QA.');
      const priorities = plan.queuePriorityProofs ?? {};
      const missing = cards.filter(card => !labelPriority(card.labels) && !Object.hasOwn(priorities, card.id));
      const prior = missing.length && previousQueuePriorities
        ? await previousQueuePriorities(missing.map(card => card.id)) : new Map();
      const rows = await Promise.all(cards.map(async card => {
        const labels = portalQaPriority(card.labels, card.name);
        const { branch } = labels;
        let priorityKind = plan.product === 'portal' ? labels.priorityKind : labelPriority(card.labels);
        let conflictingPriority = false;
        const proof = Object.hasOwn(priorities, card.id) ? priorities[card.id] : null;
        const previous = !priorityKind ? prior.get(card.id) ?? [] : [];
        if (proof || previous.length) {
          const history = await actions(card.id);
          const guide = history.find(row => row.type === 'commentCard' &&
            qaGuide.test(commentBody(actionText(row)) ?? actionText(row)));
          const matchesGuide = candidate => guide?.id === candidate.qaCommentId &&
            branch === candidate.branch && priority.has(candidate.priorityKind);
          if (proof && !matchesGuide(proof))
            throw new Error('Cambió la evidencia de prioridad de la cola QA.');
          const verified = new Set(previous.filter(matchesGuide).map(candidate => candidate.priorityKind));
          if (proof) priorityKind = proof.priorityKind;
          else if (verified.size === 1) [priorityKind] = verified;
          else conflictingPriority = verified.size > 1;
        }
        if (desktop && !conflictingPriority) priorityKind ??= labels.priorityKind;
        const feature = card.labels.some(label => /^(?:new feature|mejora)$/i.test(normalize(label.name)));
        // Keep the existing place of an external product with no XGestión release to compare.
        const unversionedExternal = desktop && feature && !conflictingPriority &&
          !card.labels.some(label => releaseLabel(label.name)) &&
          card.labels.some(label => /^(?:xportal|xgestion web|xgestion-pos|app)$/i.test(normalize(label.name)));
        return { id: card.id, pos: card.pos, branch, priorityKind, ...(!priorityKind && feature && { feature }),
          ...(unversionedExternal && { unversionedExternal }) };
      }));
      return { id: lane.id, boardId: lane.idBoard, name: lane.name, closed: lane.closed, cards: rows };
    },
    publish({ qaId, deliveryKey, qaManual }) {
      if (!Number.isSafeInteger(qaId) || qaId <= 0) throw new Error('Falta el ID administrado de QA.');
      return qa('POST', `/${qaId}/iterations`, { deliveryKey, qaManual });
    },
    requestEvidence({ cardId, text }) {
      if (typeof text !== 'string' || text.length > 6500 || commentBody(text) === null ||
          new URLSearchParams({ text }).toString().length > 7000)
        throw new Error('El pedido de evidencia debe estar en un único bloque de texto.');
      return trello(`cards/${checkedId(cardId)}/actions/comments`, { text }, 'POST');
    },
    publishBaseline({ cardId, baseline }) {
      return qa('POST', '/baseline', { ...baseline, cardId: checkedId(cardId) });
    },
    sync(qaId) {
      if (!Number.isSafeInteger(qaId) || qaId <= 0) throw new Error('Falta el ID administrado de QA.');
      return qa('POST', `/${qaId}/sync`, {});
    },
    move({ cardId, listId, position, moved }) {
      checkedId(listId);
      if (!Number.isFinite(position) || position <= 0) throw new Error('La posición en QA no está verificada.');
      return trello(`cards/${checkedId(cardId)}`, { ...(moved ? {} : { idList: listId }), pos: position }, 'PUT');
    },
  };
}

const blockedEvidence = (reason, next = 'Workflow App vuelve a verificar la solicitud de evidencia.') =>
  ({ phase: 'delivery-blocked', reason, next, responsible: 'Ejecutor de Workflow App' });

async function readIntent(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export function createQaEvidenceRequest({ stateDir, plan, provider, verifyAuthority }) {
  const { cardId, entryActionId, qaReturnId, boardId, sourceListId, qaListId, ticket, topic, request } = plan;
  if (![cardId, entryActionId, qaReturnId, boardId, sourceListId, qaListId].every(value => id.test(value ?? '')) ||
      sourceListId === qaListId || plan.qaListName !== 'LISTO PARA QA (TANO/ALEJO)' ||
      !Number.isSafeInteger(ticket) || ticket < 1000 || ticket > 99_999_999 || !/^[a-z0-9_-]{1,80}$/.test(topic ?? '') ||
      !/^release\/\d{3,4}(?:-lts)?$/.test(plan.branch ?? '') || !['internal', 'client', 'bugfix'].includes(plan.priorityKind) ||
      ![plan.workerPin, plan.evidenceSha256, plan.qaPlanHash].every(value => sha.test(value ?? '')) ||
      !Number.isSafeInteger(plan.qaId) || plan.qaId <= 0 || !Number.isSafeInteger(plan.qaRevision) || plan.qaRevision < 0 ||
      typeof request !== 'string' || !request.trim() || request.length > 6000 ||
      /```|Referencia\s+WORKFLOW|[\u0000-\u0009\u000b-\u001f\u007f]/i.test(request))
    throw new Error('LIVE_QA_EVIDENCE_SCOPE');

  const scope = { ...plan, product: 'backend', priorityBranch: plan.branch };
  const marker = `Referencia WORKFLOW QA-EVIDENCIA:${ticket}:${entryActionId}:${topic}`;
  const text = ['```text', 'Solicitud de evidencia para QA', '', request.trim(), '', marker, '```'].join('\n');
  const fingerprint = digest(JSON.stringify(scope));
  const folder = join(stateDir, 'qa-evidence-requests');
  const intentPath = join(folder, `${cardId}-${entryActionId}-${qaReturnId}.json`);
  const matches = ({ card, prepared, receipt, phase, resource }) => ['blocked', 'diagnosed'].includes(phase) && resource === null &&
    ['qa-correction', 'qa-diagnostic'].includes(card.kind) && card.cardId === cardId && card.entryActionId === entryActionId &&
    card.pendingQaCommentId === qaReturnId && card.branch === plan.branch && digest(JSON.stringify(card.qaEvidence)) === plan.evidenceSha256 &&
    prepared?.pin === plan.workerPin && receipt?.pin === plan.workerPin && !prepared.approvedDefinition && !receipt.approval &&
    typeof receipt.sessionId === 'string' && Array.isArray(receipt.files) && receipt.files.length === 0;

  async function observe() {
    const [card, context, lane] = await Promise.all([provider.inspectCard(scope), provider.inspectQa(scope), provider.inspectLane(scope)]);
    if (card.id !== cardId || card.boardId !== boardId || card.closed !== false || card.entryActionId !== entryActionId ||
        card.qaReturnId !== qaReturnId || ![sourceListId, qaListId].includes(card.listId) || !Array.isArray(card.comments) ||
        context.complete !== true || context.qa?.id !== plan.qaId || context.qa.cardId !== cardId ||
        context.qa.revision !== plan.qaRevision || qaPlanFingerprint(context.qa) !== plan.qaPlanHash) return null;
    const requests = card.comments.filter(comment => comment.text?.includes(marker));
    if (requests.length > 1 || requests.length === 1 && (requests[0].text !== text || !id.test(requests[0].id ?? ''))) return null;
    const comment = requests[0];
    const position = lanePlacement(lane, scope);
    const moved = card.listId === qaListId && Boolean(comment) && id.test(card.qaMove?.id ?? '') &&
      Date.parse(card.qaMove.date) >= Date.parse(comment.date);
    return { card, comment, position, moved, completed: moved && position.state === 'verified' };
  }

  return {
    acceptsClosedPreparation: true,
    matches,
    async step(job) {
      if (!matches(job) || !await verifyAuthority()) return blockedEvidence('La autoridad o la devolución de QA ya no están verificadas.');
      try {
        let seen = await observe();
        if (!seen) return blockedEvidence('Cambió la tarjeta, la revisión o la lista de QA.');
        if (!seen.comment) {
          if (!job.inLane || seen.card.listId !== sourceListId || seen.position.state !== 'absent' || seen.position.moved)
            return blockedEvidence('Falta verificar la posición de destino del pedido de evidencia.');
          const intent = await readIntent(intentPath);
          if (intent) return intent.fingerprint === fingerprint
            ? blockedEvidence('El intento de enviar la solicitud quedó con resultado incierto. Falta confirmarlo en Trello.')
            : blockedEvidence('La solicitud pendiente tiene un alcance distinto.');
          if (!await verifyAuthority()) return blockedEvidence('La autoridad cambió antes del envío a QA.');
          await mkdir(folder, { recursive: true });
          await writeFile(intentPath, JSON.stringify({ fingerprint, marker, attemptedAt: new Date().toISOString() }) + '\n',
            { flag: 'wx', mode: 0o600, flush: true });
          try { await provider.requestEvidence({ cardId, text }); }
          catch { /* A lost response is reconciled by reading the marker. */ }
          seen = await observe();
          if (!seen?.comment) return blockedEvidence('El intento de enviar la solicitud quedó con resultado incierto. Falta confirmarlo en Trello.');
        }
        if (!seen.completed) {
          const atSource = job.inLane && seen.card.listId === sourceListId;
          if ((!atSource && !seen.moved) || seen.position.state !== 'absent' || seen.position.moved !== seen.moved || !await verifyAuthority())
            return blockedEvidence('La solicitud está publicada. Falta verificar el destino de QA.');
          try { await provider.move({ cardId, listId: qaListId, position: seen.position.position, moved: seen.moved }); }
          catch { /* Re-read the matching transition before retrying a move. */ }
          seen = await observe();
          if (!seen?.completed) return blockedEvidence('La solicitud está publicada. Falta confirmar el pase a QA.');
        }
        return { phase: 'qa-evidence-requested', reason: null, responsible: 'QA',
          next: 'QA debe adjuntar la evidencia solicitada y devolver la tarjeta a Desarrollo.',
          qaEvidenceRequest: { scope: fingerprint, commentId: seen.comment.id, moveId: seen.card.qaMove.id, qaListId } };
      } catch {
        return blockedEvidence('No se pudo comprobar el pedido de evidencia o su movimiento.');
      }
    },
  };
}
