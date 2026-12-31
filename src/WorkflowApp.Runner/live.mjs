import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { inspectLiveAdoption } from './live-adoption.mjs';
import { createLiveApprovals } from './live-approvals.mjs';
import { loadLiveDecisionPlans } from './live-decision-plans.mjs';
import { withLiveExecutor } from './live-executor.mjs';
import { createTrelloReader } from './live-trello.mjs';
import { createHeadlessWorker, resolveCodexExecutable } from './live-worker.mjs';
import { loadBackendEvidenceResumes } from './live-backend-evidence.mjs';
import { loadLocalRepairAdoptions } from './live-local-repair.mjs';
import { openLiveRelease } from './live-release.mjs';
import { readDeliveryTimings, readLatestPublishedJars } from './live-delivery.mjs';
import { releaseAdapters } from './live-release-adapters.mjs';
import { createLivePortal } from './live-portal.mjs';
import { createPortalPublisher } from './live-portal-publish.mjs';
import { createLiveXGestion, createXGestionPlanRefresher } from './live-xgestion.mjs';
import { createPlanFallback, matchesPlanEvidence } from './live-xgestion-plan.mjs';
import { createLtsBatchSelector, createLtsGroupSelector } from './live-lts-batch.mjs';
import { createBackendPdfRecovery, createLiveBackend, readBackendPlan } from './live-backend.mjs';
import { createBackendQaSteps } from './live-backend-qa.mjs';
import { createManagedQaProvider, createQaEvidenceRequest } from './live-qa.mjs';

const command = promisify(execFile);
const directory = dirname(fileURLToPath(import.meta.url));
const local = join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'WorkflowApp');
const flags = new Set(process.argv.slice(2));
const stopping = new AbortController();
process.on('SIGINT', () => stopping.abort());
process.on('SIGTERM', () => stopping.abort());

async function json(path) {
  return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
}

function readQueuePolicy(value) {
  if (value === undefined) return undefined;
  const { criticalLabelId, pauseLabelId, urgentEntries = [] } = value ?? {};
  if (![criticalLabelId, pauseLabelId].every(id => typeof id === 'string' && /^[a-f0-9]{24}$/.test(id)) ||
      criticalLabelId === pauseLabelId || !Array.isArray(urgentEntries) || urgentEntries.length > 50 ||
      new Set(urgentEntries).size !== urgentEntries.length ||
      urgentEntries.some(entry => typeof entry !== 'string' || !/^[a-f0-9]{24}:[a-f0-9]{24}$/.test(entry)))
    throw new Error('LIVE_QUEUE_POLICY_INVALID');
  return { criticalLabelId, pauseLabelId, urgentEntries: new Set(urgentEntries) };
}

