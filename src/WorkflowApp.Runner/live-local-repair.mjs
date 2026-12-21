import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { workerId } from './live-journal.mjs';

const execute = promisify(execFile);
const digest = value => createHash('sha256').update(value).digest('hex');
const id = /^[a-f0-9]{24}$/;
const commit = /^[a-f0-9]{40}$/;
const hash = /^[a-f0-9]{64}$/;
const runId = /^[a-f0-9]{32}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const planName = /^[a-z0-9_-]{1,80}\.json$/;
const fileName = /^(?:src|test)\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+\.(?:java|json)$/;
const novelty = 'src/META-INF/xsoft/novedades.json';
const origin = 'https://github.com/darioravello89/xgestion2.git';
const samePath = (left, right) => isAbsolute(left ?? '') && isAbsolute(right ?? '') && relative(left, right) === '';

function requireProof(condition) {
  if (!condition) throw new Error('LIVE_LOCAL_REPAIR_UNVERIFIED');
}

async function bytes(path) {
  requireProof(isAbsolute(path ?? ''));
  const stat = await lstat(path);
  requireProof(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= 1024 * 1024 &&
    samePath(path, await realpath(path)));
  const value = await readFile(path);
  requireProof(value.length === stat.size);
  return value;
}

const decode = value => JSON.parse(value.toString('utf8').replace(/^\uFEFF/, ''));
const json = async path => decode(await bytes(path));

async function readGit(checkout, args) {
  return (await execute('git', ['--no-replace-objects', '--no-optional-locks', '--literal-pathspecs', '-C', checkout, ...args],
    { encoding: 'buffer', windowsHide: true, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 })).stdout;
}

function processEnded(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return error.code === 'ESRCH'; }
}

function checkPlan(plan) {
  requireProof(plan?.schemaVersion === 1 &&
    ['cardId', 'entryActionId', 'qaReturnId'].every(key => id.test(plan[key] ?? '')) &&
    ['baseCommit', 'commit', 'tree'].every(key => commit.test(plan[key] ?? '')) && plan.commit !== plan.baseCommit &&
    /^release\/\d{3}(?:-lts)?$/.test(plan.branch ?? '') && isAbsolute(plan.checkout ?? '') &&
    hash.test(plan.preparedPin ?? '') && runId.test(plan.workerId ?? '') && uuid.test(plan.sessionId ?? '') &&
    hash.test(plan.workerResultSha256 ?? '') && Array.isArray(plan.files) && plan.files.length > 0 &&
    plan.files.length <= 64 && new Set(plan.files.map(file => file?.path)).size === plan.files.length &&
    plan.files.some(file => file?.path === novelty) &&
    plan.files.every(file => fileName.test(file?.path ?? '') && !file.path.split('/').some(part => ['.', '..', '.git'].includes(part.toLowerCase())) &&
      hash.test(file.sha256 ?? '') && [' M', '??'].includes(file.change)) &&
    [plan.junit, plan.contract].every(proof => isAbsolute(proof?.path ?? '') &&
      hash.test(proof.sha256 ?? '') && Number.isSafeInteger(proof.count) && proof.count > 0));
}

async function verifyTests(plan) {
  const [junit, contract] = await Promise.all([bytes(plan.junit.path), bytes(plan.contract.path)]);
  const junitText = junit.toString('utf8');
  const contractLines = contract.toString('utf8').trim().split(/\r?\n/);
  requireProof(digest(junit) === plan.junit.sha256 && digest(contract) === plan.contract.sha256 &&
    Number(/(?:^|\r?\n)OK \((\d+) tests?\)\s*$/.exec(junitText)?.[1]) === plan.junit.count &&
    !junitText.includes('FAILURES!!!') && contractLines.length === plan.contract.count &&
    contractLines.every(line => /^PASS .+/.test(line)));
}

async function verifyWorker({ stateDir, job, plan, ended }) {
  const path = join(stateDir, 'runs', digest(plan.workerId));
  const [intent, processRecord, exit, session, result] = await Promise.all([
    ...['intent.json', 'process.json', 'exit.json', 'session.json'].map(name => json(join(path, name))),
    bytes(join(path, 'agent-result.json')),
  ]);
  requireProof(workerId(job.id, job.attempts) === plan.workerId &&
    [intent, processRecord, exit, session].every(record => record.pin === plan.preparedPin) &&
    exit.code === 0 &&
    [exit, session].every(record => record.sessionId === plan.sessionId) &&
    ended(processRecord.pid) && digest(result) === plan.workerResultSha256 && decode(result).outcome === 'blocked');
  if (job.receipt?.partial === true) {
    const sealed = await json(join(path, 'receipt.json'));
    requireProof(exit.completed === true && hash.test(exit.resultSha256 ?? '') &&
      digest(JSON.stringify(sealed)) === exit.resultSha256 && sealed.phase === 'blocked' &&
      sealed.receipt?.pin === plan.preparedPin && sealed.receipt?.sessionId === plan.sessionId &&
      JSON.stringify(sealed.receipt) === JSON.stringify(job.receipt));
  } else requireProof(exit.completed === false);
}

