import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import * as workers from '../../src/WorkflowApp.Runner/live-worker.mjs';

const { createHeadlessWorker } = workers;

const sha = 'b'.repeat(40);
const card = { id: '1'.repeat(24), entryActionId: '2'.repeat(24), pendingQaCommentId: '3'.repeat(24),
  kind: 'qa-correction', name: 'Factura A', qaEvidence: { text: 'Mantener un importe por línea.' } };
const pdfCard = { ...card, qaPdfAttachmentId: '4'.repeat(24), qaEvidenceRequestId: '5'.repeat(24),
  requirement: 'Conciliar el importe de la factura adjunta.' };
const sessionId = '21f0a815-1ed1-4e2f-914e-a76cc084a972';

test('reconcilia los bytes del trabajador en un ancestro sin liberar un checkout sucio', async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'workflow-completed-checkout-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const checkout = join(directory, 'development'), buildRoot = join(directory, 'build');
  await mkdir(checkout);
  await mkdir(buildRoot);
  const git = (...args) => execFileSync('git', ['-C', checkout, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  const current = () => git('rev-parse', 'HEAD').toString().trim();
  const commit = async message => {
    git('add', '--', 'fix.bin', 'novedades.json');
    git('-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid', 'commit', '--no-gpg-sign', '-m', message);
    return current();
  };
  git('init', '-b', 'release/189');
  await writeFile(join(checkout, 'fix.bin'), Buffer.from([0, 9, 255]));
  await writeFile(join(checkout, 'novedades.json'), '[]\n');
  const head = await commit('Base de la devolución');
  await writeFile(join(checkout, 'fix.bin'), Buffer.from([0, 10, 254]));
  await writeFile(join(checkout, 'novedades.json'), '["fix"]\n');
  const correction = await commit('Correctivo del trabajador');
  const files = ['fix.bin', 'novedades.json'].map(path => ({ path, change: ' M',
    sha256: createHash('sha256').update(git('cat-file', '--filters', '--path=' + path, correction + ':' + path)).digest('hex') }));
  await writeFile(join(checkout, 'novedades.json'), '["fix", "otra novedad publicada"]\n');
  const released = await commit('Integración del catálogo antes del build');
  const branch = 'release/189', owner = 'manual-qa';
  const snapshot = join(directory, 'snapshot.json');
  await writeFile(snapshot, JSON.stringify({ kind: 'xsoft-build-worktree-v1', repoId: 'xgestion',
    owner, commit: released, branch, repoRoot: buildRoot, developmentRoot: checkout }));
  const job = { resource: checkout, prepared: { head, gitCommonDir: join(checkout, '.git') }, receipt: { files } };
  const delivery = { snapshot, buildRoot, branch, owner, commit: released };
  assert.equal(await workers.verifyCompletedCheckout({ job, delivery }), true);
  assert.equal(await workers.verifyCompletedCheckout({ job, delivery: { ...delivery, owner: 'otro-ingreso' } }), false);
  const dirty = join(checkout, 'preservar.txt');
  await writeFile(dirty, 'trabajo en curso');
  assert.equal(await workers.verifyCompletedCheckout({ job, delivery }), false);
  await unlink(dirty);
  const modified = { ...job, receipt: { files: [{ ...files[0], sha256: '0'.repeat(64) }, files[1]] } };
  assert.equal(await workers.verifyCompletedCheckout({ job: modified, delivery }), false);
});

test('reconcilia un intento sin recibo sólo con entrega exacta, proceso terminado y checkout limpio', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workflow-unsealed-delivery-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = join(root, 'development'), buildRoot = join(root, 'build'), runsDir = join(root, 'runs');
  await mkdir(checkout);
  await mkdir(buildRoot);
  const hash = value => createHash('sha256').update(value).digest('hex');
  const jobId = 'closed-run';
  const run = join(runsDir, hash(jobId));
  await mkdir(run, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const branch = 'release/189';
  const repository = 'darioravello89/xgestion2';
  git('init', '-b', branch);
  git('remote', 'add', 'origin', 'https://github.com/' + repository + '.git');
  const publish = message => {
    git('add', '--', 'fix.txt');
    git('-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid', 'commit', '--no-gpg-sign', '-m', message);
    const next = git('rev-parse', 'HEAD');
    git('update-ref', 'refs/remotes/origin/' + branch, next);
    return next;
  };
  await writeFile(join(checkout, 'fix.txt'), 'Base cuando empezó el intento');
  const base = publish('Ingreso de QA');
  await writeFile(join(checkout, 'fix.txt'), 'Fix publicado');
  const commit = publish('Entrega');
  git('branch', '--set-upstream-to=origin/' + branch);
  await writeFile(join(checkout, 'fix.txt'), 'El desarrollo continuó');
  publish('Siguiente revisión');
  const snapshot = join(root, 'snapshot.json');
  const owner = 'manual-qa';
  await writeFile(snapshot, JSON.stringify({ kind: 'xsoft-build-worktree-v1', repoId: 'xgestion', owner, commit, branch,
    repoRoot: buildRoot, developmentRoot: checkout, buildCheckoutReleased: true }));
  const identity = { jobId, cardId: card.id, entryActionId: card.entryActionId, pendingQaCommentId: card.pendingQaCommentId,
    checkout, branch, repository, remote: 'origin', head: base, upstream: base, gitCommonDir: join(checkout, '.git') };
  const pin = hash(JSON.stringify(identity));
  const job = { phase: 'uncertain', resource: checkout, prepared: { ...identity, pin }, receipt: null };
  const delivery = { snapshot, buildRoot, owner, commit, branch, cardId: card.id,
    entryActionId: card.entryActionId, qaCommentId: card.pendingQaCommentId };
  const write = (file, value) => writeFile(join(run, file + '.json'), JSON.stringify(value));
  await write('intent', { jobId, pin });
  await write('session', { pin, sessionId });
  await write('exit', { pin, sessionId, code: 0, completed: false });
  await write('agent-result', { outcome: 'approval_wait', files: [] });
  await write('process', { pin, pid: process.pid });
  const worker = createHeadlessWorker({ runsDir });
  const allow = async () => true;
  assert.equal(await worker.verifyCompletedDelivery(job, delivery, allow), false, 'Aún hay un dueño activo');
  const child = spawn(process.execPath, ['-e', '']);
  await once(child, 'exit');
  await write('process', { pin, pid: child.pid });
  assert.equal(await worker.verifyCompletedDelivery(job, delivery, async () => false), false);
  assert.equal(await worker.verifyCompletedDelivery(job, delivery, allow), true);
  assert.equal(await worker.verifyCompletedDelivery(job, { ...delivery, qaCommentId: 'c'.repeat(24) }, allow), false);
  await write('agent-result', { outcome: 'blocked', files: ['fix.txt'] });
  assert.equal(await worker.verifyCompletedDelivery(job, delivery, allow), false);
  await write('agent-result', { outcome: 'approval_wait', files: [] });
  await writeFile(join(checkout, 'preservar.txt'), 'Trabajo no publicado');
  await assert.rejects(worker.verifyCompletedDelivery(job, delivery, allow), { code: 'WORKER_CHECKOUT_DIRTY' });
  assert.equal(await readFile(join(checkout, 'preservar.txt'), 'utf8'), 'Trabajo no publicado');
});

test('archiva sólo la preparación sellada cuando el mismo ingreso se entregó desde otro checkout', async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'workflow-superseded-checkout-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const checkout = join(directory, 'development'), archive = join(directory, 'archive');
  await mkdir(checkout);
  const branch = 'release/189-lts', remote = 'origin', repository = 'darioravello89/xgestion2';
  const git = async (cwd, args, encoding = 'utf8') => {
    if (args[0] === 'ls-remote') return `${commit}\trefs/heads/${branch}\n`;
    return execFileSync('git', ['-C', cwd, ...args], { encoding, stdio: ['ignore', 'pipe', 'pipe'] });
  };
  const run = (...args) => git(checkout, args);
  const saveCommit = async message => {
    await run('add', '--', 'fix.txt');
    await run('-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid', 'commit', '--no-gpg-sign', '-m', message);
    return (await run('rev-parse', 'HEAD')).trim();
  };
  await run('init', '-b', branch);
  await run('remote', 'add', remote, `https://github.com/${repository}.git`);
  const path = join(checkout, 'fix.txt');
  await writeFile(path, 'Base\n');
  const head = await saveCommit('Base');
  await run('switch', '-c', 'delivered');
  await writeFile(path, 'Variante entregada\n');
  const commit = await saveCommit('Variante de publicación');
  await run('switch', branch);
  await run('update-ref', `refs/remotes/${remote}/${branch}`, head);
  await run('branch', '--set-upstream-to', `${remote}/${branch}`);
  const contents = Buffer.from('Correctivo local\n');
  await writeFile(path, contents);
  const digest = value => createHash('sha256').update(value).digest('hex');
  const workerCard = { cardId: '1'.repeat(24), entryActionId: '2'.repeat(24), pendingQaCommentId: '3'.repeat(24),
    source: 'xgestion', kind: 'qa-correction', branch };
  const identity = { ...workerCard, checkout, head, upstream: head, gitCommonDir: join(checkout, '.git'), remote, repository,
    readOnly: false, jobId: 'recovered' };
  const prepared = { ...identity, pin: digest(JSON.stringify(identity)) };
  const receipt = { pin: prepared.pin, files: [{ path: 'fix.txt', change: ' M', sha256: digest(contents) }] };
  const job = { card: workerCard, inLane: false, resource: checkout, prepared, receipt, phase: 'prepared' };
  const snapshot = join(directory, 'snapshot.json'), buildRoot = join(directory, 'build');
  const delivery = { snapshot, buildRoot, branch, owner: 'manual-qa', commit, cardId: workerCard.cardId,
    entryActionId: workerCard.entryActionId, qaCommentId: workerCard.pendingQaCommentId };
  await writeFile(snapshot, JSON.stringify({ kind: 'xsoft-build-worktree-v1', repoId: 'xgestion',
    owner: delivery.owner, commit, branch, repoRoot: buildRoot, developmentRoot: join(directory, 'other-development') }));
  const inspect = async () => ({ state: 'applied', result: { phase: 'prepared', receipt } });
  const input = { job, delivery, archive, inspect, git };
  assert.equal(await workers.archiveCompletedCheckout({ ...input, delivery: { ...delivery, qaCommentId: '4'.repeat(24) } }), null);
  await writeFile(path, 'Cambio ajeno\n');
  assert.equal(await workers.archiveCompletedCheckout(input), null);
  assert.equal(await readFile(path, 'utf8'), 'Cambio ajeno\n');
  await writeFile(path, contents);
  const archived = await workers.archiveCompletedCheckout(input);
  assert.equal(archived.deliveredCommit, commit);
  assert.deepEqual(await readFile(join(archive, 'files', 'fix.txt')), contents);
  assert.equal(await run('status', '--porcelain'), '');
  assert.deepEqual(await workers.archiveCompletedCheckout(input), archived);
});

