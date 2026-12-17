import { once } from 'node:events';
import { join } from 'node:path';
import { openRehearsalProvider } from '../../../src/WorkflowApp.Runner/rehearsal-provider.mjs';
import { runRecovery } from '../../../src/WorkflowApp.Runner/recovery.mjs';

const [directory, mode] = process.argv.slice(2);
const [plan] = await once(process, 'message');
const provider = openRehearsalProvider(join(directory, 'provider.sqlite'));
const applyCalls = [];
const stub = ({ state, event }) => {
  if (event.type === 'delivered') {
    return { state: { ...state, active: { ...state.active, phase: 'post-qa-installer' } } };
  }
  if (event.type === 'installer-published') {
    return { state: { ...state, active: null }, completedCycle: { phase: 'delivered' } };
  }
  return { state };
};

let reply;
try {
  const pinnedPath = process.env.WORKFLOWAPP_REHEARSAL_POLICY;
  const advanceCycle = pinnedPath
    ? await (await import('../../../src/WorkflowApp.Runner/pinned-policy.mjs')).loadPinnedPolicy(pinnedPath)
    : stub;
  const result = await runRecovery({
    lockPath: join(directory, 'lock.sqlite'),
    journalPath: join(directory, 'journal.sqlite'),
    plan,
    advanceCycle,
    provider: {
      observe: provider.observe,
      async apply(operation) {
        applyCalls.push(operation.kind);
        if (mode === 'interrupt') {
          const release = once(process, 'message');
          process.send({ state: 'applying', operation: operation.kind });
          await release;
          provider.apply(operation);
          process.exit(73); // Bypass finally and terminate before return or provider readback.
        }
        provider.apply(operation);
      },
    },
  });
  reply = { result, applyCalls };
} catch (error) {
  reply = { error: error.code ?? error.message, applyCalls };
} finally {
  provider.close();
}
process.send(reply, () => process.disconnect());
