/** Evolution 域持久化：EP 序号分配与逐文件 CRUD；不进入模块 barrel。 */
import path from 'node:path';
import type { FileStoreCore } from '@dommaker/studio-shared/file-io';
import { SeqEntryStore } from '../../core/persistence/seq-entry-store.js';
import type { EvolutionProposalData, EvolutionProposalFilter } from './persistence-types.js';

export class EvolutionProposalStore {
  private readonly entries: SeqEntryStore<EvolutionProposalData, EvolutionProposalFilter>;

  constructor(core: FileStoreCore) {
    const dir = path.join(core.baseDir, 'evolution');
    this.entries = new SeqEntryStore(core, {
      dir,
      lockDir: path.join(dir, 'lock'),
      indexPath: path.join(dir, 'index.json'),
      seqFilePattern: /^EP-(\d+)\.json$/,
      // Evolution 历史口径：只枚举严格 EP-<digits>.json，不读取其他 JSON。
      listFileFilter: name => /^EP-\d+\.json$/.test(name),
      matchesFilter: (proposal, filter) => {
        if (filter?.status && proposal.status !== filter.status) return false;
        if (filter?.targetType && proposal.targetType !== filter.targetType) return false;
        return true;
      },
      notFound: id => `Evolution proposal not found: ${id}`,
    });
  }

  allocateSeq(): Promise<number> {
    return this.entries.allocateSeq();
  }

  create(data: EvolutionProposalData): Promise<void> {
    return this.entries.create(data);
  }

  get(id: string): Promise<EvolutionProposalData | null> {
    return this.entries.get(id);
  }

  list(filter?: EvolutionProposalFilter): Promise<EvolutionProposalData[]> {
    return this.entries.list(filter);
  }

  update(id: string, patch: Partial<EvolutionProposalData>): Promise<EvolutionProposalData> {
    return this.entries.update(id, patch);
  }
}