async function fixture(t, behavior = 'success', { loadQaPdf, loadQaImage, loadGifFrames,
  repository = 'xsoft/xgestion2', outputNext = 'Verificar el resultado.', changedFile = 'fix.txt',
  outputTests = [], delivery, requiresVisualApproval = false, codex = { path: process.execPath }, executeOverride } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'workflow-headless-test-'));
  const checkout = await mkdtemp(join(tmpdir(), 'workflow-headless-source-'));
  t.after(() => Promise.all([rm(directory, { recursive: true, force: true }), rm(checkout, { recursive: true, force: true })]));
  const state = { branch: 'release/189-lts', head: sha, upstream: sha, remoteUrl: `git@github.com:${repository}.git`,
    remoteTip: sha, status: '', canFastForward: true };
  const route = { checkout, branch: state.branch, remote: 'origin', repository };
  const commands = [];
  const gitCommands = [];
  const git = async (cwd, args) => {
    assert.equal(cwd.toLowerCase(), checkout.toLowerCase());
    gitCommands.push(args);
    const [op, ...rest] = args;
    if (op === 'symbolic-ref') return state.branch;
    if (op === 'remote') return state.remoteUrl;
    if (op === 'status') return state.status;
    if (op === 'ls-remote') {
      assert.deepEqual(rest, ['--exit-code', 'origin', 'refs/heads/' + state.branch]);
      return state.remoteTip + '\trefs/heads/' + state.branch + '\n';
    }
    if (op === 'fetch') {
      state.upstream = state.remoteTip;
      if (state.dirtyAfterFetch) state.status = ' M concurrent.java\0';
      return '';
    }
    if (op === 'merge-base') {
      if (!state.canFastForward || state.localAhead && rest[1] === state.head && rest[2] === state.remoteTip)
        throw Object.assign(new Error('not an ancestor'), { code: 1 });
      return '';
    }
    if (op === 'merge') {
      assert.deepEqual(rest, ['--ff-only', '--no-autostash', state.remoteTip]);
      state.head = state.remoteTip;
      return '';
    }
    if (op === 'rev-parse') {
      if (rest.includes('--show-toplevel') || rest.includes('--git-common-dir')) return checkout;
      if (rest.includes('--symbolic-full-name')) return 'refs/remotes/origin/' + state.branch;
      if (rest.includes('@{upstream}')) return state.upstream;
      return state.head;
    }
    throw new Error(`Git fixture received unexpected operation ${op}`);
  };
  const execute = (command, argv, options) => {
    const invocation = { command, argv, options };
    commands.push(invocation);
    const proposal = behavior === 'proposal' || behavior === 'proposal-with-references' || behavior === 'proposal-with-changes';
    const keepsWip = behavior === 'diagnosed-with-wip' || behavior === 'tamper-during-diagnosis';
    const diagnosed = behavior === 'diagnosed' || keepsWip;
    const blocked = behavior === 'no-change-blocked';
    const references = behavior === 'proposal-with-references' || behavior === 'blocked-with-references';
    const changed = behavior === 'proposal-with-changes' || !proposal && !references && !diagnosed && !blocked;
    if (behavior !== 'delayed' && !keepsWip) state.status = changed ? `?? ${changedFile}\0` : '';
    const output = argv[argv.indexOf('--output-last-message') + 1];
    const script = `
      const fs = require('node:fs');
      process.stdin.resume();
      console.log(JSON.stringify({type:'thread.started',thread_id:${JSON.stringify(sessionId)}}));
      function finish() {
        if (${JSON.stringify(behavior)} !== 'interrupted') {
          if (${changed}) {
            fs.mkdirSync(require('node:path').dirname(${JSON.stringify(changedFile)}), { recursive: true });
            fs.writeFileSync(${JSON.stringify(changedFile)},'Qa fix');
          }
          if (${behavior === 'tamper-during-diagnosis'}) fs.writeFileSync('src-existing.java','Un cambio no previsto');
          fs.writeFileSync(${JSON.stringify(output)}, JSON.stringify({
            outcome:${JSON.stringify(proposal ? 'approval_wait' : references || blocked || behavior === 'partial-blocked' ? 'blocked' : diagnosed ? 'diagnosed' : 'prepared')},
            summary:'Resultado local.', next:${JSON.stringify(outputNext)},
            files:${JSON.stringify(references ? ['src/manual.md'] : changed ? [changedFile] : [])},
            tests:${JSON.stringify(outputTests)}, flow:'Revisar el caso',dataChanges:'Se conservan las tablas existentes.',
            requiresVisualApproval:${JSON.stringify(requiresVisualApproval)}, delivery:${JSON.stringify(delivery)}
          }));
          console.log(JSON.stringify({type:'turn.completed'}));
        }
        process.exit(${behavior === 'interrupted' ? 9 : 0});
      }
      ${behavior === 'delayed' ? "process.stdin.once('end', () => setTimeout(finish, 350));" : 'finish();'}`;
    const child = spawn(process.execPath, ['-e', script], options);
    const end = child.stdin.end.bind(child.stdin);
    child.stdin.end = (prompt, ...args) => {
      invocation.prompt = prompt;
      return end(prompt, ...args);
    };
    if (behavior === 'delayed') child.once('close', () => { state.status = `?? ${changedFile}\0`; });
    return child;
  };
  const servers = [{ name: 'trello', transport: { type: 'stdio' }, enabled: true },
    { name: 'example-connector', transport: { type: 'streamable_http' }, enabled: true }];
  const listMcp = async (_command, _checkout, overrides) => servers.map(server => ({
    ...server, enabled: !overrides.some(value => value.startsWith('mcp_servers.' + server.name + '=')),
  }));
  const worker = createHeadlessWorker({ codex, runsDir: directory, git, execute: executeOverride ?? execute, listMcp,
    loadQaPdf, loadQaImage, loadGifFrames });
  return { worker, state, route, commands, gitCommands, directory, jobId: 'qa/25782@entrada/1' };
}

test('un reintento de QA toma el CLI de escritorio nuevo si la actualización retiró el anterior', async t => {
  const local = await realpath(await mkdtemp(join(tmpdir(), 'workflow-codex-update-')));
  t.after(() => rm(local, { recursive: true, force: true }));
  const desktopBin = join(local, 'OpenAI', 'Codex', 'bin');
  const configured = join(desktopBin, 'a'.repeat(16), 'codex.exe');
  await mkdir(join(desktopBin, 'a'.repeat(16)), { recursive: true });
  await writeFile(configured, 'CLI anterior');
  const { worker, route, jobId, commands } = await fixture(t, 'success', { codex: { path: configured, desktopBin } });
  const args = { card, route, jobId, prepared: await worker.prepare({ card, route, jobId }) };
  await unlink(configured);
  assert.equal((await worker.run(args)).retryable, true);
  assert.equal((await worker.inspect(args)).state, 'absent');

  const updated = join(desktopBin, 'b'.repeat(16), 'codex.exe');
  await mkdir(join(desktopBin, 'b'.repeat(16)));
  await writeFile(updated, 'CLI actualizado');
  assert.equal((await worker.run(args)).phase, 'prepared');
  assert.equal(commands.length, 1);
  assert.equal(commands[0].command, updated);
});

test('un CLI retirado justo al lanzar deja un intento acreditado como no iniciado', async t => {
  const local = await realpath(await mkdtemp(join(tmpdir(), 'workflow-codex-launch-')));
  t.after(() => rm(local, { recursive: true, force: true }));
  const path = join(local, 'codex.exe');
  await writeFile(path, 'CLI anterior');
  const { worker, route, jobId } = await fixture(t, 'success', { codex: { path },
    executeOverride(command, args, options) {
      unlinkSync(command);
      return spawn(command, args, options);
    },
  });
  const args = { card, route, jobId, prepared: await worker.prepare({ card, route, jobId }) };
  assert.equal((await worker.run(args)).retryable, true);
  assert.equal((await worker.inspect(args)).state, 'absent');
});

test('la recuperación se limita al CLI de escritorio y descarta directorios redirigidos', async t => {
  const local = await realpath(await mkdtemp(join(tmpdir(), 'workflow-codex-scope-')));
  t.after(() => rm(local, { recursive: true, force: true }));
  const desktopBin = join(local, 'OpenAI', 'Codex', 'bin');
  const external = join(local, 'other');
  const configured = join(desktopBin, 'a'.repeat(16), 'codex.exe');
  await mkdir(desktopBin, { recursive: true });
  await mkdir(external);
  await writeFile(join(external, 'codex.exe'), 'CLI de otro directorio');
  await symlink(external, join(desktopBin, 'b'.repeat(16)), 'junction');
  assert.equal(await workers.resolveCodexExecutable(configured, desktopBin), null);
  const current = join(desktopBin, 'c'.repeat(16), 'codex.exe');
  await mkdir(join(desktopBin, 'c'.repeat(16)));
  await writeFile(current, 'CLI de escritorio');
  assert.equal(await workers.resolveCodexExecutable(join(local, 'tools', 'codex.exe'), desktopBin), null);
  assert.equal(await workers.resolveCodexExecutable(configured, desktopBin), current);
});

