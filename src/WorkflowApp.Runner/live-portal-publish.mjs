import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseEnv, promisify } from 'node:util';
import { createManagedQaProvider, lanePlacement, portalQaPriority, qaPlanFingerprint, readQaBaselineIntent,
  recordQaBaselineIntent, verifiedBaseline } from './live-qa.mjs';

const command = promisify(execFile);
const master = 'refs/heads/master';
const canonicalRepo = 'darioravello89/xportal';
const canonicalRemote = `https://github.com/${canonicalRepo}.git`;
const publicPortal = 'https://xgestion.xsoft-sistemas.com/';
const gitId = /^[a-f0-9]{40}$/;
const trelloId = /^[a-f0-9]{24}$/;
const versionPattern = /^\d+\.\d+\.\d+$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const baselineFields = ['requirement', 'preconditions', 'data', 'actions', 'expected'];
const qaCommentLimit = 15_000;
const samePath = (left, right) => isAbsolute(left ?? '') && isAbsolute(right ?? '') && relative(left, right) === '';
const applied = receipt => ({ state: 'applied', receipt });
const absent = (extra = {}) => ({ state: 'absent', safeToRetry: true, ...extra });
const unknown = reason => ({ state: 'unknown', reason });
const normalize = body => typeof body === 'string' ? body.replace(/\r\n?/g, '\n').trim() : '';
const oneBlock = body => {
  const match = /^```text\n([\s\S]+)\n```$/.exec(normalize(body));
  return match && !match[1].includes('```') ? match[1] : null;
};

const remoteSource = [
  'import base64, json, pathlib, re, sys',
  'title = base64.urlsafe_b64decode(sys.argv[1] + "=" * (-len(sys.argv[1]) % 4)).decode("utf-8")',
  'release = pathlib.Path("/home/xsoft-sistemas.com/xportal/current").resolve(strict=True)',
  'assert release.parent == pathlib.Path("/home/xsoft-sistemas.com/xportal/releases")',
  'sha = release.name',
  'assert re.fullmatch(r"[0-9a-f]{40}", sha)',
  'try:',
  '    seal = (release / ".release-sha").read_text(encoding="utf-8").strip()',
  'except PermissionError:',
  '    seal = None',
  'assert seal is None or sha == seal',
  'config = (release / "application/config/version.php").read_text(encoding="utf-8")',
  'version = re.search(r"\\b[0-9]+\\.[0-9]+\\.[0-9]+\\b", next(line for line in config.splitlines() if "version" in line and "=" in line)).group()',
  'manifest = json.loads((release / "application/config/novedades_publicadas.json").read_text(encoding="utf-8"))',
  'entries = [{k: row[k] for k in ("id", "titulo", "version", "fecha")} for row in manifest if row["titulo"] == title]',
  'print(json.dumps(dict(sha=sha, version=version, entries=entries)))',
].join('\n');

async function readPortalRelease(observerRoot, title) {
  const root = await realpath(observerRoot);
  const load = name => import(pathToFileURL(join(root, 'dist', name)).href);
  const [{ loadConfig }, { createSshRunner }, configText] = await Promise.all([
    load('config.js'), load('ssh-runner.js'), readFile(join(root, '.env'), 'utf8'),
  ]);
  // Keep SSH configuration private and out of the worker and Git environments.
  if (configText.length > 65_536) throw new Error('LIVE_PORTAL_OBSERVER_CONFIG_INVALID');
  const encoded = Buffer.from(title).toString('base64url');
  const source = remoteSource.replaceAll("'", "'\\''");
  const output = await createSshRunner(loadConfig(parseEnv(configText))).run(`python3 -c '${source}' '${encoded}'`);
  return JSON.parse(output.trim());
}

async function portalHealthy(url) {
  const start = new URL(url);
  let current = start;
  for (let redirects = 0; redirects < 5; redirects++) {
    const response = await fetch(current, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
    await response.body?.cancel();
    if (response.status === 200) return true;
    const location = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || !location) return false;
    current = new URL(location, current);
    if (current.origin !== start.origin || current.username || current.password) return false;
  }
  return false;
}

