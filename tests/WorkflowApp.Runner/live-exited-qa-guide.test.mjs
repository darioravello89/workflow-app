import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';
import * as qaGuides from '../../src/WorkflowApp.Runner/live-exited-qa-guide.mjs';
const { parkExitedQaGuide } = qaGuides;

test('el instalador del ejecutor incluye el módulo que archiva guías', async () => {
  const installer = await readFile(new URL('../../scripts/Install-WorkflowRunner.ps1', import.meta.url), 'utf8');
  assert.match(installer, /\$runtime = @\([\s\S]*?'live-exited-qa-guide\.mjs'[\s\S]*?\)\s*\$files =/);
});

async function fixture(t, names = ['qa-25694-qa11.md']) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workflow-qa-guide-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = join(root, 'checkout');
  const stateDir = join(root, 'state');
  await mkdir(join(checkout, 'docs'), { recursive: true });
  await mkdir(stateDir);
  const card = { cardId: '1'.repeat(24), entryActionId: '2'.repeat(24), pendingQaCommentId: '3'.repeat(24),
    kind: 'qa-correction', source: 'xgestion', branch: 'release/189' };
  const prepared = { ...card, checkout, head: '4'.repeat(40), jobId: 'attempt', pin: '5'.repeat(64) };
  const files = await Promise.all(names.map(async name => {
    const path = 'docs/' + name;
    if (name.startsWith('qa/')) await mkdir(join(checkout, 'docs', 'qa'), { recursive: true });
    await writeFile(join(checkout, path), name);
    return { path, change: '??', sha256: createHash('sha256').update(name).digest('hex') };
  }));
  const receipt = { pin: prepared.pin, files };
  const job = { card, prepared, receipt, resource: checkout, phase: 'prepared', inLane: false };
  const present = async path => stat(join(checkout, path)).then(() => true, () => false);
  const input = { stateDir, job, async authorize() { return true; },
    async inspect() { return { state: 'applied', result: { phase: 'prepared', receipt } }; },
    async git(root, args) {
      assert.equal(relative(root, checkout), '');
      if (args[0] === 'rev-parse') return prepared.head;
      if (args[0] === 'symbolic-ref') return prepared.branch;
      const status = files.filter(file => file.change === '??').map(async ({ path }) =>
        await present(path) ? '?? ' + path + '\0' : '');
      return (await Promise.all(status)).join('') + (await present('unrelated.txt') ? '?? unrelated.txt\0' : '');
    },
  };
  return { input, checkout, files, present };
}

test('preserva el contenido y permite reintentar una reserva archivada sin volver a ejecutar al trabajador', async t => {
  const { input, files, present } = await fixture(t);
  const proof = await parkExitedQaGuide(input);
  assert.equal(await present(files[0].path), false);
  assert.equal(await readFile(join(proof.archive, files[0].path), 'utf8'), 'qa-25694-qa11.md');
  assert.deepEqual(await parkExitedQaGuide({ ...input, inspect: () => assert.fail('ya archivado') }), proof);
});

test('si hay cambios ajenos, modifica el archivo o se pierde la autoridad, conserva la guía local', async t => {
  const { input, checkout, files, present } = await fixture(t);
  const guide = join(checkout, files[0].path);
  await writeFile(join(checkout, 'unrelated.txt'), 'ajeno');
  assert.equal(await parkExitedQaGuide(input), null);
  assert.equal(await present(files[0].path), true);
  await rm(join(checkout, 'unrelated.txt'));
  await writeFile(guide, 'otro contenido');
  assert.equal(await parkExitedQaGuide(input), null);
  assert.equal(await readFile(guide, 'utf8'), 'otro contenido');
  await writeFile(guide, 'qa-25694-qa11.md');
  assert.equal(await parkExitedQaGuide({ ...input, authorize: async () => false }), null);
  assert.equal(await present(files[0].path), true);
});

test('una recuperación interrumpida verifica las copias y conserva los archivos de un ingreso reabierto', async t => {
  const { input, files, present } = await fixture(t, ['qa-25694-a.md', 'qa-25694-b.md']);
  let checks = 0;
  assert.equal(await parkExitedQaGuide({ ...input, authorize: async () => ++checks < 3 }), null);
  assert.equal(await present(files[0].path), false);
  assert.equal(await present(files[1].path), true);
  assert.equal(await parkExitedQaGuide({ ...input, job: { ...input.job, inLane: true } }), null);
  const proof = await parkExitedQaGuide({ ...input, inspect: () => assert.fail('intención verificada') });
  assert.equal(await present(files[1].path), false);
  assert.deepEqual(proof.files, files);
});

test('archiva la guía anidada de un retest bloqueado sin admitir archivos de código', async t => {
  const { input, files, present } = await fixture(t, ['qa/25694-qa12-laboratorio.md']);
  const job = { ...input.job, inLane: true, phase: 'blocked', receipt: { ...input.job.receipt, partial: true } };
  const inspect = async () => ({ state: 'applied', result: { phase: 'blocked', receipt: job.receipt } });
  assert.equal(typeof qaGuides.parkBlockedQaGuide, 'function');
  assert.equal(await qaGuides.parkBlockedQaGuide({ ...input, job: { ...job,
    receipt: { ...job.receipt, files: [...files, { ...files[0], path: 'src/Caja.java' }] } }, inspect }), null);
  assert.equal(await qaGuides.parkBlockedQaGuide({ ...input, job }), null);
  assert.equal(await present(files[0].path), true);
  const proof = await qaGuides.parkBlockedQaGuide({ ...input, job, inspect });
  assert.equal(await present(files[0].path), false);
  assert.equal(await readFile(join(proof.archive, files[0].path), 'utf8'), 'qa/25694-qa12-laboratorio.md');
});