test('dispatch preparation advances a clean XGestión checkout before pinning the worker', async t => {
  const { worker, route, state, jobId, gitCommands } = await fixture(t, 'success', { repository: 'darioravello89/xgestion2' });
  state.remoteTip = 'a'.repeat(40);
  const input = { ...card, source: 'xgestion', branch: route.branch };
  const prepared = await worker.prepare({ card: input, route, jobId, refreshUpstream: true });
  assert.equal(prepared.head, state.remoteTip);
  assert.equal(prepared.upstream, state.remoteTip);
  assert.equal(gitCommands.filter(([op]) => op === 'merge').length, 1);
  assert.equal((await worker.run({ card: input, route, jobId, prepared })).phase, 'prepared');
});

test('dispatch preparation protects divergent and dirty XGestión checkouts', async t => {
  const { worker, route, state, jobId, gitCommands } = await fixture(t, 'success', { repository: 'darioravello89/xgestion2' });
  const args = { card: { ...card, source: 'xgestion', branch: route.branch }, route, jobId, refreshUpstream: true };
  state.remoteTip = 'a'.repeat(40);
  state.status = ' M existing.java\0';
  await assert.rejects(worker.prepare(args), {code: 'WORKER_CHECKOUT_DIRTY'});
  assert.ok(!gitCommands.some(([op]) => op === 'fetch'));
  state.status = '';
  state.canFastForward = false;
  await assert.rejects(worker.prepare(args), {code: 'WORKER_UPSTREAM_CHANGED'});
  assert.ok(!gitCommands.some(([op]) => op === 'merge'));
  assert.equal(state.head, sha);
  state.canFastForward = true;
  state.remoteTip = 'c'.repeat(40);
  state.dirtyAfterFetch = true;
  await assert.rejects(worker.prepare(args), {code: 'WORKER_CHECKOUT_DIRTY'});
  assert.ok(!gitCommands.some(([op]) => op === 'merge'));
});

test('espera el commit local de otro trabajo y retoma al verlo publicado sin cambiar las fuentes', async t => {
  const { worker, route, state, jobId, gitCommands } = await fixture(t, 'success', { repository: 'darioravello89/xgestion2' });
  const input = { card: { ...card, source: 'xgestion', branch: route.branch }, route, jobId, refreshUpstream: true };
  state.head = 'a'.repeat(40);
  state.localAhead = true;
  await assert.rejects(worker.prepare(input), { code: 'WORKER_BRANCH_AHEAD' });
  assert.equal(state.head, 'a'.repeat(40));
  assert.equal(state.upstream, sha);
  state.remoteTip = state.head;
  const prepared = await worker.prepare(input);
  assert.equal(prepared.head, prepared.upstream);
  assert.equal(prepared.head, state.remoteTip);
  assert.ok(!gitCommands.some(([operation]) => ['merge', 'reset', 'push'].includes(operation)));
});

test('keeps a completed blocked QA attempt with a long guide and a clean checkout', async t => {
  const reason = 'Falta validar el puesto de la cuenta de integración.';
  const { worker, route, jobId, directory } = await fixture(t, 'no-change-blocked', {
    repository: 'darioravello89/xgestion2', outputNext: reason + ' Evidencia y pasos de QA.'.repeat(90),
  });
  const input = { ...card, source: 'xgestion' };
  const prepared = await worker.prepare({ card: input, route, jobId });
  const result = await worker.run({ card: input, route, jobId, prepared });
  assert.equal(result.phase, 'blocked');
  assert.ok(result.next.startsWith(reason));
  assert.ok(result.next.length <= 2000);
  assert.deepEqual(result.receipt.files, []);
  assert.equal((await worker.inspect({ jobId, prepared })).state, 'applied');
  const attempt = join(directory, createHash('sha256').update(jobId).digest('hex'));
  const raw = JSON.parse(await readFile(join(attempt, 'agent-result.json'), 'utf8'));
  assert.ok(raw.next.length > 2000);
});

test('seals a partial QA correction and its blocker without treating it as deliverable', async t => {
  const prefix = 'Falta la evidencia de QA por renglón.';
  const { worker, route, jobId, state, commands, directory } = await fixture(t, 'partial-blocked', {
    repository: 'darioravello89/xgestion2', changedFile: 'src/fix.java', outputNext: prefix + 'x'.repeat(2100),
  });
  const input = { ...card, source: 'xgestion' };
  const prepared = await worker.prepare({ card: input, route, jobId });
  const result = await worker.run({ card: input, route, jobId, prepared });
  assert.equal(result.phase, 'blocked');
  assert.ok(result.next.startsWith(prefix));
  assert.ok(result.next.length <= 2000);
  assert.equal(result.receipt.files[0].path, 'src/fix.java');
  assert.equal((await worker.inspect({ jobId, prepared })).state, 'applied');
  assert.equal(commands.length, 1);

  const attempt = join(directory, createHash('sha256').update(jobId).digest('hex'));
  const exitPath = join(attempt, 'exit.json');
  const {resultSha256: _, ...exit} = JSON.parse(await readFile(exitPath, 'utf8'));
  await unlink(join(attempt, 'receipt.json'));
  await writeFile(exitPath, JSON.stringify({...exit, completed: false}));
  assert.equal((await worker.inspect({ jobId, prepared })).result?.receipt.files[0].path, 'src/fix.java');
  await writeFile(join(route.checkout, 'src/fix.java'), 'Otro contenido para el mismo archivo');
  assert.equal((await worker.inspect({ jobId, prepared })).state, 'unknown');
  state.status = ' M other.java\0';
  assert.equal((await worker.inspect({ jobId, prepared })).state, 'unknown');
});

test('parks only the tracked files from a closed partial correction with a recoverable copy', async t => {
  const { route, state, directory } = await fixture(t, 'partial-blocked', { repository: 'darioravello89/xgestion2' });
  const hash = text => createHash('sha256').update(text).digest('hex');
  const checkoutFile = join(route.checkout, 'fix.java');
  const archive = join(directory, 'partial');
  await mkdir(join(archive, 'files'), { recursive: true });
  const original = 'Trabajo parcial';
  const patch = 'parche de prueba';
  await writeFile(checkoutFile, original);
  await writeFile(join(archive, 'files', 'fix.java'), original);
  await writeFile(join(archive, 'candidate.patch'), patch);
  const files = [{ path: 'fix.java', change: ' M', sha256: hash(original) }];
  const manifest = JSON.stringify({ branch: route.branch, head: state.head, patchSha256: hash(patch),
    files: [{ path: 'fix.java', sha256: hash(original), size: Buffer.byteLength(original) }] });
  await writeFile(join(archive, 'manifest.json'), manifest);
  const identity = { ...route, gitCommonDir: route.checkout, head: state.head, upstream: state.upstream,
    cardId: card.id, entryActionId: card.entryActionId, pendingQaCommentId: card.pendingQaCommentId,
    jobId: 'correction-attempt', readOnly: false };
  const pin = hash(JSON.stringify(identity));
  const prepared = { ...identity, pin };
  const job = { inLane: true, phase: 'blocked', card: { ...card, cardId: card.id, branch: route.branch, source: 'xgestion' },
    resource: route.checkout, prepared, receipt: { partial: true, files, pin, sessionId } };
  let status = ' M fix.java\0?? чужой.java\0';
  let restores = 0;
  const git = async (_checkout, [op, ...args]) => {
    if (op === 'symbolic-ref') return state.branch;
    if (op === 'remote') return state.remoteUrl;
    if (op === 'status') return status;
    if (op === 'apply') { assert.equal(args.at(-1), join(archive, 'candidate.patch')); return ''; }
    if (op === 'restore') {
      assert.deepEqual(args, ['--source=HEAD', '--worktree', '--', ':(literal)fix.java']);
      ++restores;
      status = '';
      await writeFile(checkoutFile, 'contenido del HEAD');
      return '';
    }
    if (op === 'rev-parse') {
      if (args.includes('--show-toplevel') || args.includes('--git-common-dir')) return route.checkout;
      if (args.includes('--symbolic-full-name')) return 'refs/remotes/origin/' + state.branch;
      return state.head;
    }
    assert.fail(`Operación Git inesperada ${op}`);
  };
  const input = { job, archive, manifestSha256: hash(manifest), git, inspect: async () => ({ state: 'applied',
    result: { phase: 'blocked', receipt: job.receipt } }) };
  await assert.rejects(workers.parkPartialCheckout(input), /WORKER_PARTIAL_PARK_UNVERIFIED/);
  assert.equal(restores, 0);
  status = ' M fix.java\0';
  const receipt = await workers.parkPartialCheckout(input);
  assert.equal(receipt.pin, pin);
  assert.equal(await readFile(join(archive, 'files', 'fix.java'), 'utf8'), original);
  assert.equal(restores, 1);
  assert.deepEqual(await workers.parkPartialCheckout({ ...input, inspect: async () => ({ state: 'unknown' }) }), receipt);
  assert.equal(restores, 1);
  await writeFile(join(archive, 'files', 'fix.java'), 'copia distinta');
  await assert.rejects(workers.parkPartialCheckout(input), /WORKER_PARTIAL_PARK_UNVERIFIED/);
  assert.equal(restores, 1);
});