async function run() {
  if (process.platform !== 'win32' || flags.size > 1 ||
      [...flags].some(flag => !['--once', '--verify-configuration', '--published-jars', '--delivery-times'].includes(flag)) || !process.env.SystemRoot)
    throw new Error('LIVE_UNSUPPORTED_HOST');
  const stateDir = await realpath(join(local, 'live'));
  if (flags.has('--published-jars')) {
    console.log(JSON.stringify(await readLatestPublishedJars({ stateDir }), null, 2));
    return;
  }
  if (flags.has('--delivery-times')) {
    console.log(JSON.stringify(readDeliveryTimings(stateDir), null, 2));
    return;
  }
  const configPath = join(stateDir, 'executor.json');
  const config = await json(configPath);
  if (config.schemaVersion !== 1 || config.localPreparation !== true || config.publicationAuthorized !== false)
    throw new Error('LIVE_CONFIG_AUTHORITY_REQUIRED');
  const queuePolicy = readQueuePolicy(config.queuePolicy);
  const selectLtsBatch = createLtsBatchSelector({ stateDir, pauseLabelId: queuePolicy?.pauseLabelId });
  const ltsGroups = createLtsGroupSelector({ stateDir, pauseLabelId: queuePolicy?.pauseLabelId });
  const deferred = config.preparationDeferrals ?? [];
  if (!Array.isArray(deferred) || deferred.some(scope =>
    ![scope?.cardId, scope?.entryActionId].every(id => typeof id === 'string' && /^[a-f0-9]{24}$/.test(id))))
    throw new Error('LIVE_PREPARATION_DEFERRAL_SCOPE');
  const preparationDeferrals = new Set(deferred.map(scope => `${scope.cardId}:${scope.entryActionId}`));
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const guard = resolve(directory, 'Test-LegacyInactive.ps1');
  async function verifyAuthority() {
    const { stdout } = await command(powershell, ['-NoProfile', '-NonInteractive', '-File', guard],
      { windowsHide: true, timeout: 25_000 });
    return stdout.trim() === 'WORKFLOWAPP_EXCLUSIVE';
  }
  const routes = Object.fromEntries(await Promise.all(Object.entries(config.routes).map(async ([branch, route]) => {
    if (!isAbsolute(route.checkout) || branch !== route.branch) throw new Error('LIVE_INVALID_ROUTE');
    return [branch, { ...route, checkout: await realpath(route.checkout) }];
  })));
  const adoptions = await Promise.all(config.adoptions.map(async (name) => {
    if (!/^[a-z0-9_-]+\.json$/.test(name)) throw new Error('LIVE_INVALID_ADOPTION');
    const path = await realpath(join(stateDir, 'adoptions', name));
    if (relative(join(stateDir, 'adoptions'), path) !== name) throw new Error('LIVE_INVALID_ADOPTION');
    return json(path);
  }));
  const releases = await Promise.all((config.deliveryPlans ?? []).map(async name => {
    if (!/^[a-z0-9_-]+\.json$/.test(name)) throw new Error('LIVE_DELIVERY_CONFIG_INVALID');
    const planRoot = join(stateDir, 'delivery-plans');
    const path = await realpath(join(planRoot, name));
    if (relative(planRoot, path) !== name) throw new Error('LIVE_DELIVERY_CONFIG_INVALID');
    const plan = await json(path);
    const adapters = await releaseAdapters({ plan, stateDir, powershell, verifyAuthority });
    const allowed = new Set(plan.allowedEffects ?? []);
    return openLiveRelease({ stateDir, plan, adapters,
      authorize: async (effect) => allowed.has(effect) && await verifyAuthority() });
  }));
  if (!isAbsolute(config.codex)) throw new Error('LIVE_CODEX_PATH_REQUIRED');
  const approvals = config.mobileApprovals === true ? createLiveApprovals({
    envPath: join(homedir(), '.config', 'trello-mcp', 'qa.env'), verifyAuthority,
    decisionPlans: await loadLiveDecisionPlans(stateDir, config.decisionPlans),
    async loadDecisionPlans() {
      const current = await json(configPath);
      if (current.schemaVersion !== 1 || current.localPreparation !== true || current.publicationAuthorized !== false ||
          current.mobileApprovals !== true) throw new Error('LIVE_CONFIG_AUTHORITY_REQUIRED');
      return loadLiveDecisionPlans(stateDir, current.decisionPlans);
    },
  }) : undefined;
  const reader = createTrelloReader({ configPath: join(local, 'pilot.local.json'), qaCorrections: config.qaCorrections });
  const plannedNovelties = new Map();
  const returnKey = (cardId, entryActionId, qaReturnId) => `${cardId}:${entryActionId}:${qaReturnId}`;
  const trello = { async scan() {
    const scan = await reader.scan();
    return { ...scan, cards: scan.cards.map(card => {
      const novelty = plannedNovelties.get(returnKey(card.cardId, card.entryActionId, card.pendingQaCommentId));
      return novelty && card.source === 'xgestion' ? { ...card, ...novelty } : card;
    }) };
  } };
  async function currentBackendReturn(plan, { boardId, sourceListId }) {
    const scan = await trello.scan();
    return scan.boardId === boardId && scan.laneId === sourceListId &&
      scan.cards.some(card => card.cardId === plan.cardId && card.entryActionId === plan.entryActionId &&
        card.pendingQaCommentId === plan.qaReturnId && card.branch === plan.branch &&
        createHash('sha256').update(JSON.stringify(card.qaEvidence)).digest('hex') === plan.evidenceSha256);
  }
  for (const name of config.backendDeliveries ?? []) {
    const plan = await readBackendPlan(stateDir, 'backend-plans', name);
    const provider = createManagedQaProvider();
    releases.push(createLiveBackend({ plan, stateDir, tools: config.backendTools, verifyAuthority,
      qa: options => createBackendQaSteps({ ...options, provider, stateDir }),
      async isCurrent(effect, scope) {
        if (effect === 'qa-baseline')
          return scope?.listId === plan.qa.sourceListId && currentBackendReturn(plan, plan.qa);
        if (effect === 'qa-move' || effect === 'qa-comment') {
          const card = await provider.inspectCard(plan.qa);
          return card.id === plan.cardId && card.boardId === plan.qa.boardId && card.closed === false &&
            [plan.qa.sourceListId, plan.qa.qaListId].includes(scope?.listId) && card.listId === scope.listId &&
            card.entryActionId === plan.entryActionId && card.qaReturnId === plan.qaReturnId;
        }
        return currentBackendReturn(plan, plan.qa);
      },
    }));
  }
  for (const name of config.backendPdfReplays ?? []) {
    const plan = await readBackendPlan(stateDir, 'backend-pdf-plans', name);
    releases.push(createBackendPdfRecovery({ plan, stateDir, planPath: join(stateDir, 'backend-pdf-plans', name),
      scriptPath: join(directory, 'backend-pdf-replay.cjs'), verifyAuthority, isCurrent: () => currentBackendReturn(plan, plan) }));
  }
  for (const name of config.qaEvidenceRequests ?? []) {
    const plan = await readBackendPlan(stateDir, 'qa-evidence-plans', name);
    releases.push(createQaEvidenceRequest({ stateDir, plan, verifyAuthority, provider: createManagedQaProvider() }));
  }
  function matchesXGestionScan(scan, job, release, stage) {
    if (scan?.boardId !== release.qa.boardId || scan?.laneId !== release.qa.sourceListId) return false;
    const card = scan.cards.find(card => card.cardId === release.cardId && card.entryActionId === release.entryActionId);
    return card?.source === 'xgestion' && card.branch === release.branch && !card.pendingValidation &&
      !card.labels?.some(label => label.id && label.id === queuePolicy?.pauseLabelId) &&
      matchesPlanEvidence(release, job.prepared, card, stage) &&
      (stage === 'qa-move' || (card.requirement === job.card.requirement && card.qaEvidence === job.card.qaEvidence &&
        JSON.stringify(card.qaImageAttachments ?? []) === JSON.stringify(job.card.qaImageAttachments ?? [])));
  }
  const planOptions = { stateDir,
    prepare(plan) {
      if (!isAbsolute(config.xgestionGithub ?? '')) throw new Error('LIVE_XG_SCOPE');
      const release = createLiveXGestion({ plan, stateDir, route: routes[plan.branch], powershell, verifyAuthority, selectLtsBatch, ltsGroups,
        async actionsDisabled() {
          const { stdout } = await command(config.xgestionGithub, ['api', 'repos/darioravello89/xgestion2/actions/permissions', '--jq', '.enabled'],
            { windowsHide: true, timeout: 25_000 });
          return stdout.trim() === 'false';
        },
        async isCurrent(job, release, stage) {
          return matchesXGestionScan(await trello.scan().catch(() => null), job, release, stage);
        },
        async isCurrentGroup(pairs, stage) {
          const scan = await trello.scan().catch(() => null);
          return pairs.every(({ job, member }) => matchesXGestionScan(scan, job, member, stage));
        },
      });
      return { plan, release };
    },
    install(deliveries) {
      for (const { plan, release } of deliveries) {
        preparationDeferrals.delete(`${plan.cardId}:${plan.entryActionId}`);
        if (plan.qaReturnId && plan.noveltyAfter) {
          const key = returnKey(plan.cardId, plan.entryActionId, plan.qaReturnId);
          plannedNovelties.set(key, { plannedNoveltyTitle: plan.noveltyTitle, plannedNoveltyAfter: plan.noveltyAfter,
            ...(plan.workerFiles && { plannedFiles: plan.workerFiles }) });
        }
        releases.push(release);
      }
    },
  };
  const refreshXGestionPlans = createXGestionPlanRefresher(planOptions);
  await refreshXGestionPlans(config.xgestionDeliveries);
  const planFallback = config.xgestionAutoPlan === true
    ? createPlanFallback({
      stateDir, provider: createManagedQaProvider(), prepare: planOptions.prepare,
    }) : undefined;
  if (config.portal?.enabled === true) {
    const route = routes.master;
    const { workflowRoot, tools, publish } = config.portal;
    if (route?.source !== 'portal' || route.repository !== 'darioravello89/xportal' || route.remote !== 'origin' ||
        !isAbsolute(workflowRoot ?? '') || !tools || !publish)
      throw new Error('LIVE_PORTAL_CONFIG_INVALID');
    releases.push(createLivePortal({ stateDir, checkout: route.checkout, verifyAuthority,
      lab: { entry: join(directory, 'portal-lab', 'validate.mjs'), workflowRoot, tools },
      publisher: createPortalPublisher({ ...publish, checkout: route.checkout, verifyAuthority, stateDir }),
      async isCurrent(job, stage) {
        const scan = await trello.scan().catch(() => null);
        if (scan?.boardId !== publish.boardId || scan?.laneId !== publish.sourceListId) return false;
        const card = scan.cards.find(card => card.cardId === job.card.cardId && card.entryActionId === job.card.entryActionId);
        return card?.source === 'portal' && card.branch === 'master' &&
          (card.pendingQaCommentId === job.prepared.pendingQaCommentId ||
            stage === 'qa-move' && card.pendingQaCommentId === null) &&
          (stage === 'qa-move' || (card.requirement === job.card.requirement && card.qaEvidence === job.card.qaEvidence));
      },
    }));
  }
  const worker = createHeadlessWorker({ codex: config.codex, runsDir: join(stateDir, 'runs') });
  const backendEvidenceResumes = await loadBackendEvidenceResumes({ stateDir, names: config.backendEvidenceRequests,
    worker, verifyAuthority });
  const localRepairAdoptions = await loadLocalRepairAdoptions({ stateDir, names: config.localRepairAdoptions });
  if (flags.has('--verify-configuration')) {
    if (!await resolveCodexExecutable(config.codex)) throw new Error('LIVE_CODEX_PATH_REQUIRED');
    if (!await verifyAuthority()) throw new Error('LIVE_CONFIG_AUTHORITY_REQUIRED');
    console.log(config.xgestionDeliveries?.length ? 'WORKFLOWAPP_XGESTION_READY'
      : config.portal?.enabled === true ? 'WORKFLOWAPP_PORTAL_READY' : 'WORKFLOWAPP_CONFIGURATION_READY');
    return;
  }

  let xgestionRefreshWarning = false;
  await withLiveExecutor({
    stateDir, routes, adoptions, releases, approvals, backendEvidenceResumes, localRepairAdoptions, queuePolicy, preparationDeferrals, planFallback,
    inspectAdoption: inspectLiveAdoption,
    trello,
    worker,
    verifyAuthority,
    async action({ tick }) {
      do {
        await approvals?.refreshDecisionPlans();
        if (isAbsolute(config.xgestionGithub ?? '')) {
          try {
            const current = await json(configPath);
            if (current.schemaVersion !== 1 || current.localPreparation !== true || current.publicationAuthorized !== false ||
                current.xgestionGithub !== config.xgestionGithub) throw new Error('LIVE_CONFIG_AUTHORITY_REQUIRED');
            await refreshXGestionPlans(current.xgestionDeliveries);
            xgestionRefreshWarning = false;
          } catch {
            if (!xgestionRefreshWarning) console.error('LIVE_XG_PLAN_REFRESH_FAILED');
            xgestionRefreshWarning = true;
          }
        }
        await tick();
        if (flags.has('--once')) break;
        await setTimeout(30_000, undefined, { signal: stopping.signal }).catch(error => {
          if (error.name !== 'AbortError') throw error;
        });
      } while (!stopping.signal.aborted);
    },
  });
}

try { await run(); }
catch (error) {
  const reason = [error?.code, error?.message].find(value => /^(LIVE_[A-Z0-9_]+|RECOVERY_BUSY)$/.test(value));
  console.error(reason ?? 'LIVE_EXECUTOR_UNAVAILABLE');
  process.exitCode = 1;
}