function commonScope(scope, config) {
  const card = scope?.card;
  const first = card?.kind === 'first-iteration' && !card.pendingQaCommentId;
  return scope?.branch === 'master' && samePath(scope.checkout, config.checkout) &&
    gitId.test(scope.baseCommit ?? '') && gitId.test(scope.commit ?? '') && scope.commit !== scope.baseCommit &&
    trelloId.test(card?.cardId ?? '') && trelloId.test(card?.entryActionId ?? '') &&
    card.branch === scope.branch && card.source === 'portal' &&
    (first || card.kind === 'qa-correction' && trelloId.test(card.pendingQaCommentId ?? ''));
}

function deploymentScope(receipt, scope) {
  return receipt?.commit === scope.commit && receipt.branch === scope.branch && versionPattern.test(receipt.version ?? '') &&
    datePattern.test(receipt.date ?? '') && receipt.noveltyTitle === scope.noveltyTitle &&
    /^[1-9]\d*$/.test(String(receipt.runId ?? '')) && receipt.url === `https://github.com/${canonicalRepo}/actions/runs/${receipt.runId}`;
}

function qaHours(value) {
  const raw = typeof value === 'number' || typeof value === 'string' ? String(value).trim() : '';
  if (!/^\d{1,6}(?:\.\d{1,2})?$/.test(raw)) return null;
  const [whole, fraction = ''] = raw.split('.');
  return Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
}

function qaText(value, limit) {
  const content = normalize(value);
  return content && content.length <= limit ? content : null;
}

// Mirror the envelope rendered by TicketQaService so the baseline is
// publishable before XPortal is pushed and triggers its deployment.
function baselineFitsTrello(baseline) {
  const sections = new Map();
  for (const row of baseline.scenarios) {
    const sectionId = row.group?.id ?? row.id;
    if (!sections.has(sectionId)) sections.set(sectionId, row.group ? [`${row.group.id}: ${row.group.title}`] : []);
    sections.get(sectionId).push([
      `${row.id}: ${row.title ?? row.requirement}`, `Requisito cubierto: ${row.requirement}`,
      `Precondiciones: ${row.preconditions}`, `Datos: ${row.data}`, `Acciones: ${row.actions}`,
      `Resultado esperado: ${row.expected}`, `Estimación: ${row.hours} h`,
    ].join('\n'));
  }
  const minutes = Math.round(qaHours(baseline.estimatedHours) * 60 / 100);
  const body = [
    'Matriz de escenarios QA — base inicial', '',
    `Estimación primera pasada: ${baseline.estimatedHours} h = ${Math.floor(minutes / 60)} h ${minutes % 60} min`,
    `Preparación: ${baseline.preparationHours} h`, `Complejidad de pruebas: ${baseline.points}`,
    'Base inmutable. No incluye futuras correcciones ni repeticiones.', '',
    ...Array.from(sections.values(), section => section.join('\n\n')),
  ].join('\n\n');
  return body.length + '```text\n\n\nReferencia: XSOFT-QA::BASE\n```'.length + 24 <= qaCommentLimit;
}