test('archives an exited partial correction using its sealed QA return when the lane no longer exposes it', async t => {
  const { route, state, directory } = await fixture(t, 'partial-blocked', { repository: 'darioravello89/xgestion2' });
  const hash = value => createHash('sha256').update(value).digest('hex');
  const checkoutFile = join(route.checkout, 'fix.java');
  const archive = join(directory, 'exited-partial');
  const saved = 'Cambios verificados de la tarjeta';
  await writeFile(checkoutFile, saved);
  await writeFile(join(route.checkout, 'other.java'), 'Cambios de otro trabajo');
  const files = [{ path: 'fix.java', change: ' M', sha256: hash(saved) }];
  const identity = { ...route, gitCommonDir: route.checkout, head: state.head, upstream: state.upstream,
    cardId: card.id, entryActionId: card.entryActionId, pendingQaCommentId: card.pendingQaCommentId,
    jobId: 'correction-attempt', readOnly: false };
  const prepared = { ...identity, pin: hash(JSON.stringify(identity)) };
  const job = { inLane: false, phase: 'blocked', resource: route.checkout, prepared,
    card: { ...card, cardId: card.id, branch: route.branch, source: 'xgestion', pendingQaCommentId: null },
    receipt: { partial: true, files, pin: prepared.pin, sessionId } };
  let status = ' M fix.java\0?? other.java\0';
  let restored = false;
  const git = async (_checkout, [op, ...args], encoding) => {
    if (op === 'symbolic-ref') return state.branch;
    if (op === 'remote') return state.remoteUrl;
    if (op === 'status') return status;
    if (op === 'diff') { assert.equal(encoding, 'buffer'); return Buffer.from('Parche verificado'); }
    if (op === 'apply') { assert.equal(args.at(-1), join(archive, 'candidate.patch')); return ''; }
    if (op === 'restore') {
      assert.deepEqual(args, ['--source=HEAD', '--worktree', '--', ':(literal)fix.java']);
      restored = true;
      status = '';
      return '';
    }
    if (op === 'rev-parse') {
      if (args.includes('--show-toplevel') || args.includes('--git-common-dir')) return route.checkout;
      if (args.includes('--symbolic-full-name')) return 'refs/remotes/origin/' + state.branch;
      return state.head;
    }
    assert.fail(`Operación Git inesperada ${op}`);
  };
  const input = { job, archive, git, authorize: async () => true,
    inspect: async () => ({ state: 'applied', result: { phase: job.phase, receipt: job.receipt } }) };
  assert.equal(await workers.archiveExitedPartialCheckout({ ...input, job: { ...job, inLane: true } }), null);
  assert.equal(await workers.archiveExitedPartialCheckout(input), null);
  assert.equal(restored, false);
  status = ' M fix.java\0';
  await assert.rejects(workers.archiveExitedPartialCheckout({ ...input, authorize: async () => false }), /WORKER_PARTIAL_PARK_UNVERIFIED/);
  assert.equal(restored, false);
  const proof = await workers.archiveExitedPartialCheckout(input);
  assert.equal(proof.qaReturnId, prepared.pendingQaCommentId);
  assert.equal(await readFile(join(archive, 'files', 'fix.java'), 'utf8'), saved);
  assert.equal(restored, true);
  assert.deepEqual(await workers.archiveExitedPartialCheckout(input), proof);
});

test('seals verified QA screenshots for the isolated correction and rechecks their bytes on recovery', async t => {
  const ref = { id: '4'.repeat(24), commentId: card.pendingQaCommentId };
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
  const { worker, route, jobId, commands } = await fixture(t, 'success', { repository: 'darioravello89/xgestion2', loadQaImage: async (cardId, attachmentId) => {
    assert.equal(cardId, card.id);
    assert.equal(attachmentId, ref.id);
    return { bytes: png, mimeType: 'image/png' };
  } });
  const input = { ...card, source: 'xgestion', requirement: 'Conservar ARS y USD separados.', qaImageAttachments: [ref],
    plannedNoveltyTitle: 'Efectivo esperado en pesos', plannedNoveltyAfter: 'Novedad anterior' };
  const prepared = await worker.prepare({ card: input, route, jobId });
  assert.notEqual(prepared.pin, (await worker.prepare({ card: { ...input, qaImageAttachments: [] }, route, jobId })).pin);
  const result = await worker.run({ card: input, route, jobId, prepared });
  assert.equal(result.phase, 'prepared');
  assert.deepEqual(result.receipt.qaImages, [{ ...ref, sizeBytes: png.length, sha256: createHash('sha256').update(png).digest('hex') }]);
  const invocation = commands[0];
  assert.match(invocation.prompt, /ya verificó Trello/);
  assert.match(invocation.prompt, /cliente oficial de XGestión con Empresa 1/);
  assert.match(invocation.prompt, /perfil de operador, permisos, configuración y datos sintéticos/);
  assert.match(invocation.prompt, /reproducción de Desarrollo en PC9/);
  assert.match(invocation.prompt, /Identificá la diferencia concreta que impide reproducir el caso/);
  assert.match(invocation.prompt, /guía de QA manual para el puesto de QA/);
  assert.equal(JSON.parse(invocation.prompt.split('\n').at(-1)).plannedNoveltyAfter, input.plannedNoveltyAfter);
  assert.equal(JSON.parse(invocation.prompt.split('\n').at(-1)).requirement, input.requirement);
  const file = invocation.argv[invocation.argv.indexOf('--image') + 1];
  assert.deepEqual(await readFile(file), png);
  assert.equal((await worker.inspect({ jobId, prepared })).state, 'applied');
  await unlink(file);
  assert.equal((await worker.inspect({ jobId, prepared })).state, 'unknown');
});

test('supplies rendered GIF frames in order, seals the original and detects frame tampering', async t => {
  const ref = { id: '4'.repeat(24), commentId: card.pendingQaCommentId };
  const original = Buffer.from('4749463839610800060000000000', 'hex');
  const frames = [0, 100].map((atMs, index) => ({ index, atMs,
    bytes: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, index, 0, 0, 0]) }));
  const { worker, route, jobId, commands } = await fixture(t, 'success', {
    loadQaImage: async () => ({ mimeType: 'image/gif', bytes: original }),
    loadGifFrames: async bytes => { assert.deepEqual(bytes, original); return frames; },
  });
  const input = { ...card, qaImageAttachments: [ref] };
  const prepared = await worker.prepare({ card: input, route, jobId });
  const result = await worker.run({ card: input, route, jobId, prepared });
  assert.equal(result.phase, 'prepared');
  assert.deepEqual(result.receipt.qaImages, [{ ...ref, sizeBytes: original.length,
    sha256: createHash('sha256').update(original).digest('hex'),
    gifFrames: frames.map(({ index, atMs, bytes }) => ({ index, atMs, sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') })),
  }]);
  const { argv, prompt } = commands[0];
  const files = argv.flatMap((arg, index) => arg === '--image' ? [argv[index + 1]] : []);
  assert.deepEqual(await Promise.all(files.map(file => readFile(file))), frames.map(frame => frame.bytes));
  assert.deepEqual(JSON.parse(prompt.split('\n').at(-1)).qaImages[0].gifFrames, [{ index: 0, atMs: 0 }, { index: 1, atMs: 100 }]);
  assert.equal((await worker.inspect({ jobId, prepared })).state, 'applied');
  await writeFile(files[1], frames[0].bytes);
  assert.equal((await worker.inspect({ jobId, prepared })).state, 'unknown');
});

test('executes a verified QA diagnostic with its own evidence and no writable sandbox', async t => {
  const { worker, route, jobId, commands } = await fixture(t, 'diagnosed', { repository: 'darioravello89/xgestion2' });
  const qaHistory = [{ id: '4'.repeat(24), at: '2026-12-14T12:00:00Z', evidence: 'E1 aprobado en QA.' }];
  const diagnostic = { ...card, kind: 'qa-diagnostic', requirement: 'Criterio previo', qaHistory };
  const prepared = await worker.prepare({ card: diagnostic, route, jobId });
  assert.equal(prepared.qaDiagnostic, true);
  assert.equal(prepared.pendingQaCommentId, card.pendingQaCommentId);
  assert.notEqual((await worker.prepare({ card: { ...diagnostic, qaHistory: [] }, route, jobId })).pin, prepared.pin);
  const result = await worker.run({ card: diagnostic, route, jobId, prepared });
  assert.equal(result.phase, 'diagnosed');
  assert.deepEqual(result.receipt.files, []);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].argv[commands[0].argv.indexOf('--sandbox') + 1], 'read-only');
  assert.match(commands[0].prompt, /Si este proceso no puede abrir el cliente, dejá el caso listo para ejecutar en PC9/);
  assert.match(commands[0].prompt, /Si se puede preparar esa repetición en PC9 con la evidencia disponible, devolvé diagnosed/);
  assert.deepEqual(JSON.parse(commands[0].prompt.split('\n').at(-1)).priorQaReports, qaHistory);
  assert.equal((await worker.inspect({ jobId, prepared })).state, 'applied');
});

async function continuationFixture(t, behavior = 'diagnosed-with-wip') {
  const context = await fixture(t, behavior, { repository: 'darioravello89/xgestion2' });
  const input = { ...card, cardId: card.id, source: 'xgestion', branch: context.route.branch, ticket: 25636 };
  const previous = await context.worker.prepare({ card: input, route: context.route, jobId: 'prior-worker' });
  const directory = join(context.directory, createHash('sha256').update(previous.jobId).digest('hex'));
  await mkdir(directory);
  const child = spawn(process.execPath, ['-e', '']);
  await once(child, 'exit');
  const pid = child.pid;
  const records = {
    'intent.json': { jobId: previous.jobId, pin: previous.pin },
    'process.json': { pid, pin: previous.pin },
    'session.json': { sessionId, pin: previous.pin },
    'exit.json': { pin: previous.pin, sessionId, completed: false, code: 0 },
    'agent-result.json': { outcome: 'blocked', files: ['src-existing.java'] },
  };
  await Promise.all(Object.entries(records).map(([name, body]) => writeFile(join(directory, name), JSON.stringify(body))));
  const file = join(context.route.checkout, 'src-existing.java');
  const bytes = 'Modificación guardada antes de esperar al operador.';
  await writeFile(file, bytes);
  context.state.status = ' M src-existing.java\0';
  const files = [{ path: 'src-existing.java', change: ' M', sha256: createHash('sha256').update(bytes).digest('hex') }];
  const response = { id: 'a'.repeat(24), at: '2026-12-15T17:00:00.000Z', author: 'b'.repeat(24),
    requestId: 'c'.repeat(24), presence: 'NO_RENOVADA', http: 'SIN_SOLICITUD',
    evidence: 'Proxy sin solicitudes de PC 5 en el intervalo verificado.', ticket: '25636' };
  return { ...context, input: { card: input, previous, files, response, jobId: 'respuesta-verificada' }, file, bytes, directory };
}

