import { getWorkUnitStore } from '../../core/store.js';
import { WorkUnitMetadataRepository } from './persistence/metadata-repository.js';
import type { WorkUnitSnapshot } from './persistence-types.js';
import { applyMetadataToSnapshot, readRunExecution, readRunWait } from './run-partitions.js';
import { PLAN_STEP_LIMIT } from './workunit.types.js';

export type WaitingGateCommand =
  | { kind: 'buffer-reply'; replyText: string; traceId?: string | null }
  | { kind: 'resume'; replyText: string; traceId?: string | null }
  | { kind: 'bind-ownership'; replyText: string; workspaceRoot: string; traceId?: string | null }
  | { kind: 'ownership-attempt' }
  | { kind: 'grant-requirement-override' }
  | { kind: 'clear-wait'; traceId?: string | null }
  | { kind: 'clear-waiting-reason' }
  | { kind: 'mark-waiting-reminded' }
  | { kind: 'mark-reminder'; field: 'gateReminderTier1At' | 'gateReminderTier2At'; at: string };

/** F5 等待人输入状态及人工续期的语义写口。 */
export class WaitingGate {
  constructor(
    private readonly repository: WorkUnitMetadataRepository = new WorkUnitMetadataRepository(getWorkUnitStore(), 'waiting'),
  ) {}

  apply(wuId: string, command: WaitingGateCommand): Promise<WorkUnitSnapshot | null> {
    const touchUpdatedAt = command.kind !== 'mark-reminder';
    return this.repository.mutateSnapshot(wuId, current => {
      const wait = readRunWait(current);
      const pendingReplies = 'replyText' in command
        ? [...(Array.isArray(wait.pendingReplies) ? wait.pendingReplies : []), command.replyText]
        : undefined;
      const trace = 'traceId' in command && command.traceId ? { traceId: command.traceId } : {};
      let patch: Record<string, unknown>;
      switch (command.kind) {
        case 'buffer-reply':
          patch = { pendingReplies, ...trace };
          break;
        case 'resume':
          patch = {
            waitingForInput: false, waitingReminded: false, blockReason: undefined, waitingReason: undefined,
            planRulings: undefined, planDirections: undefined,
            consecutiveStuck: 0, resumeCount: (wait.resumeCount ?? 0) + 1,
            // M3：人工已介入，畸形输出重试预算清零（恢复后重新计数）
            malformedOutputCount: undefined,
            pendingReplies, ...trace,
          };
          break;
        case 'bind-ownership':
          patch = {
            waitingForInput: false, waitingReminded: false, waitingReason: undefined,
            workspaceRoot: command.workspaceRoot, ownershipSource: 'human-reply', ownershipAttempts: undefined,
            pendingReplies, ...trace,
          };
          break;
        case 'ownership-attempt':
          patch = { ownershipAttempts: (wait.ownershipAttempts ?? 0) + 1 };
          break;
        case 'grant-requirement-override':
          patch = { requirementOverride: true, waitingReason: undefined };
          break;
        case 'clear-wait':
          patch = {
            waitingForInput: false, waitingReminded: false, waitingReason: undefined, blockReason: undefined,
            ...trace,
          };
          break;
        case 'clear-waiting-reason':
          patch = { waitingReason: undefined, ...trace };
          break;
        case 'mark-waiting-reminded':
          patch = { waitingReminded: true };
          break;
        case 'mark-reminder':
          patch = { [command.field]: command.at };
          break;
      }
      return applyMetadataToSnapshot(current, patch);
    }, 'waiting', touchUpdatedAt ? undefined : { touchUpdatedAt: false });
  }

  renew(wuId: string): Promise<WorkUnitSnapshot | null> {
    return this.repository.mutateSnapshot(wuId, current => {
      const allowance = readRunExecution(current).planStepAllowance;
      const planStepAllowance = (typeof allowance === 'number' && allowance > 0
        ? Math.floor(allowance)
        : PLAN_STEP_LIMIT) + PLAN_STEP_LIMIT;
      return applyMetadataToSnapshot(current, { planStepAllowance, waitingReason: undefined });
    });
  }
}
