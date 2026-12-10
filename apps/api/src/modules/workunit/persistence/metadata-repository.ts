import type { WorkUnitSnapshot } from '../persistence-types.js';
import { getRunCommandHandler, type RunCommandHandler, type RunCommandType } from '../run-command-handler.js';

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

/**
 * WorkUnit metadata 的域内窄 repository。WorkUnitStore 的物理锁、事件与索引写保持不变；
 * 通用 mutator 只在本 repository 与 WorkUnit 语义命令内部出现。
 */
export class WorkUnitMetadataRepository {
  private readonly commands: RunCommandHandler<WorkUnitMetadataWritePort>;

  constructor(
    private readonly store: WorkUnitMetadataWritePort,
    private readonly commandType: RunCommandType = 'metadata',
  ) {
    this.commands = getRunCommandHandler(store);
  }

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
  ): Promise<WorkUnitSnapshot | null> {
    return this.commands.execute({
      type: commandType ?? this.commandType,
      runId: wuId,
      commit: store => store.mutateSnapshot(wuId, mutator),
    });
  }

  markStaleClaim(wuId: string, expectedUpdatedAt: string): Promise<WorkUnitSnapshot | null> {
    return this.mutate(
      wuId,
      latest => ({ ...latest, staleGuardBlockedAt: expectedUpdatedAt }),
      { touchUpdatedAt: false, commandType: 'maintenance' },
    );
  }
}