test('backend evidence resumes diagnosis in read-only mode without clearing, claiming or rebuilding prior work', async t => {
  const { worker, input, file, bytes, commands, directory, gitCommands } = await continuationFixture(t);
  const prepared = await worker.prepareBackendContinuation(input);
  const prior = await readFile(join(directory, 'exit.json'), 'utf8');
  const result = await worker.runBackendContinuation({ ...input, prepared });
  assert.equal(result.phase, 'diagnosed');
  assert.deepEqual(result.receipt.files, []);
  assert.equal(result.receipt.backendContinuation.previousPin, input.previous.pin);
  assert.equal(result.receipt.backendContinuation.responseId, input.response.id);
  assert.equal((await readFile(file, 'utf8')), bytes);
  assert.equal((await readFile(join(directory, 'exit.json'), 'utf8')), prior);
  assert.equal(commands[0].argv[commands[0].argv.indexOf('--sandbox') + 1], 'read-only');
  assert.ok(commands[0].argv.some(value => /^mcp_servers\.trello=.*enabled=false/.test(value)));
  assert.deepEqual(JSON.parse(commands[0].prompt.split('\n').at(-1)).backendResponse, input.response);
  assert.deepEqual(await worker.inspect({ jobId: input.jobId, prepared }), { state: 'applied', result });
  assert.equal((await worker.inspect({ jobId: input.jobId, prepared, releasedNoChanges: true })).state, 'unknown');
  assert.deepEqual(await worker.runBackendContinuation({ ...input, prepared }), result);
  const altered = await worker.runBackendContinuation({ ...input, prepared, response: { ...input.response, id: '9'.repeat(24) } });
  assert.equal(altered.phase, 'blocked');
  assert.equal(altered.receipt, undefined);
  assert.ok(!gitCommands.some(([cmd]) => cmd === 'ls-remote'));
  assert.equal(commands.length, 1);
});

test('backend evidence does not dispatch if the original reply, worktree or exit record fails verification', async t => {
  const { worker, input, file, commands, directory } = await continuationFixture(t);
  await assert.rejects(worker.prepareBackendContinuation({ ...input, response: { ...input.response, evidence: 'https://example.invalid/' } }),
    { code: 'WORKER_BACKEND_CONTINUATION_UNVERIFIED' });
  const prepared = await worker.prepareBackendContinuation(input);
  await assert.rejects(worker.run({ card: input.card, jobId: input.jobId, prepared }),
    { code: 'WORKER_BACKEND_CONTINUATION_UNVERIFIED' });
  await writeFile(file, 'Contenido cambiado por otra operación.');
  assert.equal((await worker.inspect({ jobId: input.jobId, prepared })).state, 'unknown');
  await assert.rejects(worker.prepareBackendContinuation(input), { code: 'WORKER_BACKEND_CONTINUATION_DIRTY' });
  await writeFile(join(directory, 'exit.json'), JSON.stringify({ pin: input.previous.pin, code: 1 }));
  await assert.rejects(worker.prepareBackendContinuation(input), { code: 'WORKER_BACKEND_CONTINUATION_UNVERIFIED' });
  assert.equal(commands.length, 0);
});

test('backend evidence cannot seal a read-only result that changed the preserved worktree', async t => {
  const { worker, input, commands } = await continuationFixture(t, 'tamper-during-diagnosis');
  const prepared = await worker.prepareBackendContinuation(input);
  const result = await worker.runBackendContinuation({ ...input, prepared });
  assert.equal(result.phase, 'blocked');
  assert.equal(result.receipt, undefined);
  assert.equal((await worker.inspect({ jobId: input.jobId, prepared })).state, 'unknown');
  assert.equal(commands.length, 1);
});

test('reconciles a sealed no-change result after its released checkout has advanced', async t => {
  const { worker, state, route, jobId, commands } = await fixture(t, 'no-change-blocked');
  const prepared = await worker.prepare({ card, route, jobId });
  const result = await worker.run({ card, route, jobId, prepared });
  assert.equal(result.phase, 'blocked');
  assert.deepEqual(result.receipt.files, []);
  state.head = state.upstream = 'c'.repeat(40);
  state.status = ' M next-job.txt\0';
  assert.equal((await worker.inspect({ jobId, prepared })).state, 'unknown');
  assert.deepEqual(await worker.inspect({ jobId, prepared, releasedNoChanges: true }), { state: 'applied', result });
  const receipt = join(commands[0].argv[commands[0].argv.indexOf('--output-last-message') + 1], '..', 'receipt.json');
  await writeFile(receipt, JSON.stringify({ ...result, next: 'Recibo alterado.' }));
  assert.equal((await worker.inspect({ jobId, prepared, releasedNoChanges: true })).state, 'unknown');
});

test('prepare pins an uncontested clean branch and rejects WIP or an outdated tracking ref', async t => {
  const { worker, state, route, jobId } = await fixture(t);
  const prepared = await worker.prepare({ card, route, jobId });
  assert.equal(prepared.head, sha);
  assert.equal(prepared.branch, route.branch);
  state.upstream = 'c'.repeat(40);
  await assert.rejects(worker.prepare({ card, route, jobId }), { code: 'WORKER_UPSTREAM_CHANGED' });
  state.upstream = sha;
  state.status = ' M reporte.jrxml\0';
  await assert.rejects(worker.prepare({ card, route, jobId }), { code: 'WORKER_CHECKOUT_DIRTY' });
  state.status = '';
  state.remoteUrl = 'https://github.com/otro/xgestion2.git';
  await assert.rejects(worker.prepare({ card, route, jobId }), { code: 'WORKER_WRONG_REMOTE' });
  state.remoteUrl = 'xsoft/xgestion2';
  await assert.rejects(worker.prepare({ card, route, jobId }), { code: 'WORKER_WRONG_REMOTE' });
});

test('recovers a verified local patch with exact inputs and never launches it twice', async t => {
  const { worker, state, route, jobId, commands } = await fixture(t);
  const prepared = await worker.prepare({ card, route, jobId });
  assert.equal((await worker.inspect({ jobId, prepared })).state, 'absent');
  const result = await worker.run({ card, route, jobId, prepared });
  assert.equal(result.phase, 'prepared');
  assert.equal(result.receipt.sessionId, sessionId);
  assert.equal(result.receipt.files[0].path, 'fix.txt');
  assert.equal((await worker.inspect({ jobId, prepared })).state, 'applied');
  assert.equal((await worker.run({ card, route, jobId, prepared })).phase, 'prepared');
  assert.equal(commands.length, 1);
  assert.ok(commands[0].argv.includes('--ignore-user-config'));
  assert.ok(commands[0].argv.includes('sandbox_workspace_write.network_access=false'));
  assert.ok(commands[0].argv.includes('sandbox_workspace_write.writable_roots=[]'));
  assert.ok(commands[0].argv.includes('web_search="disabled"'));
  for (const feature of ['plugins', 'apps', 'browser_use', 'in_app_browser', 'skill_mcp_dependency_install']) {
    const index = commands[0].argv.indexOf(feature);
    assert.equal(commands[0].argv[index - 1], '--disable');
  }
  assert.ok(commands[0].argv.includes('mcp_servers.trello={command="workflowapp-local-mcp-disabled",enabled=false}'));
  assert.ok(commands[0].argv.includes('mcp_servers.example-connector={url="http://127.0.0.1:9/",enabled=false}'));
  assert.ok(commands[0].argv.includes('workspace-write'));
  assert.ok(!commands[0].argv.includes('--last'));
  assert.equal(commands[0].options.env.TRELLO_TOKEN, undefined);
  assert.equal(commands[0].options.env.OPENAI_API_KEY, undefined);
  state.head = 'e'.repeat(40);
  assert.equal((await worker.inspect({ jobId, prepared })).state, 'unknown');
});

test('an interrupted attempt never becomes a clean absence and does not restart itself', async t => {
  const { worker, route, jobId, commands } = await fixture(t, 'interrupted');
  const prepared = await worker.prepare({ card, route, jobId });
  assert.equal((await worker.run({ card, route, jobId, prepared })).phase, 'blocked');
  assert.equal((await worker.inspect({ jobId, prepared })).state, 'unknown');
  assert.equal((await worker.run({ card, route, jobId, prepared })).phase, 'blocked');
  assert.equal(commands.length, 1);
});

test('does not start when GitHub has moved past the local tracking reference', async t => {
  const { worker, state, route, jobId, commands } = await fixture(t);
  const prepared = await worker.prepare({ card, route, jobId });
  state.remoteTip = 'e'.repeat(40);
  const result = await worker.run({ card, route, jobId, prepared });
  assert.equal(result.phase, 'blocked');
  assert.equal(result.retryable, true);
  assert.equal((await worker.inspect({ jobId, prepared })).state, 'absent');
  assert.equal(commands.length, 0);
});

test('a second caller adopts the in-progress intent without spawning a contender', async t => {
  const { worker, route, jobId, commands } = await fixture(t, 'delayed');
  const prepared = await worker.prepare({ card, route, jobId });
  const first = worker.run({ card, route, jobId, prepared });
  const startedAt = Date.now();
  let observed;
  while (Date.now() - startedAt < 1_000) {
    observed = await worker.inspect({ jobId, prepared });
    if (observed.state === 'running') break;
    await delay(10);
  }
  assert.equal(observed.state, 'running');
  assert.equal((await worker.run({ card, route, jobId, prepared })).phase, 'blocked');
  assert.equal((await first).phase, 'prepared');
  assert.equal(commands.length, 1);
});

test('recovers a sealed child exit between writing the exit and final receipt without trusting changed files', async t => {
  const { worker, route, jobId, commands, directory } = await fixture(t);
  const prepared = await worker.prepare({ card, route, jobId });
  const sealed = await worker.run({ card, route, jobId, prepared });
  const attempt = createHash('sha256').update(jobId).digest('hex');
  await unlink(join(directory, attempt, 'receipt.json'));
  assert.deepEqual(await worker.inspect({ jobId, prepared }), { state: 'applied', result: sealed });
  await writeFile(join(route.checkout, 'fix.txt'), 'Contenido posterior');
  assert.equal((await worker.inspect({ jobId, prepared })).state, 'unknown');
  assert.equal(commands.length, 1);
});

