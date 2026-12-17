import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadLiveDecisionPlans } from '../../src/WorkflowApp.Runner/live-decision-plans.mjs';

test('reads a scoped decision only with the verified prototype bytes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-decisions-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const assets = join(dir, 'decision-plans', 'assets');
  await mkdir(assets, { recursive: true });
  const file = 'estado.png';
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const sha256 = createHash('sha256').update(png).digest('hex');
  const record = { cardId: 'a'.repeat(24), entryActionId: 'b'.repeat(24), workerPin: 'c'.repeat(64),
    title: 'Estado visual', summary: 'Ajustar el aviso.', flow: 'Mostrar motivo y saldo.', dataChanges: 'Conservar datos.',
    prototype: { file, sha256 } };
  await writeFile(join(dir, 'decision-plans', 'caso.json'), JSON.stringify(record));
  await writeFile(join(assets, file), png);
  const [plan] = await loadLiveDecisionPlans(dir, ['caso.json']);
  assert.deepEqual(plan.images, [{ name: file, mimeType: 'image/png', sha256, base64: png.toString('base64') }]);
  const prepared = { ...record, preparedFilesSha256: 'd'.repeat(64) };
  await writeFile(join(dir, 'decision-plans', 'caso.json'), JSON.stringify(prepared));
  const [preparedPlan] = await loadLiveDecisionPlans(dir, ['caso.json']);
  assert.equal(preparedPlan.preparedFilesSha256, prepared.preparedFilesSha256);
  await writeFile(join(dir, 'decision-plans', 'caso.json'), JSON.stringify({ ...prepared, prototype: undefined }));
  await assert.rejects(loadLiveDecisionPlans(dir, ['caso.json']), /LIVE_DECISION_PROTOTYPE_INVALID/);
  await writeFile(join(dir, 'decision-plans', 'caso.json'), JSON.stringify({ ...prepared, preparedFilesSha256: null }));
  await assert.rejects(loadLiveDecisionPlans(dir, ['caso.json']), /LIVE_DECISION_PLAN_INVALID/);
  await writeFile(join(dir, 'decision-plans', 'caso.json'), JSON.stringify(prepared));
  await assert.rejects(loadLiveDecisionPlans(dir, ['../caso.json']), /LIVE_DECISION_PLAN_INVALID/);
  await writeFile(join(assets, file), Buffer.concat([png, Buffer.from('cambio')]));
  await assert.rejects(loadLiveDecisionPlans(dir, ['caso.json']), /LIVE_DECISION_PROTOTYPE_INVALID/);
});