async function verifyGit({ job, plan, run }) {
  requireProof(samePath(plan.checkout, await realpath(plan.checkout)));
  const git = async (...args) => (await run(plan.checkout, args)).toString('utf8').trim();
  const [root, common, branch, head, status, remote, push, lineage, diff] = await Promise.all([
    git('rev-parse', '--show-toplevel'), git('rev-parse', '--path-format=absolute', '--git-common-dir'),
    git('branch', '--show-current'), git('rev-parse', 'HEAD'),
    git('status', '--porcelain=v1', '--untracked-files=all'),
    git('remote', 'get-url', '--all', 'origin'), git('remote', 'get-url', '--push', '--all', 'origin'),
    git('show', '-s', '--format=%P%n%T', plan.commit),
    run(plan.checkout, ['diff', '--name-status', '-z', '--no-renames', plan.baseCommit, plan.commit, '--']),
  ]);
  const changes = diff.toString('utf8').split('\0');
  requireProof(samePath(root, plan.checkout) && samePath(common, job.prepared.gitCommonDir) &&
    branch === plan.branch && head === plan.commit && !status && remote === origin && push === origin &&
    lineage.split(/\r?\n/).join('\n') === plan.baseCommit + '\n' + plan.tree &&
    changes.pop() === '' && changes.length === plan.files.length * 2);
  const expected = new Map(plan.files.map(file => [file.path, file]));
  for (let i = 0; i < changes.length; i += 2) {
    const [kind, path] = changes.slice(i, i + 2);
    const file = expected.get(path);
    requireProof(file && (file.change === '??' ? 'A' : 'M') === kind &&
      digest(await run(plan.checkout, ['show', plan.commit + ':' + path])) === file.sha256);
    expected.delete(path);
  }
  requireProof(!expected.size);
}

export function createLocalRepairAdoption({ stateDir, plan, run = readGit, ended = processEnded }) {
  checkPlan(plan);
  const matches = job => (job.phase === 'uncertain' || job.phase === 'blocked' && job.receipt?.partial === true) &&
    job.inLane && job.card.cardId === plan.cardId && job.card.entryActionId === plan.entryActionId;
  return {
    matches,
    async verify(job) {
      const { prepared, card } = job;
      requireProof(matches(job) && (!job.receipt || job.receipt.partial === true) && card.source === 'xgestion' &&
        card.kind === 'qa-correction' && card.branch === plan.branch && card.pendingQaCommentId === plan.qaReturnId &&
        prepared?.pin === plan.preparedPin && prepared.jobId === plan.workerId && prepared.readOnly === false &&
        prepared.cardId === plan.cardId && prepared.entryActionId === plan.entryActionId &&
        prepared.pendingQaCommentId === plan.qaReturnId && prepared.branch === plan.branch &&
        prepared.repository === 'darioravello89/xgestion2' && prepared.remote === 'origin' &&
        prepared.head === plan.baseCommit && prepared.upstream === plan.baseCommit &&
        samePath(prepared.checkout, plan.checkout) && samePath(job.resource, plan.checkout) &&
        typeof card.qaEvidence === 'string' && digest(JSON.stringify(card.qaEvidence)) === prepared.evidenceSha256);
      await verifyWorker({ stateDir, job, plan, ended });
      await verifyTests(plan);
      await verifyGit({ job, plan, run });
      return { pin: prepared.pin, sessionId: plan.sessionId, files: plan.files,
        tests: [`JUnit: ${plan.junit.count} pruebas focales aprobadas.`, `Contrato local: ${plan.contract.count} casos aprobados.`],
        localRepair: { commit: plan.commit, tree: plan.tree, planSha256: digest(JSON.stringify(plan)) } };
    },
  };
}

export async function loadLocalRepairAdoptions({ stateDir, names = [] }) {
  requireProof(Array.isArray(names) && names.length <= 20 && new Set(names).size === names.length &&
    names.every(name => planName.test(name)));
  if (!names.length) return [];
  const root = join(stateDir, 'local-repair-adoptions');
  requireProof(samePath(root, await realpath(root)));
  const plans = await Promise.all(names.map(name => json(join(root, name))));
  const entries = plans.map(plan => plan.cardId + ':' + plan.entryActionId);
  requireProof(new Set(entries).size === entries.length);
  return plans.map(plan => createLocalRepairAdoption({ stateDir, plan }));
}