test('does not prepare a card owned by an active canonical task or lacking the selected feedback', async t => {
  const { worker, route, jobId, commands } = await fixture(t);
  await assert.rejects(worker.prepare({ card: { ...card, canonicalThreadActive: true }, route, jobId }),
    { code: 'WORKER_CANONICAL_ACTIVE' });
  await assert.rejects(worker.prepare({ card: { ...card, qaEvidence: undefined }, route, jobId }),
    { code: 'WORKER_SCOPE_UNVERIFIED' });
  assert.equal(commands.length, 0);
});

test('first iteration produces only a private proposal from a read-only process', async t => {
  const { worker, route, jobId, commands } = await fixture(t, 'proposal');
  const first = { ...card, kind: 'first-iteration', pendingQaCommentId: undefined };
  const prepared = await worker.prepare({ card: first, route, jobId });
  const result = await worker.run({ card: first, route, jobId, prepared });
  assert.equal(result.phase, 'approval_wait');
  assert.equal(result.receipt.proposal.flow, 'Revisar el caso');
  assert.ok(commands[0].argv.includes('read-only'));
  assert.match(commands[0].prompt, /Si hay una decisión material para el usuario, devolvé approval_wait/);
  assert.doesNotMatch(commands[0].prompt, /o surge una decisión material, devolvé blocked/);
  assert.equal((await worker.inspect({ jobId, prepared })).state, 'applied');
});

test('a QA correction can request a business decision before changing files', async t => {
  for (const [source, repository] of [['xgestion', 'darioravello89/xgestion2'], ['portal', 'darioravello89/xportal']]) {
    await t.test(source, async subtest => {
      const { worker, route, jobId, commands } = await fixture(subtest, 'proposal', { repository });
      const correction = { ...card, source };
      const prepared = await worker.prepare({ card: correction, route, jobId });
      const result = await worker.run({ card: correction, route, jobId, prepared });
      assert.equal(result.phase, 'approval_wait');
      assert.deepEqual(result.receipt.files, []);
      assert.equal(result.receipt.proposal.qaDecision, true);
      assert.match(commands[0].prompt, /devolvé approval_wait/);
      assert.deepEqual(await worker.inspect({ jobId, prepared, releasedNoChanges: true }), { state: 'applied', result });
    });
  }
});

test('does not release a QA checkout if the worker asks for approval after editing it', async t => {
  const { worker, route, jobId } = await fixture(t, 'proposal-with-changes', { repository: 'darioravello89/xgestion2' });
  const prepared = await worker.prepare({ card, route, jobId });
  const result = await worker.run({ card, route, jobId, prepared });
  assert.equal(result.phase, 'blocked');
  assert.equal(result.receipt?.proposal, undefined);
  assert.equal(await readFile(join(route.checkout, 'fix.txt'), 'utf8'), 'Qa fix');
});

test('reconciles a sealed read-only proposal after its released checkout has advanced', async t => {
  const { worker, state, route, jobId, commands } = await fixture(t, 'proposal');
  const first = { ...card, kind: 'first-iteration', pendingQaCommentId: undefined };
  const prepared = await worker.prepare({ card: first, route, jobId });
  const result = await worker.run({ card: first, route, jobId, prepared });
  assert.equal(result.phase, 'approval_wait');
  assert.deepEqual(result.receipt.files, []);

  state.head = state.upstream = 'c'.repeat(40);
  state.status = ' M next-job.txt\0';
  assert.equal((await worker.inspect({ jobId, prepared })).state, 'unknown');
  assert.deepEqual(await worker.inspect({ jobId, prepared, releasedNoChanges: true }), { state: 'applied', result });

  const output = commands[0].argv[commands[0].argv.indexOf('--output-last-message') + 1];
  await writeFile(join(output, '..', 'receipt.json'), JSON.stringify({ ...result, next: 'Recibo alterado.' }));
  assert.equal((await worker.inspect({ jobId, prepared, releasedNoChanges: true })).state, 'unknown');
  assert.equal(commands.length, 1);
});

const firstIteration = { ...card, kind: 'first-iteration', pendingQaCommentId: undefined };
const firstForApproval = { ...firstIteration, shortLink: 'aBc123Xy', ticket: 25850, branch: 'release/189-lts' };

test('bounds test descriptions from read-only proposals while preserving the original output', async t => {
  const outputTests = ['Verificar el detalle '.repeat(37)];
  const { worker, route, jobId, commands } = await fixture(t, 'proposal', { outputTests, requiresVisualApproval: true });
  const prepared = await worker.prepare({ card: firstIteration, route, jobId });
  const result = await worker.run({ card: firstIteration, route, jobId, prepared });
  assert.equal(result.phase, 'approval_wait');
  assert.equal(result.receipt.proposal.requiresVisualApproval, true);
  assert.ok(result.receipt.tests[0].endsWith('…'));
  assert.ok(result.receipt.tests[0].length <= 500);
  const output = commands[0].argv[commands[0].argv.indexOf('--output-last-message') + 1];
  assert.deepEqual(JSON.parse(await readFile(output, 'utf8')).tests, outputTests);
  assert.deepEqual(await worker.inspect({ jobId, prepared }), { state: 'applied', result });

  const write = await fixture(t, 'success', { outputTests });
  const writable = await write.worker.prepare({ card, route: write.route, jobId: write.jobId });
  assert.equal((await write.worker.run({ card, route: write.route, jobId: write.jobId, prepared: writable })).phase, 'blocked');
});

test('recovers a separately reviewed visual proposal from its original closed read-only attempt', async t => {
  const { worker, route, jobId, directory, state, commands } = await fixture(t, 'proposal', { requiresVisualApproval: true });
  const prepared = await worker.prepare({ card: firstIteration, route, jobId });
  await worker.run({ card: firstIteration, route, jobId, prepared });
  const attempt = join(directory, createHash('sha256').update(jobId).digest('hex'));
  const path = name => join(attempt, name + '.json');
  const get = async name => JSON.parse(await readFile(path(name), 'utf8'));
  const put = (name, value) => writeFile(path(name), JSON.stringify(value));
  const exit = await get('exit');
  const originalExit = { pin: exit.pin, code: 0, completed: false, sessionId: exit.sessionId };
  const originalResult = { ...await get('agent-result'), tests: ['Caso '.repeat(115)] };
  const bytes = JSON.stringify(originalResult);
  await unlink(path('receipt'));
  await put('exit', originalExit);
  await writeFile(path('agent-result'), bytes);
  assert.deepEqual(await worker.inspect({ jobId, prepared }), { state: 'closed-read-only' });
  const child = await get('process');
  await put('process', { ...child, pid: process.pid });
  assert.equal((await worker.inspect({ jobId, prepared })).state, 'unknown');
  await put('process', child);
  await put('exit', { ...originalExit, code: 1 });
  assert.equal((await worker.inspect({ jobId, prepared })).state, 'unknown');
  await put('exit', originalExit);
  state.status = ' M src/other.java\0';
  assert.equal((await worker.inspect({ jobId, prepared })).state, 'unknown');
  state.status = '';

  const review = { schemaVersion: 1, jobId, cardId: prepared.cardId, entryActionId: prepared.entryActionId,
    pin: prepared.pin, head: prepared.head, sessionId: exit.sessionId,
    resultSha256: createHash('sha256').update(bytes).digest('hex') };
  await put('reviewed-read-only-proposal', review);
  const observed = await worker.inspect({ jobId, prepared });
  assert.equal(observed.state, 'applied');
  assert.equal(observed.result.phase, 'approval_wait');
  assert.equal(observed.result.receipt.proposal.requiresVisualApproval, true);
  assert.deepEqual(observed.result.receipt.files, []);
  assert.equal(await readFile(path('agent-result'), 'utf8'), bytes);
  assert.deepEqual(await get('exit'), originalExit);
  await assert.rejects(readFile(path('receipt')), { code: 'ENOENT' });
  assert.equal(commands.length, 1);

  state.status = ' M src/other.java\0';
  assert.equal((await worker.inspect({ jobId, prepared })).state, 'unknown');
  state.status = '';
  state.head = state.upstream = 'c'.repeat(40);
  assert.equal((await worker.inspect({ jobId, prepared })).state, 'unknown');
  state.head = state.upstream = sha;
  await writeFile(path('agent-result'), bytes + '\n');
  assert.equal((await worker.inspect({ jobId, prepared })).state, 'unknown');
  await put('agent-result', { ...originalResult, files: ['src/consulted.java'] });
  assert.equal((await worker.inspect({ jobId, prepared })).state, 'unknown');
});

async function approvedFirstIteration(worker, route, jobId, kind = 'definition') {
  const proposal = await worker.prepare({ card: firstForApproval, route, jobId });
  const question = {
    key: `workflow-app:${kind}:${firstForApproval.id}:${firstForApproval.entryActionId}`,
    revision: 1, kind, title: firstForApproval.name, summary: 'Texto para aprobar.',
    flow: 'Mostrar el aviso aprobado en la pantalla.', dataChanges: 'Sin cambios de datos.',
    threadId: sessionId, cardUrl: `https://trello.com/c/${firstForApproval.shortLink}`, images: [],
  };
  const approval = {
    id: 'bc9d23c5-66a9-49d7-8260-eccd00372cad', key: question.key, revision: question.revision,
    hash: createHash('sha256').update(JSON.stringify(question)).digest('hex'), threadId: question.threadId,
    state: 'answered', decision: 'approve',
  };
  return { question, approval, evidenceSha256: proposal.evidenceSha256, branch: proposal.branch };
}