export function preparedBaseline(value) {
  if (!value || ![1, 2, 3, 5, 8, 13, 21].includes(value.points) ||
      !Array.isArray(value.scenarios) || !value.scenarios.length || value.scenarios.length > 100) return null;
  const preparation = qaHours(value.preparationHours);
  const estimate = qaHours(value.estimatedHours);
  if (preparation === null || !estimate) return null;
  const decimal = hundredths => (hundredths / 100).toFixed(2);
  const groups = new Map();
  const ids = new Set();
  const scenarios = [];
  let total = preparation;
  for (const row of value.scenarios) {
    const id = qaText(row?.id, 40);
    const duration = qaHours(row?.hours);
    if (!id || ids.has(id) || !duration) return null;
    ids.add(id);
    const details = Object.fromEntries(baselineFields.map(key => [key, qaText(row[key], 2_000)]));
    if (Object.values(details).some(detail => detail === null)) return null;
    const scenario = { id };
    if (row.group !== undefined) {
      const groupId = qaText(row.group?.id, 20);
      const title = qaText(row.group?.title, 200);
      if (!groupId || !title || !/^E[1-9]\d*$/.test(groupId) || !/^E[1-9]\d*(?:\.[1-9]\d*)+$/.test(id) ||
          !id.startsWith(groupId + '.') || groups.has(groupId) && groups.get(groupId) !== title) return null;
      groups.set(groupId, title);
      scenario.group = { id: groupId, title };
    }
    if (row.title !== undefined) {
      scenario.title = qaText(row.title, 200);
      if (!scenario.title) return null;
    }
    scenarios.push({ ...scenario, ...details, hours: decimal(duration) });
    total += duration;
  }
  if (total !== estimate || [...groups.keys()].some(id => ids.has(id))) return null;
  const baseline = { preparationHours: decimal(preparation), estimatedHours: decimal(estimate), points: value.points, scenarios };
  return baselineFitsTrello(baseline) ? baseline : null;
}

function manualGuide(scope) {
  const guide = normalize(scope.qaManual).replace(/^QA Manual\n/, '').trim();
  if (!guide || guide.length > 12_500 || guide.includes('```') ||
      /^Referencia:\s*XSOFT-QA:/im.test(guide) || !guide.includes('Novedades para verificar') ||
      !guide.includes(scope.noveltyTitle)) return null;
  return guide;
}

function qaGuide(scope, deploy, deliveryKey) {
  const guide = manualGuide(scope);
  if (!guide) return null;
  const complete = ['QA Manual', '', `Entrega: ${deliveryKey}`, `XPortal ${deploy.version} · ${deploy.date}`,
    `Rama: master · Commit desplegado: ${scope.commit}`, `Despliegue verificado: ${deploy.url}`,
    ...(scope.card.pendingQaCommentId ? [`Devolución: ${scope.card.pendingQaCommentId}`] : []), '', guide].join('\n');
  return complete.length <= 14_500 ? complete : null;
}

