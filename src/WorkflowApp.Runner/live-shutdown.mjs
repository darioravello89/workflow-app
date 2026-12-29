import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, open, readFile, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';

const local = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
const app = join(local, 'WorkflowApp');
const live = join(app, 'live');
const runner = join(local, 'Programs', 'WorkflowApp', 'Runner');
const directory = join(app, 'one-shot-shutdown');
const requestFile = 'live-force-request.json';
const requestPath = join(directory, requestFile);
const statusPath = join(directory, 'live-force-status.json');
const trelloConfig = join(app, 'pilot.local.json');
const id = /^[a-f0-9]{24}$/;
const sha = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;
const requestIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const unresolvedExecution = new Set(['running', 'adopting', 'uncertain', 'approval_sending']);
const duration = 150_000;
const hold = 30_000;
const cmd = promisify(execFile);
const token = entry => entry.cardId + ':' + entry.entryActionId;
const checkedTime = t => Number.isFinite(Date.parse(t));
const hasActiveWork = job => job.in_lane || job.resource || unresolvedExecution.has(job.phase);

function assert(ok, code) { if (!ok) throw Error(code); }

async function asJson(file) {
  try {
    const info = await lstat(file);
    assert(info.isFile() && info.nlink === 1 && info.size < 8 * 1024 * 1024, 'INVALID_FILE');
    return JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

async function write(file, payload, newOnly = false) {
  const temp = newOnly ? file : file + '.' + randomUUID() + '.tmp';
  const handle = await open(temp, 'wx', 0o600);
  try { await handle.writeFile(JSON.stringify(payload, null, 2) + '\n'); await handle.sync(); }
  finally { await handle.close(); }
  if (!newOnly) {
    try { await rename(temp, file); }
    finally { await rm(temp, { force: true }); }
  }
}

async function requestState(folder) {
  const request = await asJson(join(folder, requestFile));
  if (!request) return { state: 'not-armed' };
  assert(requestIdPattern.test(request.id ?? ''), 'INVALID_SHUTDOWN_REQUEST');
  const attempt = await asJson(join(folder, 'live-force-attempt-' + request.id + '.json'));
  return { state: attempt ? 'consumed' : 'armed', requestId: request.id };
}

// The command calls this while holding the same lease as the scheduled watcher.
async function disarmRequest(folder) {
  const current = await requestState(folder);
  if (current.state !== 'armed') return current;
  await rename(join(folder, requestFile), join(folder, 'live-force-cancelled-' + current.requestId + '.json'));
  return { state: 'not-armed' };
}

function entry(card, at = card.entryAt) {
  assert(id.test(card.cardId ?? '') && id.test(card.entryActionId ?? '') && checkedTime(at), 'UNVERIFIED_ENTRY');
  return { cardId: card.cardId, entryActionId: card.entryActionId, enteredAt: at };
}

function readJournal() {
  const db = new DatabaseSync(join(live, 'jobs.sqlite'), { readOnly: true, timeout: 2000 });
  const deliveries = new DatabaseSync(join(live, 'deliveries.sqlite'), { readOnly: true, timeout: 2000 });
  try {
    assert(db.prepare('PRAGMA application_id').get().application_id === 0x57414c56, 'INVALID_JOB_JOURNAL');
    assert(deliveries.prepare('PRAGMA application_id').get().application_id === 0x5741444c, 'INVALID_DELIVERY_JOURNAL');
    const jobs = db.prepare('SELECT id,card,in_lane,phase,resource,entered_at,receipt FROM jobs').all()
      .map(row => ({ ...row, card: JSON.parse(row.card), receipt: JSON.parse(row.receipt) }));
    const plans = deliveries.prepare('SELECT key,scope,closed FROM plans').all()
      .map(row => ({
        ...row, scope: JSON.parse(row.scope),
        effects: new Map(deliveries.prepare('SELECT step,state,receipt FROM effects WHERE plan=?')
          .all(row.key).map(effect => [effect.step, { state: effect.state, receipt: JSON.parse(effect.receipt) }])),
      }));
    return { jobs, plans };
  } finally { db.close(); deliveries.close(); }
}

function track(request, snapshot, journal) {
  const entries = new Map((request.tracked ?? []).map(e => [token(entry(e, e.enteredAt)), e]));
  for (const current of snapshot.cards) {
    const admission = entry(current);
    entries.set(token(admission), admission);
  }
  for (const job of journal.jobs) {
    if (hasActiveWork(job) || Date.parse(job.entered_at) >= Date.parse(request.armedAt)) {
      const admission = entry(job.card, job.entered_at);
      entries.set(token(admission), admission);
    }
  }
  for (const plan of journal.plans.filter(item => !item.closed)) {
    const job = journal.jobs.find(row => row.id === token(plan.scope));
    assert(job, 'OPEN_DELIVERY_WITHOUT_JOB');
    const admission = entry(job.card, job.entered_at);
    entries.set(token(admission), admission);
  }
  return [...entries.values()].sort((a, b) => token(a).localeCompare(token(b)));
}

function closureProof(admission, journal, qaLanes) {
  const key = token(admission);
  const job = journal.jobs.find(row => row.id === key);
  if (!job || job.in_lane) return null;
  const plan = journal.plans.find(row => token(row.scope) === key);
  if (plan) {
    const { scope, closed, effects } = plan;
    const required = ['jar-seal', 'jar-drive', 'jar-ftps', 'qa-comment', 'qa-move'];
    if (scope.branch?.endsWith('-lts')) required.push('installer-seal', 'installer-drive', 'installer-ftps');
    if (!closed || !sha.test(scope.commit ?? '') || !qaLanes.includes(scope.qaListId) ||
        !required.every(step => effects.get(step)?.state === 'verified' &&
          effects.get(step).receipt?.commit === scope.commit)) return null;
    const artifact = effects.get('jar-seal').receipt;
    for (const step of required.filter(s => s.endsWith('-drive') || s.endsWith('-ftps'))) {
      const expected = step.startsWith('installer-') ? effects.get('installer-seal').receipt : artifact;
      const remote = effects.get(step).receipt;
      if (!digest.test(expected.sha256 ?? '') || !Number.isSafeInteger(expected.sizeBytes) || expected.sizeBytes < 1 ||
          remote.sha256 !== expected.sha256 || remote.sizeBytes !== expected.sizeBytes ||
          remote.destination !== scope.targets?.[step] || remote.readBackVerified !== true) return null;
      if (step.startsWith('installer-') && expected.sourceJarSha256 !== artifact.sha256) return null;
    }
    const comment = effects.get('qa-comment').receipt;
    const move = effects.get('qa-move').receipt;
    if (![comment, move].every(item => token(item) === key && item.sha256 === artifact.sha256) ||
        !id.test(comment.commentId ?? '') || comment.commentId !== move.commentId || move.listId !== scope.qaListId) return null;
    return { commentId: move.commentId, listId: move.listId };
  }
  const backend = job.card?.source === 'backend';
  const delivered = backend ? job.receipt?.backendDelivery : job.receipt?.delivery;
  const commit = backend ? delivered?.deploy?.sha : delivered?.commit;
  if (job.phase !== 'delivered' || !sha.test(commit ?? '') ||
      ![delivered?.comment, delivered?.move].every(item => item && token(item) === key && item.commit === commit) ||
      !id.test(delivered.move.commentId ?? '') || delivered.move.commentId !== delivered.comment.commentId ||
      !qaLanes.includes(delivered.move.listId)) return null;
  return { commentId: delivered.move.commentId, listId: delivered.move.listId };
}

function closure(request, snapshot, journal, status) {
  if (snapshot.cards.length) return { ready: false, reason: 'TRELLO_LANE_NOT_EMPTY' };
  if (status?.boardWarning || status?.authorityWarning || !checkedTime(status?.heartbeatAt) ||
      !checkedTime(status.observedAt) || Date.now() - Date.parse(status.heartbeatAt) > duration ||
      Date.now() - Date.parse(status.observedAt) > duration ||
      !Array.isArray(status.cards) || status.cards.length) return { ready: false, reason: 'RUNNER_SNAPSHOT_NOT_READY' };
  if (journal.jobs.some(hasActiveWork) ||
      journal.plans.some(plan => !plan.closed)) return { ready: false, reason: 'PREPARATION_OR_DELIVERY_ACTIVE' };
  const verified = [];
  for (const admission of request.tracked) {
    const proof = closureProof(admission, journal, request.qaLanes);
    if (!proof) return { ready: false, reason: 'ADMISSION_CLOSURE_NOT_VERIFIED', admission: token(admission) };
    verified.push({ ...admission, ...proof });
  }
  return { ready: true, verified };
}

async function activeProcesses(powershell) {
  // No command line or credential leaves this subprocess. The task only needs a count.
  const script = [
    "$ErrorActionPreference='Stop'",
    "$names = \"Name='node.exe' OR Name='powershell.exe' OR Name='pwsh.exe' OR Name='java.exe' OR Name='ISCC.exe' OR Name='python.exe' OR Name='codex.exe'\"",
    "$signature = '(?i)compilar-fat-jar\\.ps1|org\\.apache\\.tools\\.ant\\.launch\\.Launcher|--installer-host\\b|--build-host\\b|live-ftps\\.py|Invoke-DriveChrome\\.ps1|portal-lab[\\\\/]validate\\.mjs|promote-integration-when-idle\\.ps1'",
    '[Console]::WriteLine(@(Get-CimInstance Win32_Process -Filter $names | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -match $signature }).Count)',
  ].join('; ');
  const { stdout } = await cmd(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, timeout: 25_000, maxBuffer: 4096,
  });
  assert(/^\d+$/.test(stdout.trim()), 'PROCESS_CHECK_FAILED');
  return Number(stdout.trim());
}

async function confirmTrelloHandoffs({ verified, laneId, boardId }, authorize) {
  const authorization = await authorize();
  const read = async (path, query) => {
    const url = new URL('https://api.trello.com/1/' + path);
    url.search = new URLSearchParams(query).toString();
    const response = await fetch(url, { headers: { authorization }, redirect: 'error', signal: AbortSignal.timeout(12_000) });
    assert(response.ok, 'TRELLO_CARD_RECHECK_FAILED');
    return response.json();
  };
  for (const item of verified) {
    const [card, action, moves] = await Promise.all([
      read('cards/' + item.cardId, { fields: 'id,idBoard,idList' }),
      read('actions/' + item.commentId, { fields: 'type,date,data', member: 'false', memberCreator: 'false' }),
      read('cards/' + item.cardId + '/actions', { filter: 'updateCard:idList', fields: 'type,date,data', limit: '100' }),
    ]);
    assert(card.id === item.cardId && card.idBoard === boardId && card.idList !== laneId &&
      action.type === 'commentCard' && action.data?.card?.id === item.cardId &&
      Date.parse(action.date) >= Date.parse(item.enteredAt) && Array.isArray(moves) &&
      moves.some(move => move.data?.card?.id === item.cardId && move.data?.listAfter?.id === item.listId &&
        Date.parse(move.date) >= Date.parse(action.date)), 'TRELLO_HANDOFF_RECHECK_FAILED');
  }
}

async function main(mode) {
  assert(process.platform === 'win32' && process.env.SystemRoot, 'WINDOWS_REQUIRED');
  if (mode === '--status') {
    console.log(JSON.stringify(await requestState(directory)));
    return;
  }
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { createTrelloReader, trelloAuthorization } = await import(pathToFileURL(join(runner, 'live-trello.mjs')).href);
  const { withRecoveryLease } = await import(pathToFileURL(join(runner, 'recovery.mjs')).href);
  const reader = createTrelloReader({ configPath: trelloConfig });
  const authority = async () => {
    const { stdout } = await cmd(powershell, ['-NoProfile', '-NonInteractive', '-File', join(runner, 'Test-LegacyInactive.ps1')], {
      windowsHide: true, timeout: 25_000, maxBuffer: 4096,
    });
    assert(stdout.trim() === 'WORKFLOWAPP_EXCLUSIVE', 'RUNNER_AUTHORITY_NOT_VERIFIED');
  };

  const run = async () => {
    if (mode === '--disarm') return disarmRequest(directory);
    const current = await requestState(directory);
    if (mode === '--arm' ? current.state === 'armed' : current.state !== 'armed') return current;

    await authority();
    const config = await asJson(trelloConfig);
    const snapshot = await reader.scan();
    if (mode === '--arm') {
      const { stdout } = await cmd(powershell, ['-NoProfile', '-NonInteractive', '-Command',
        "$ErrorActionPreference='Stop'; (Get-ScheduledTask -TaskName 'XSoft-WorkflowApp-Apagar-Al-Terminar').Settings.Enabled"],
      { windowsHide: true, timeout: 15_000, maxBuffer: 4096 });
      assert(stdout.trim() === 'True', 'SHUTDOWN_TASK_NOT_ENABLED');
      assert(Array.isArray(config?.qaLaneIds) && config.qaLaneIds.length &&
        config.qaLaneIds.every(lane => id.test(lane)), 'QA_LANES_UNVERIFIED');
      const request = { id: randomUUID(), armedAt: snapshot.observedAt, boardId: snapshot.boardId, laneId: snapshot.laneId,
        qaLanes: config.qaLaneIds, tracked: [], firstEmptyAt: null };
      request.tracked = track(request, snapshot, readJournal());
      await write(requestPath, request);
      return { state: 'armed', requestId: request.id, cardsInLane: snapshot.cards.length, tracked: request.tracked.length };
    }
    const request = await asJson(requestPath);
    assert(request?.id === current.requestId && snapshot.boardId === request.boardId &&
      snapshot.laneId === request.laneId && request.boardId === config.boardId && request.laneId === config.laneId &&
      JSON.stringify(request.qaLanes) === JSON.stringify(config.qaLaneIds), 'SCOPE_CHANGED');
    const attemptPath = join(directory, 'live-force-attempt-' + request.id + '.json');
    if (await asJson(attemptPath)) return { state: 'consumed', requestId: request.id };
    const journal = readJournal();
    request.tracked = track(request, snapshot, journal);
    const verdict = closure(request, snapshot, journal, await asJson(join(live, 'status.json')));
    const report = { state: 'waiting', reason: verdict.reason, checkedAt: snapshot.observedAt,
      cardsInLane: snapshot.cards.length, tracked: request.tracked.length, admission: verdict.admission };
    if (mode === '--check') return verdict.ready ? { ...report, state: 'dry-run-clear' } : report;
    if (!verdict.ready) {
      request.firstEmptyAt = null;
      await write(requestPath, request);
      await write(statusPath, report);
      return report;
    }
    const elapsed = Date.parse(snapshot.observedAt) - Date.parse(request.firstEmptyAt);
    if (!Number.isFinite(elapsed) || elapsed > duration) {
      request.firstEmptyAt = snapshot.observedAt;
      await write(requestPath, request);
    }
    if (!Number.isFinite(elapsed) || elapsed < hold || elapsed > duration) {
      report.reason = 'WAIT_SECOND_FRESH_EMPTY_SCAN';
      await write(statusPath, report);
      return report;
    }
    await withRecoveryLease(join(live, 'delivery-authority.sqlite'), async () => {
      await confirmTrelloHandoffs({ ...request, verified: verdict.verified }, trelloAuthorization);
      if (await activeProcesses(powershell)) throw Error('WORKFLOW_PROCESS_ACTIVE');
      const latest = await reader.scan();
      assert(latest.boardId === request.boardId && latest.laneId === request.laneId, 'SCOPE_CHANGED');
      const finalJournal = readJournal();
      const finalTracked = track(request, latest, finalJournal);
      const final = closure({ ...request, tracked: finalTracked }, latest, finalJournal, await asJson(join(live, 'status.json')));
      assert(final.ready && JSON.stringify(finalTracked) === JSON.stringify(request.tracked), 'CLOSURE_CHANGED');
      await authority();
      if (await activeProcesses(powershell)) throw Error('WORKFLOW_PROCESS_ACTIVE');
      const attempt = { requestId: request.id, requestedAt: new Date().toISOString(), verifiedAt: latest.observedAt,
        verified: final.verified.map(token), arguments: ['/s', '/t', '0'] };
      await write(attemptPath, attempt, true);
      await write(statusPath, { state: 'shutdown_requested', ...attempt });
      await cmd(join(process.env.SystemRoot, 'System32', 'shutdown.exe'), attempt.arguments, {
        windowsHide: true, timeout: 10_000, maxBuffer: 4096,
      });
    });
    return { state: 'shutdown_requested', requestId: request.id };
  };
  const result = mode === '--check' ? await run() :
    await withRecoveryLease(join(directory, 'live-force-authority.sqlite'), run);
  console.log(JSON.stringify(result));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [mode, ...extra] = process.argv.slice(2);
    assert(!extra.length && ['--status', '--arm', '--disarm', '--check', '--execute'].includes(mode), 'INVALID_MODE');
    await main(mode);
  } catch (e) {
    const code = /^[A-Z][A-Z_]{2,60}$/.test(e.message) ? e.message : 'SHUTDOWN_CHECK_UNVERIFIED';
    const value = { state: 'waiting', reason: code, checkedAt: new Date().toISOString() };
    if (process.argv[2] === '--execute') {
      try { await write(statusPath, value); } catch { /* Preserve the durable attempt marker. */ }
    }
    console.log(JSON.stringify(value));
    process.exitCode = 1;
  }
}

export { track, closure, closureProof, requestState, disarmRequest };
