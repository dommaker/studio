/** Channels 域频道配置与消息持久化组合叶文件。 */

export { ChannelMessageStore } from './persistence/message-store.js';
import path from 'node:path';
import type { FileStoreCore } from '@dommaker/studio-shared/file-io';
import { DirEntityStore } from '../../core/persistence/dir-entity-store.js';
import type { ChannelConfigFilter, ChannelData } from './persistence-types.js';

export class ChannelConfigStore {
  private readonly configs: DirEntityStore<ChannelData, ChannelConfigFilter>;

  constructor(core: FileStoreCore) {
    const channelsDir = path.join(core.baseDir, 'channels');
    this.configs = new DirEntityStore(core, {
      entityPath: id => path.join(channelsDir, id, 'config.json'),
      listDir: () => channelsDir,
      matchesFilter: (channel, filter) => {
        if (filter?.name && channel.name !== filter.name) return false;
        if (filter?.type && channel.type !== filter.type) return false;
        if (filter?.excludeArchived && /-archived-\d+$/.test(channel.name)) return false;
        return true;
      },
      notFound: id => `Channel not found: ${id}`,
      alreadyExists: id => `Channel already exists: ${id}`,
      // 频道目录还容纳 Messages 与冷热归档；删除频道保持旧语义整目录回收。
      deleteWholeDir: true,
    });
  }

  get(id: string): Promise<ChannelData | null> {
    return this.configs.get(id);
  }

  list(filter?: ChannelConfigFilter): Promise<ChannelData[]> {
    return this.configs.list(filter);
  }

  create(data: ChannelData): Promise<void> {
    return this.configs.create(data.id, data);
  }

  update(id: string, patch: Partial<ChannelData>): Promise<void> {
    return this.configs.update(id, patch);
  }

  delete(id: string): Promise<void> {
    return this.configs.delete(id);
  }
}
