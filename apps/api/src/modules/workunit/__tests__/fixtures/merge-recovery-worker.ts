import fs from 'node:fs';
import { getWorkUnitStore, initStore } from '../../../../core/store.js';
import { WorkUnitService, waitForReviewPassSettled } from '../../workunit-review.js';
import { parseSnapshotMetadata } from '../../run-partitions.js';
import { registerWorkUnitPorts } from '../../workunit-ports.js';
import { seedBuiltinSkills } from '@dommaker/studio-skill';

seedBuiltinSkills();

const [, , mode, workUnitId] = process.argv;
const fileStore = initStore(process.env.STUDIO_DATA_DIR);
const workUnitStore = getWorkUnitStore();
const markerFile = process.env.MERGE_MARKER_FILE;

registerWorkUnitPorts({
  audit: async () => {},
  projectRead: {
    resolvePmoId: async () => null,
    resolvePmoBranch: async () => null,
    resolveVerificationPolicy: async () => ({ checks: ['test'] }),
    selectProjectSnapshots: async () => [],
    bindRequirementToProject: async () => {},
  },
  verification: {
    isCodeWorktreeType: type => ['task', 'bug', 'feature', 'refactor'].includes(type),
    resolveCommands: async () => ({ commands: ['test'], source: 'convention' }),
    run: async () => {
      if (markerFile) fs.appendFileSync(markerFile, `${JSON.stringify({ type: 'start', pid: process.pid, at: Date.now() })}\n`);
      await new Promise(resolve => setTimeout(resolve, 150));
      if (markerFile) fs.appendFileSync(markerFile, `${JSON.stringify({ type: 'end', pid: process.pid, at: Date.now() })}\n`);
      return { ran: ['test'] };
    },
  },
  execution: {
    run: async (_prompt, options) => {
      if (process.env.MERGE_LLM_CALL_MARKER) fs.appendFileSync(process.env.MERGE_LLM_CALL_MARKER, `${process.pid}\n`);
      if (mode === 'crash-during-llm') {
        fs.writeFileSync(`${options.cwd}/README.md`, 'base\npartial-uncommitted\n');
        process.exit(42);
      }
      const { execFile } = await import('node:child_process');
      const { promisify } = await import('node:util');
      const run = promisify(execFile);
      fs.writeFileSync(`${options.cwd}/README.md`, 'base\nresolved\n');
      await run('git', ['-C', options.cwd, 'add', '--', 'README.md']);
      await run('git', ['-C', options.cwd, 'commit', '--no-edit']);
      if (mode === 'crash-after-proposal') process.exit(42);
      return { output: 'resolved README.md', durationMs: 1 };
    },
  },
});

async function main(): Promise<void> {
  const service = new WorkUnitService(fileStore);
  if (mode === 'recover') {
    const { recoverWorktreeMerges } = await import('../../merge-on-review-pass.js');
    await recoverWorktreeMerges(service, fileStore);
    return;
  }
  if (mode === 'retry-non-recovery') {
    if (!workUnitId) throw new Error('workUnitId required');
    const { mergeWorktreeBranchOnReviewPass } = await import('../../merge-on-review-pass.js');
    const outcome = await mergeWorktreeBranchOnReviewPass(service, (await service.getById(workUnitId))!, fileStore, { recovery: false });
    process.stdout.write(`NON_RECOVERY_OUTCOME=${JSON.stringify(outcome)}\n`);
    return;
  }
  if (!workUnitId) throw new Error('workUnitId required');
  if (mode.startsWith('crash-')) {
    const commitSnapshot = workUnitStore.commitSnapshot.bind(workUnitStore);
    workUnitStore.commitSnapshot = async (event, snapshot, options) => {
      const metadata = parseSnapshotMetadata(snapshot);
      const mergeEffect = (snapshot.effects ?? []).find(effect => effect.kind === 'merge' && effect.status === 'running');
      if (mode === 'crash-before-git' && metadata.mergeIntent && mergeEffect) process.exit(42);
      if (mode === 'crash-before-cleanup' && snapshot.status === 'done' && metadata.mergeReceipt?.verification?.status === 'passed') {
        const committed = await commitSnapshot(event, snapshot, options);
        process.exit(42);
        return committed;
      }
      if (metadata.mergeReceipt?.verification?.status === 'not-run') {
        if (mode === 'crash-before-receipt') process.exit(42);
        if (mode === 'crash-before-verify') {
          const committed = await commitSnapshot(event, snapshot, options);
          process.exit(42);
          return committed;
        }
      }
      return commitSnapshot(event, snapshot, options);
    };
  }
  await service.reviewPassed(workUnitId);
  await waitForReviewPassSettled();
}

void main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
