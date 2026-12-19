/** Requirements 域持久化：REQ 序号分配与逐文件 CRUD；不进入模块 barrel。 */
import path from 'node:path';
import type { FileStoreCore } from '@dommaker/studio-shared/file-io';
import { SeqEntryStore } from '../../core/persistence/seq-entry-store.js';
import type { RequirementData, RequirementFilter } from './persistence-types.js';

export class RequirementStore {
  private readonly entries: SeqEntryStore<RequirementData, RequirementFilter>;

  constructor(core: FileStoreCore) {
    const dir = path.join(core.baseDir, 'requirements');
    this.entries = new SeqEntryStore(core, {
      dir,
      lockDir: path.join(dir, 'lock'),
      indexPath: path.join(dir, 'index.json'),
      seqFilePattern: /^REQ-(\d+)\.json$/,
      // Requirement 历史口径：任何 *.json（除 index.json）都尝试读取再按结构过滤。
      listFileFilter: name => name.endsWith('.json') && name !== 'index.json',
      matchesFilter: (requirement, filter) => {
        if (filter?.status && requirement.status !== filter.status) return false;
        if (filter?.channelId && requirement.channelId !== filter.channelId) return false;
        return true;
      },
      notFound: id => `Requirement not found: ${id}`,
    });
  }

  allocateSeq(): Promise<number> {
    return this.entries.allocateSeq();
  }

  create(data: RequirementData): Promise<void> {
    return this.entries.create(data);
  }

  get(id: string): Promise<RequirementData | null> {
    return this.entries.get(id);
  }

  list(filter?: RequirementFilter): Promise<RequirementData[]> {
    return this.entries.list(filter);
  }

  update(id: string, patch: Partial<RequirementData>): Promise<RequirementData> {
    return this.entries.update(id, patch);
  }
}