test('la preparación de XGestión guarda la guía completa sin depender del texto breve de pantalla', async t => {
  const delivery = { qaManual: 'Novedades para verificar\n' + 'paso '.repeat(600), qaBaseline: null };
  const { worker, route, jobId, commands } = await fixture(t, 'success', { repository: 'darioravello89/xgestion2', delivery });
  const scope = { card, route, jobId };
  const prepared = await worker.prepare(scope);
  const result = await worker.run({ ...scope, prepared });
  assert.equal(result.phase, 'prepared');
  assert.deepEqual(result.receipt.xgestion, delivery);
  assert.match(commands[0].prompt, /delivery\.qaManual/);
  const argv = commands[0].argv;
  const schema = JSON.parse(await readFile(argv[argv.indexOf('--output-schema') + 1], 'utf8'));
  assert.ok(schema.required.includes('delivery'));
});

test('runs a first iteration in local write mode only after pinning its exact approved proposal', async t => {
  const { worker, route, jobId, commands } = await fixture(t);
  const approvedDefinition = await approvedFirstIteration(worker, route, jobId);
  const args = { card: firstForApproval, route, jobId, approvedDefinition };
  const prepared = await worker.prepare(args);
  assert.equal(prepared.readOnly, false);
  assert.equal(prepared.pendingQaCommentId, null);
  assert.deepEqual(prepared.approvedDefinition, approvedDefinition);

  const withoutProof = await worker.run({ card: firstForApproval, route, jobId, prepared });
  assert.equal(withoutProof.phase, 'blocked');
  assert.equal(commands.length, 0);

  const result = await worker.run({ ...args, prepared });
  assert.equal(result.phase, 'prepared');
  assert.deepEqual(result.receipt.approval, approvedDefinition.approval);
  assert.ok(commands[0].argv.includes('workspace-write'));
  assert.ok(commands[0].argv.includes('sandbox_workspace_write.network_access=false'));
  assert.deepEqual(await worker.inspect({ jobId, prepared }), { state: 'applied', result });
  assert.deepEqual(await worker.run({ ...args, prepared }), result);
  assert.equal(commands.length, 1);
});

test('caps the display text of a completed preparation while retaining the original result', async t => {
  const outputNext = 'x'.repeat(1998) + '🧾' + 'y'.repeat(16);
  const { worker, route, jobId, commands } = await fixture(t, 'success', { outputNext });
  const prepared = await worker.prepare({ card, route, jobId });
  const result = await worker.run({ card, route, jobId, prepared });
  assert.equal(result.phase, 'prepared');
  assert.equal(result.next, 'x'.repeat(1998) + '…');
  const output = commands[0].argv[commands[0].argv.indexOf('--output-last-message') + 1];
  assert.equal(JSON.parse(await readFile(output, 'utf8')).next, outputNext);
  assert.deepEqual(await worker.inspect({ jobId, prepared }), { state: 'applied', result });
});

test('leaves oversized preparation and blocked-result text outside the allowed limits', async t => {
  for (const [behavior, size] of [['success', 5001], ['no-change-blocked', 2001]]) {
    await t.test(behavior, async subtest => {
      const { worker, route, jobId } = await fixture(subtest, behavior, { outputNext: 'x'.repeat(size) });
      const prepared = await worker.prepare({ card, route, jobId });
      const result = await worker.run({ card, route, jobId, prepared });
      assert.equal(result.phase, 'blocked');
      assert.equal(result.receipt, undefined);
      assert.equal((await worker.inspect({ jobId, prepared })).state, 'unknown');
    });
  }
});

async function historicalPreparationFixture(t, { kind = 'definition', closedBlocked = false } = {}) {
  const { worker, route, jobId, commands, state } = await fixture(t, 'success', {
    repository: 'darioravello89/xgestion2', changedFile: 'src/fix.java', outputNext: 'x'.repeat(2016),
  });
  const approvedDefinition = await approvedFirstIteration(worker, route, jobId, kind);
  const args = { card: firstForApproval, route, jobId, approvedDefinition };
  const prepared = await worker.prepare(args);
  const normal = await worker.run({ ...args, prepared });
  const outputPath = commands[0].argv[commands[0].argv.indexOf('--output-last-message') + 1];
  const directory = join(outputPath, '..');
  const exitPath = join(directory, 'exit.json');
  const { resultSha256: _resultSha256, ...completed } = JSON.parse(await readFile(exitPath, 'utf8'));
  await writeFile(exitPath, JSON.stringify({ ...completed, completed: false }));
  await unlink(join(directory, 'receipt.json'));
  if (closedBlocked) {
    const raw = JSON.parse(await readFile(outputPath, 'utf8'));
    await writeFile(outputPath, JSON.stringify({ ...raw, outcome: 'blocked', next: 'Falta QA manual.' }));
  }
  const outputBytes = await readFile(outputPath);
  const reviewPath = join(directory, 'approved-preparation-review.json');
  const { id, revision, hash } = approvedDefinition.approval;
  const reviewed = { schemaVersion: 1, jobId, pin: prepared.pin, sessionId: completed.sessionId,
    head: prepared.head, approval: { id, revision, hash },
    resultSha256: createHash('sha256').update(outputBytes).digest('hex'), files: normal.receipt.files };
  return { worker, route, jobId, commands, state, prepared, args, directory, exitPath, reviewPath,
    reviewed, outputPath, outputBytes, normal };
}

test('adopts a closed approved decision only after independent focal verification of the exact files', async t => {
  const { worker, jobId, prepared, reviewPath, reviewed, outputPath, outputBytes, exitPath, directory } =
    await historicalPreparationFixture(t, { kind: 'decision', closedBlocked: true });
  const inspect = () => worker.inspect({ jobId, prepared });
  const exit = await readFile(exitPath);
  await writeFile(reviewPath, JSON.stringify(reviewed));
  assert.equal((await inspect()).state, 'unknown');

  const report = 'JUnit version 4.12\n........\n\nOK (8 tests)\n';
  const reportPath = join(directory, 'approved-preparation-junit.log');
  await writeFile(reportPath, report);
  await writeFile(reviewPath, JSON.stringify({ ...reviewed, validation: {
    junitSha256: createHash('sha256').update(report).digest('hex'), passed: 8,
  } }));
  const verified = await inspect();
  assert.equal(verified.state, 'applied');
  assert.equal(verified.result.phase, 'prepared');
  assert.deepEqual(verified.result.receipt.files, reviewed.files);
  assert.deepEqual(verified.result.receipt.approval, prepared.approvedDefinition.approval);
  assert.equal(verified.result.receipt.recoveredPreparation.passed, 8);
  assert.deepEqual(await readFile(exitPath), exit);
  assert.deepEqual(await readFile(outputPath), outputBytes);

  await writeFile(reportPath, 'OK (9 tests)\n');
  assert.equal((await inspect()).state, 'unknown');
});

test('reconciles only the sealed historical preparation with the same approval and original files', async t => {
  const { worker, jobId, prepared, args, commands, exitPath, reviewPath, reviewed, outputPath, outputBytes, normal,
    directory } = await historicalPreparationFixture(t);
  assert.equal((await worker.inspect({ jobId, prepared })).state, 'unknown');
  const originalExit = await readFile(exitPath);
  await writeFile(reviewPath, JSON.stringify(reviewed));
  assert.deepEqual(await worker.inspect({ jobId, prepared }), { state: 'applied', result: normal });
  assert.deepEqual(await worker.run({ ...args, prepared }), normal);
  assert.equal(commands.length, 1);
  assert.deepEqual(await readFile(exitPath), originalExit);
  assert.deepEqual(await readFile(outputPath), outputBytes);
  await assert.rejects(readFile(join(directory, 'receipt.json')), { code: 'ENOENT' });
});

test('declines historical review if the base, process, approval, output bytes or candidate files differ', async t => {
  const { worker, route, jobId, prepared, state, commands, reviewPath, reviewed, outputPath, outputBytes,
    directory } = await historicalPreparationFixture(t);
  const inspect = () => worker.inspect({ jobId, prepared });
  await writeFile(reviewPath, JSON.stringify({ ...reviewed, approval: { ...reviewed.approval, revision: reviewed.approval.revision + 1 } }));
  assert.equal((await inspect()).state, 'unknown');
  await writeFile(reviewPath, JSON.stringify(reviewed));
  await writeFile(outputPath, Buffer.concat([outputBytes, Buffer.from('\n')]));
  assert.equal((await inspect()).state, 'unknown');

  const requiringApproval = Buffer.from(JSON.stringify({ ...JSON.parse(outputBytes), requiresVisualApproval: true }));
  await writeFile(outputPath, requiringApproval);
  await writeFile(reviewPath, JSON.stringify({ ...reviewed, resultSha256: createHash('sha256').update(requiringApproval).digest('hex') }));
  assert.equal((await inspect()).state, 'unknown');

  await writeFile(outputPath, outputBytes);
  await writeFile(reviewPath, JSON.stringify(reviewed));
  const processPath = join(directory, 'process.json');
  const originalProcess = await readFile(processPath);
  await writeFile(processPath, JSON.stringify({ ...JSON.parse(originalProcess), pid: process.pid }));
  assert.equal((await inspect()).state, 'unknown');
  await writeFile(processPath, originalProcess);
  state.head = state.upstream = 'e'.repeat(40);
  assert.equal((await inspect()).state, 'unknown');
  state.head = state.upstream = sha;
  await writeFile(join(route.checkout, 'src/fix.java'), 'Contenido de otro intento.');
  assert.equal((await inspect()).state, 'unknown');
  assert.equal(commands.length, 1);
});

test('rejects a changed first-iteration proposal, decision, entry or requirement before launching local edits', async t => {
  const { worker, route, jobId, commands } = await fixture(t);
  const approvedDefinition = await approvedFirstIteration(worker, route, jobId);
  const args = { card: firstForApproval, route, jobId, approvedDefinition };
  const invalid = { code: 'WORKER_APPROVAL_UNVERIFIED' };
  await assert.rejects(worker.prepare({ ...args, approvedDefinition: { ...approvedDefinition,
    approval: { ...approvedDefinition.approval, decision: 'request_changes' } } }), invalid);
  await assert.rejects(worker.prepare({ ...args, approvedDefinition: { ...approvedDefinition,
    question: { ...approvedDefinition.question, flow: 'Fuera del alcance aprobado.' } } }), invalid);
  await assert.rejects(worker.prepare({ ...args, card: { ...firstForApproval, entryActionId: '4'.repeat(24) } }), invalid);
  await assert.rejects(worker.prepare({ ...args, card: { ...firstForApproval, requirement: 'Requisito cambiado.' } }), invalid);
  assert.equal(commands.length, 0);
});

