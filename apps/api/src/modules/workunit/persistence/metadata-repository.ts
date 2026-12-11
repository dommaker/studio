import type { WorkUnitSnapshot } from '../persistence-types.js';
import { getRunCommandHandler, type RunCommandHandler, type RunCommandType } from '../run-command-handler.js';
import {
  readRunApproval,
  readRunDelivery,
  readRunExecution,
  readRunWait,
  writeRunPartition,
  type RunPartitionMap,
  type RunPartitionName,
} from '../run-partitions.js';

export interface WorkUnitMetadataWritePort {
  updateMetadata(
    wuId: string,
    mutator: (current: Record<string, unknown>) => Record<string, unknown>,
    opts?: { touchUpdatedAt?: boolean },
  ): Promise<WorkUnitSnapshot | null>;
  mutateSnapshot(
    wuId: string,
    mutator: (current: WorkUnitSnapshot) => WorkUnitSnapshot | null,
    opts?: { touchUpdatedAt?: boolean },
  ): Promise<WorkUnitSnapshot | null>;
}

const PARTITION_READERS = {
  execution: readRunExecution,
  wait: readRunWait,
  approval: readRunApproval,
  delivery: readRunDelivery,
} as const;

/**
 * WorkUnit typed 分区的域内窄 repository。物理锁与原子提交经 RunCommandHandler → WorkUnitStore；
 * 领域状态只能经 mutatePartition / mutateSnapshot 写入，开放 metadata mutator 仅限 legacy/业务标记命令。
 */
export class WorkUnitMetadataRepository {
  private readonly commands: RunCommandHandler<WorkUnitMetadataWritePort>;

  constructor(
    private readonly store: WorkUnitMetadataWritePort,
    private readonly commandType: RunCommandType = 'metadata',
  ) {
    this.commands = getRunCommandHandler(store);
  }

  mutatePartition<K extends RunPartitionName>(
    wuId: string,
    partition: K,
    mutator: (current: RunPartitionMap[K]) => RunPartitionMap[K] | null,
    opts?: { touchUpdatedAt?: boolean; commandType?: RunCommandType },
  ): Promise<WorkUnitSnapshot | null> {
    const read = PARTITION_READERS[partition] as (snapshot: WorkUnitSnapshot) => RunPartitionMap[K];
    return this.commands.execute({
      type: opts?.commandType ?? this.commandType,
      runId: wuId,
      commit: store => store.mutateSnapshot(wuId, current => {
        const next = mutator(read(current));
        return next === null ? null : writeRunPartition(current, partition, next);
      }, { touchUpdatedAt: opts?.touchUpdatedAt }),
    });
  }

  /** @deprecated 仅限 legacy/业务域标记命令；领域状态写请用 mutatePartition 或 mutateSnapshot。 */
  mutate(
    wuId: string,
    mutator: (current: Record<string, unknown>) => Record<string, unknown>,
    opts?: { touchUpdatedAt?: boolean; commandType?: RunCommandType },
  ): Promise<WorkUnitSnapshot | null> {
    return this.commands.execute({
      type: opts?.commandType ?? this.commandType,
      runId: wuId,
      commit: store => store.updateMetadata(wuId, mutator, opts?.touchUpdatedAt === undefined
        ? undefined
        : { touchUpdatedAt: opts.touchUpdatedAt }),
    });
  }

  patch(
    wuId: string,
    patch: Record<string, unknown>,
    commandType?: RunCommandType,
  ): Promise<WorkUnitSnapshot | null> {
    return this.mutate(wuId, latest => ({ ...latest, ...patch }), { commandType: commandType ?? this.commandType });
  }

  mutateSnapshot(
    wuId: string,
    mutator: (current: WorkUnitSnapshot) => WorkUnitSnapshot | null,
    commandType?: RunCommandType,
    opts?: { touchUpdatedAt?: boolean },
  ): Promise<WorkUnitSnapshot | null> {
    return this.commands.execute({
      type: commandType ?? this.commandType,
      runId: wuId,
      commit: store => store.mutateSnapshot(wuId, mutator, opts),
    });
  }

  markStaleClaim(wuId: string, expectedUpdatedAt: string): Promise<WorkUnitSnapshot | null> {
    return this.mutatePartition(
      wuId,
      'execution',
      current => ({ ...current, staleGuardBlockedAt: expectedUpdatedAt }),
      { touchUpdatedAt: false, commandType: 'maintenance' },
    );
  }
}