export function createPortalPublisher(config, {
  git = async (checkout, args) => (await command('git', ['-C', checkout, ...args],
    { windowsHide: true, timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' } }))
    .stdout.trim(),
  runs = async (repository, commit) => {
    const { stdout } = await command(config.ghExecutable, ['run', 'list', '--repo', repository, '--workflow', 'deploy.yml',
      '--branch', 'master', '--event', 'push', '--commit', commit, '--limit', '10', '--json',
      'databaseId,headSha,headBranch,event,status,conclusion,url'], { windowsHide: true, timeout: 20_000,
      env: { ...process.env, GH_PROMPT_DISABLED: '1' } });
    return JSON.parse(stdout);
  },
  observeActive = title => readPortalRelease(config.observerRoot, title),
  healthy = () => portalHealthy(config.publicUrl),
  provider = config.qaProvider ?? createManagedQaProvider(),
} = {}) {
  const { checkout, repository, remote, boardId, sourceListId, qaListId, qaListName, verifyAuthority } = config;
  if (![checkout, config.ghExecutable, config.observerRoot].every(path => isAbsolute(path ?? '')) ||
      repository !== canonicalRepo || remote !== canonicalRemote || config.publicUrl !== publicPortal ||
      ![boardId, sourceListId, qaListId].every(value => trelloId.test(value ?? '')) || sourceListId === qaListId ||
      qaListName !== 'LISTO PARA QA (TANO/ALEJO)' || typeof verifyAuthority !== 'function')
    throw new Error('LIVE_PORTAL_PUBLISH_CONFIG_INVALID');

  function qaPlan(scope) {
    const { card } = scope;
    const labels = Array.isArray(card.labels) ? card.labels : [];
    const { branch: priorityBranch, priorityKind } = portalQaPriority(labels, card.name);
    return { product: 'portal', boardId, sourceListId, qaListId, qaListName, cardId: card.cardId,
      entryActionId: card.entryActionId, qaReturnId: card.pendingQaCommentId ?? null, priorityBranch, priorityKind };
  }

  function matchesCard(card, plan) {
    return card?.id === plan.cardId && card.boardId === boardId && card.closed === false &&
      card.entryActionId === plan.entryActionId && card.qaReturnId === plan.qaReturnId;
  }

  function missingRetestMatrix(card, context, plan, scope) {
    const candidates = context.candidates;
    const baseline = preparedBaseline(scope.qaBaseline);
    return context.qa === null && context.cardId === plan.cardId && context.complete === false &&
      Array.isArray(context.comments) && context.comments.length === 0 &&
      Array.isArray(candidates) && candidates.length === 1 && candidates[0].ID_Ticket === scope.card.ticket &&
      matchesCard(card, plan) && card.listId === sourceListId &&
      Array.isArray(card.comments) && card.comments.some(row => row.id === plan.qaReturnId) &&
      !card.comments.some(row => /^\s*(?:```text\s*)?QA Manual\b/i.test(normalize(row.text)) ||
        normalize(row.text).includes(`XSOFT-QA:${plan.cardId}:`)) &&
      baseline && !card.pointsLabels?.some(points => points !== baseline.points) ? baseline : null;
  }

  const intentRoot = config.stateDir && join(config.stateDir, 'portal-qa-baselines');
  const intentFor = (scope, plan) => intentRoot && join(intentRoot, `${plan.entryActionId}-${scope.commit}.json`);

  async function authorize(scope, phase, list = sourceListId) {
    if (!await verifyAuthority() || list === sourceListId && config.isCurrent && !await config.isCurrent(scope, phase)) return false;
    const plan = qaPlan(scope);
    const card = await provider.inspectCard(plan);
    return matchesCard(card, plan) && card.listId === list;
  }

  async function observePush(scope) {
    if (!commonScope(scope, config)) return unknown('alcance-portal-no-verificado');
    try {
      const get = (...args) => git(checkout, args);
      if (await get('remote', 'get-url', '--all', 'origin') !== remote ||
          await get('remote', 'get-url', '--push', '--all', 'origin') !== remote)
        return unknown('remoto-portal-no-verificado');
      const output = await get('ls-remote', '--exit-code', 'origin', master);
      const ref = /^([a-f0-9]{40})\s+refs\/heads\/master$/.exec(output)?.[1];
      if (ref === scope.commit) return applied({ commit: scope.commit, branch: scope.branch, remote });
      return ref === scope.baseCommit ? absent() : unknown('master-remoto-cambio');
    } catch { return unknown('lectura-master-no-disponible'); }
  }

  async function applyPush(scope) {
    const observed = await observePush(scope);
    if (observed.state !== 'absent') return observed;
    const get = (...args) => git(checkout, args);
    const [root, gitDir, commonDir, branch, parents, status] = await Promise.all([
      get('rev-parse', '--show-toplevel'), get('rev-parse', '--git-dir'), get('rev-parse', '--git-common-dir'),
      get('branch', '--show-current'), get('rev-list', '--parents', '-n', '1', 'HEAD'),
      get('status', '--porcelain=v1', '--untracked-files=all'),
    ]);
    if (!samePath(root, checkout) || gitDir !== '.git' || commonDir !== '.git' || branch !== 'master' ||
        parents !== `${scope.commit} ${scope.baseCommit}` || status !== '')
      return unknown('checkout-portal-cambio');
    const plan = qaPlan(scope);
    const feedback = plan.qaReturnId !== null;
    if (!plan.priorityKind || !manualGuide(scope) || !feedback && !preparedBaseline(scope.qaBaseline))
      return unknown('definicion-qa-portal-no-verificada');
    if (!await authorize(scope, 'push')) return unknown('autoridad-portal-no-verificada');
    const qa = await provider.inspectQa(plan);
    const existing = qa.complete === true && qa.qa?.currentPlan && qa.qa.ticketId === scope.card.ticket;
    if (feedback && !existing && !missingRetestMatrix(await provider.inspectCard(plan), qa, plan, scope) ||
        !feedback && (qa.qa || qa.cardId !== plan.cardId || !Array.isArray(qa.comments) || qa.comments.length))
      return unknown('matriz-qa-portal-no-verificada');
    if ((await observePush(scope)).state !== 'absent') return observePush(scope);
    try { await get('push', '--no-follow-tags', 'origin', `${scope.commit}:${master}`); }
    catch { /* A lost response must be reconciled against the remote branch. */ }
    return observePush(scope);
  }

  async function observeDeploy(scope) {
    if (!commonScope(scope, config) || typeof scope.noveltyTitle !== 'string' || !scope.noveltyTitle.trim() ||
        scope.noveltyTitle.length > 200 || /[\u0000-\u001f\u007f]/u.test(scope.noveltyTitle))
      return unknown('novedad-portal-no-verificada');
    try {
      const deployments = await runs(repository, scope.commit);
      if (!Array.isArray(deployments) || deployments.length > 1)
        return unknown('deploy-portal-ambiguo');
      const run = deployments[0];
      if (!run) return unknown('deploy-portal-pendiente');
      if (run.headSha !== scope.commit || run.headBranch !== 'master' || run.event !== 'push' ||
          !Number.isSafeInteger(run.databaseId) || run.databaseId <= 0 ||
          run.url !== `https://github.com/${canonicalRepo}/actions/runs/${run.databaseId}`)
        return unknown('deploy-portal-no-verificado');
      if (run.status !== 'completed') return unknown('deploy-portal-pendiente');
      if (run.conclusion !== 'success') return unknown('deploy-portal-fallo');
      const active = await observeActive(scope.noveltyTitle);
      const [note] = Array.isArray(active?.entries) ? active.entries : [];
      const receipt = { commit: active?.sha, branch: 'master', version: active?.version, date: note?.fecha,
        noveltyTitle: note?.titulo, url: run.url, runId: run.databaseId };
      if (!deploymentScope(receipt, scope) || active.entries.length !== 1 || note.version !== active.version || !await healthy())
        return unknown('release-activo-portal-no-verificado');
      return applied(receipt);
    } catch { return unknown('lectura-deploy-portal-no-disponible'); }
  }

  async function inspectQa(scope, deploy) {
    if (!commonScope(scope, config) || !deploymentScope(deploy, scope)) return unknown('release-portal-no-verificado');
    const plan = qaPlan(scope);
    if (!plan.priorityKind) return unknown('prioridad-portal-no-verificada');
    const deliveryKey = `xportal:${scope.commit}:${plan.qaReturnId ? `qa-${plan.qaReturnId}` : `ingreso-${plan.entryActionId}`}`;
    const guide = qaGuide(scope, deploy, deliveryKey);
    if (!guide) return unknown('guia-portal-no-verificada');
    const [card, context] = await Promise.all([provider.inspectCard(plan), provider.inspectQa(plan)]);
    if (!matchesCard(card, plan) || ![sourceListId, qaListId].includes(card.listId) ||
        !Array.isArray(card.comments) || !Array.isArray(context?.comments)) return unknown('ingreso-portal-no-verificado');
    const qa = context.qa;
    const path = plan.qaReturnId && intentFor(scope, plan);
    const intent = await readQaBaselineIntent(path);
    const baseline = plan.qaReturnId ? (qa ? null : missingRetestMatrix(card, context, plan, scope))
      : preparedBaseline(scope.qaBaseline);
    if (!qa && intent) {
      if (intent.cardId !== plan.cardId || intent.qaReturnId !== plan.qaReturnId || intent.ticketId !== scope.card.ticket ||
          intent.hash !== qaPlanFingerprint({ baseline, currentPlan: baseline })) return unknown('matriz-qa-portal-cambio');
      if (!(Date.now() >= intent.retryAt)) return unknown('creacion-matriz-enviada-sin-confirmacion');
    }
    if (!qa) return baseline && context.cardId === plan.cardId && !context.comments.length && card.listId === sourceListId
      ? absent({ stage: 'baseline', plan, baseline, retry: Boolean(intent) }) : unknown('matriz-qa-portal-no-verificada');
    if (!Number.isSafeInteger(qa.id) || qa.id <= 0 || qa.cardId !== plan.cardId || qa.ticketId !== scope.card.ticket ||
        !qa.baseline || !qa.currentPlan ||
        baseline && qaPlanFingerprint({ baseline }) !== qaPlanFingerprint({ baseline: qa.baseline }))
      return unknown('matriz-qa-portal-no-verificada');
    if (intent && (intent.cardId !== plan.cardId || intent.qaReturnId !== plan.qaReturnId ||
        intent.ticketId !== scope.card.ticket || intent.hash !== qaPlanFingerprint(qa) || qa.revision !== 0))
      return unknown('matriz-qa-portal-cambio');
    const marker = `XSOFT-QA:${plan.cardId}:ENTREGA:${createHash('sha256').update(JSON.stringify(deliveryKey)).digest('hex').slice(0, 32)}`;
    const onCard = card.comments.filter(row => normalize(row.text).includes(marker) || normalize(row.text).includes(`Entrega: ${deliveryKey}`));
    const rows = context.comments.filter(row => row.deliveryKey === deliveryKey);
    const previous = context.comments.filter(row => row.deliveryKey !== deliveryKey && row.iteration > 0);
    const last = previous.slice().sort((a, b) => b.iteration - a.iteration)[0];
    if (last && (!Number.isSafeInteger(last.iteration) || last.trelloStatus !== 'SINCRONIZADO' ||
        !trelloId.test(last.trelloCommentId ?? '') || !card.comments.some(row => row.id === last.trelloCommentId)))
      return unknown('historial-qa-portal-no-verificado');
    if (!plan.qaReturnId && previous.length) return unknown('historial-qa-portal-cambio');
    if (context.complete !== true) {
      const syncable = !context.artifacts?.some(row => row.trelloStatus !== 'SINCRONIZADO') &&
        context.comments.filter(row => row.trelloStatus !== 'SINCRONIZADO').every(row =>
        row.deliveryKey === deliveryKey || row.deliveryKey === 'baseline' &&
        (baseline || intent && row.iteration === 0 && row.trelloStatus !== 'INCIERTO' &&
          oneBlock(row.content)?.endsWith(`\n\nReferencia: XSOFT-QA:${plan.cardId}:BASE`) ||
          row.trelloCommentId && card.comments.some(item => item.id === row.trelloCommentId)));
      return syncable && card.listId === sourceListId && typeof provider.sync === 'function'
        ? absent({ stage: 'sync', qaId: qa.id }) : unknown('matriz-qa-portal-no-verificada');
    }
    if (intent && !verifiedBaseline(card, context, plan)) return unknown('matriz-qa-portal-no-verificada');
    if (!rows.length && !onCard.length && card.listId === sourceListId)
      return absent({ stage: 'guide', plan, qaId: qa.id, deliveryKey, qaManual: guide,
        baselineFingerprint: qaPlanFingerprint({ baseline: qa.baseline }) });
    const iteration = (last?.iteration ?? 0) + 1;
    const expected = guide.replace(/^QA Manual\n/, `QA Manual — Iteración ${iteration}\n`) + `\n\nReferencia: ${marker}`;
    const [row] = rows;
    if (rows.length !== 1 || onCard.length !== 1 || row.iteration !== iteration ||
        row.trelloStatus !== 'SINCRONIZADO' || row.trelloCommentId !== onCard[0].id ||
        !trelloId.test(row.trelloCommentId ?? '') || oneBlock(row.content) !== expected ||
        oneBlock(onCard[0].text) !== expected) return unknown('publicacion-qa-portal-sin-confirmacion');
    return { ...applied({ commit: scope.commit, cardId: plan.cardId, entryActionId: plan.entryActionId,
      commentId: row.trelloCommentId, iteration, qaId: qa.id, deliveryKey }), card, plan };
  }

  function checkQa(scope, deploy) {
    return inspectQa(scope, deploy).catch(() => unknown('lectura-qa-portal-no-disponible'));
  }

  async function applyQaComment(scope, deploy) {
    let observed = await checkQa(scope, deploy);
    if (observed.state !== 'absent') return observed;
    if (!await authorize(scope, 'qa-comment')) return unknown('autoridad-portal-no-verificada');
    if (observed.stage === 'baseline') {
      const sent = qaPlanFingerprint({ baseline: observed.baseline });
      try {
        const path = observed.plan.qaReturnId && intentFor(scope, observed.plan);
        await recordQaBaselineIntent(path, { cardId: observed.plan.cardId, qaReturnId: observed.plan.qaReturnId,
          ticketId: scope.card.ticket, hash: qaPlanFingerprint({ baseline: observed.baseline, currentPlan: observed.baseline }) },
          observed.retry, Date.now());
        await provider.publishBaseline({ cardId: observed.plan.cardId, baseline: observed.baseline });
      }
      catch { /* Re-read the managed matrix instead of repeating an uncertain operation. */ }
      observed = await checkQa(scope, deploy);
      if (observed.state !== 'absent' || observed.stage !== 'guide') return observed;
      if (observed.baselineFingerprint !== sent) return unknown('matriz-qa-portal-cambio');
    }
    if (observed.stage === 'sync') {
      // Backend's sync reads the existing marker and never posts again if the
      // previous outcome is uncertain. It can finish a known rejection.
      try { await provider.sync(observed.qaId); } catch { /* Verify before taking another step. */ }
      return checkQa(scope, deploy);
    }
    if (!await authorize(scope, 'qa-comment')) return unknown('autoridad-portal-no-verificada');
    try { await provider.publish({ qaId: observed.qaId, deliveryKey: observed.deliveryKey, qaManual: observed.qaManual }); }
    catch { /* Backend uses the same stable delivery key; read back before moving. */ }
    return checkQa(scope, deploy);
  }

  async function observeQaMove(scope, deploy) {
    const guide = await checkQa(scope, deploy);
    if (guide.state !== 'applied') return unknown('guia-portal-no-verificada');
    try {
      const lane = await provider.inspectLane(guide.plan);
      const placement = lanePlacement(lane, guide.plan);
      if (placement.state === 'verified' && guide.card.listId === qaListId) return applied({
        ...guide.receipt, listId: qaListId, position: placement.index });
      if (placement.state === 'absent' && placement.moved && guide.card.listId === qaListId) {
        const posted = guide.card.comments.find(row => row.id === guide.receipt.commentId);
        const move = guide.card.qaMove;
        if (trelloId.test(move?.id ?? '') && Date.parse(move.date) >= Date.parse(posted?.date)) {
          const index = [...lane.cards].sort((left, right) => left.pos - right.pos).findIndex(row => row.id === scope.card.cardId);
          return applied({ ...guide.receipt, listId: qaListId, moveId: move.id, position: index });
        }
      }
      if (placement.state === 'absent' &&
          placement.moved === (guide.card.listId === qaListId))
        return absent({ position: placement.position, moved: placement.moved });
      return unknown('destino-qa-portal-no-verificado');
    } catch { return unknown('lectura-destino-portal-no-disponible'); }
  }

  async function applyQaMove(scope, deploy) {
    const observed = await observeQaMove(scope, deploy);
    if (observed.state !== 'absent') return observed;
    if (!await authorize(scope, 'qa-move', observed.moved ? qaListId : sourceListId))
      return unknown('autoridad-portal-no-verificada');
    try { await provider.move({ cardId: scope.card.cardId, listId: qaListId, position: observed.position, moved: observed.moved }); }
    catch { /* The next read determines whether the move occurred. */ }
    return observeQaMove(scope, deploy);
  }

  return { observePush, applyPush, observeDeploy, observeQaComment: checkQa, applyQaComment, observeQaMove, applyQaMove };
}