test('rejects a first-iteration approval when the approved branch or current route label changes', async t => {
  const { worker, route, jobId, commands } = await fixture(t);
  const approvedDefinition = await approvedFirstIteration(worker, route, jobId);
  const args = { card: firstForApproval, route, jobId, approvedDefinition };
  const invalid = { code: 'WORKER_APPROVAL_UNVERIFIED' };
  await assert.rejects(worker.prepare({ ...args, approvedDefinition: { ...approvedDefinition, branch: 'release/190' } }), invalid);
  await assert.rejects(worker.prepare({ ...args, card: { ...firstForApproval, branch: 'release/190' } }), invalid);
  assert.equal(commands.length, 0);
});

test('pins an approved QA decision and its exact prototype without sending the image to the assistant prompt', async t => {
  const { worker, route, jobId, commands } = await fixture(t);
  const current = { ...card, branch: route.branch, shortLink: 'aBc123Xy',
    requirement: { text: 'Descripción anterior a la devolución.' } };
  const original = await worker.prepare({ card: current, route, jobId });
  const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const image = { name: 'aviso.png', mimeType: 'image/png',
    sha256: createHash('sha256').update(Buffer.from(base64, 'base64')).digest('hex'), base64 };
  const question = { key: `workflow-app:decision:${current.id}:${current.entryActionId}`, revision: 1, kind: 'decision',
    title: 'Revisión visual de QA', summary: 'Reducir el aviso.', flow: 'Mostrar el aviso sólo ante diferencias.',
    dataChanges: 'Sin cambios de datos.', threadId: sessionId, cardUrl: `https://trello.com/c/${current.shortLink}`, images: [image] };
  const approval = { id: 'bc9d23c5-66a9-49d7-8260-eccd00372cad', key: question.key, revision: 1,
    hash: createHash('sha256').update(JSON.stringify(question)).digest('hex'), threadId: sessionId,
    state: 'answered', decision: 'approve' };
  const approvedDefinition = { question, approval, evidenceSha256: original.evidenceSha256, branch: route.branch };
  const args = { card: current, route, jobId, approvedDefinition };
  const prepared = await worker.prepare(args);
  assert.equal(prepared.pendingQaCommentId, card.pendingQaCommentId);
  assert.deepEqual(prepared.approvedDefinition.question.images, [image]);
  await assert.rejects(worker.prepare({ ...args, approvedDefinition: { ...approvedDefinition,
    question: { ...question, images: [{ ...image, sha256: 'b'.repeat(64) }] } } }), { code: 'WORKER_APPROVAL_UNVERIFIED' });
  await worker.run({ ...args, prepared });
  const prompt = commands[0].prompt;
  assert.match(prompt, /Mantener un importe por línea/);
  assert.doesNotMatch(prompt, /Descripción anterior/);
  assert.ok(!prompt.includes(base64));
});

test('seals the exact QA PDF in the attempt before exposing only its reference to the worker', async t => {
  const pdf = Buffer.from('%PDF-1.7\nDatos simulados del documento\n%%EOF');
  const reads = [];
  const loadQaPdf = async (...ids) => { reads.push(ids); return pdf; };
  const { worker, route, jobId, commands, directory } = await fixture(t, 'success', { loadQaPdf });
  const scope = { card: pdfCard, route, jobId };
  const prepared = await worker.prepare(scope);
  assert.equal(prepared.qaPdfAttachmentId, pdfCard.qaPdfAttachmentId);
  assert.equal(prepared.qaEvidenceRequestId, pdfCard.qaEvidenceRequestId);
  const changed = await worker.prepare({ ...scope, card: { ...pdfCard, qaEvidenceRequestId: '6'.repeat(24) } });
  assert.notEqual(changed.pin, prepared.pin);

  const result = await worker.run({ ...scope, prepared });
  assert.equal(result.phase, 'prepared');
  assert.deepEqual(reads, [[pdfCard.id, pdfCard.qaPdfAttachmentId]]);
  assert.equal(commands.length, 1);
  const attempt = join(directory, createHash('sha256').update(jobId).digest('hex'));
  const file = join(attempt, 'qa-evidence.pdf');
  const evidence = { path: file, attachmentId: pdfCard.qaPdfAttachmentId, sizeBytes: pdf.length,
    sha256: createHash('sha256').update(pdf).digest('hex') };
  assert.deepEqual(await readFile(file), pdf);
  assert.deepEqual(JSON.parse(await readFile(join(attempt, 'qa-pdf.json'), 'utf8')), evidence);
  const { path: _privatePath, ...receiptEvidence } = evidence;
  assert.deepEqual(result.receipt.qaPdf, receiptEvidence);
  const prompt = commands[0].prompt;
  const inputs = JSON.parse(prompt.split('\n').at(-1));
  assert.deepEqual(inputs.qaPdf, evidence);
  assert.equal(inputs.qaEvidenceRequestId, pdfCard.qaEvidenceRequestId);
  assert.equal(inputs.requirement, pdfCard.requirement);
  assert.doesNotMatch(prompt, /Datos simulados del documento/);
  assert.ok(!prompt.includes(pdf.toString('base64')));
  assert.deepEqual(await worker.run({ ...scope, prepared }), result);
  const changedPdf = Buffer.from(pdf);
  changedPdf[9] ^= 1;
  await writeFile(file, changedPdf);
  assert.deepEqual(await worker.inspect({ jobId, prepared }), { state: 'unknown' });
  assert.equal((await worker.run({ ...scope, prepared })).phase, 'blocked');
  assert.equal(reads.length, 1);
  assert.equal(commands.length, 1);
});

test('does not create an execution intent or start a worker without the required QA PDF', async t => {
  for (const [name, loadQaPdf] of [
    ['unavailable attachment', async () => { throw new Error('Download unavailable'); }],
    ['empty provider result', async () => undefined],
  ]) {
    await t.test(name, async subtest => {
      const { worker, route, jobId, commands } = await fixture(subtest, 'success', { loadQaPdf });
      const scope = { card: pdfCard, route, jobId };
      const prepared = await worker.prepare(scope);
      const result = await worker.run({ ...scope, prepared });
      assert.equal(result.phase, 'blocked');
      assert.match(result.reason, /PDF adjunto/);
      assert.deepEqual(commands, []);
      assert.deepEqual(await worker.inspect({ jobId, prepared }), { state: 'absent' });
    });
  }
});

test('read-only outcomes omit consulted files from the verified change receipt', async t => {
  for (const [behavior, phase] of [['proposal-with-references', 'approval_wait'], ['blocked-with-references', 'blocked']]) {
    await t.test(phase, async subtest => {
      const { worker, route, jobId } = await fixture(subtest, behavior);
      const prepared = await worker.prepare({ card: firstIteration, route, jobId });
      const result = await worker.run({ card: firstIteration, route, jobId, prepared });
      assert.equal(result.phase, phase);
      assert.deepEqual(result.receipt.files, []);
      assert.deepEqual(await worker.inspect({ jobId, prepared }), { state: 'applied', result });
    });
  }
});

test('a write-mode block cannot report consulted files as changed', async t => {
  const { worker, route, jobId } = await fixture(t, 'blocked-with-references');
  const prepared = await worker.prepare({ card, route, jobId });
  assert.equal((await worker.run({ card, route, jobId, prepared })).receipt, undefined);
  assert.equal((await worker.inspect({ jobId, prepared })).state, 'unknown');
});

test('recovers the legacy rejection of read-only references from the same closed attempt', async t => {
  const { worker, route, jobId, state, directory, commands } = await fixture(t, 'blocked-with-references');
  const prepared = await worker.prepare({ card: firstIteration, route, jobId });
  await worker.run({ card: firstIteration, route, jobId, prepared });
  const attempt = join(directory, createHash('sha256').update(jobId).digest('hex'));
  const path = name => join(attempt, name + '.json');
  const get = async name => JSON.parse(await readFile(path(name), 'utf8'));
  const put = (name, value) => writeFile(path(name), JSON.stringify(value));
  const exit = await get('exit');
  const legacy = { pin: exit.pin, code: 0, completed: false, sessionId: exit.sessionId };
  await rm(path('receipt'), { force: true });
  await put('exit', legacy);
  const processRecord = await get('process');
  const session = await get('session');
  const output = await get('agent-result');

  const checked = await worker.inspect({ jobId, prepared });
  assert.equal(checked.state, 'applied');
  assert.equal(checked.result.phase, 'blocked');
  assert.deepEqual(checked.result.receipt.files, []);
  assert.deepEqual(await get('exit'), legacy);
  await assert.rejects(readFile(path('receipt')), { code: 'ENOENT' });
  assert.deepEqual(await worker.run({ card: firstIteration, route, jobId, prepared }), checked.result);
  assert.equal(commands.length, 1);

  const stillUnknown = async () => assert.equal((await worker.inspect({ jobId, prepared })).state, 'unknown');
  state.status = ' D uncommitted.txt\0';
  await stillUnknown();
  state.status = '';
  await put('process', { ...processRecord, pid: process.pid });
  await stillUnknown();
  await put('process', processRecord);
  await put('session', { ...session, sessionId: '21f0a815-1ed1-4e2f-914e-a76cc084a973' });
  await stillUnknown();
  await put('session', session);
  await put('agent-result', { ...output, files: [] });
  await stillUnknown();
  await put('agent-result', { ...output, files: [null] });
  await stillUnknown();
  await put('agent-result', output);
  await put('exit', { ...legacy, code: 1 });
  await stillUnknown();
  await put('exit', { ...legacy, resultSha256: 'a'.repeat(64) });
  await stillUnknown();
  await put('exit', legacy);
  await put('receipt', null);
  await stillUnknown();
});
