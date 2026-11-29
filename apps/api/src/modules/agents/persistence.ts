/** Agents 域持久化：Profile 与 RuntimeState 共用 agents/<id>/ 命名空间；不进入 barrel value 面。 */
import fs from 'node:fs';
import path from 'node:path';
import { invalidateRemovedPath, type FileStoreCore } from '@dommaker/studio-shared/file-io';
import { DirEntityStore } from '../../core/persistence/dir-entity-store.js';
import type { AgentProfileData, RuntimeStateData } from './persistence-types.js';

function isErrnoError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

export class AgentStore {
  private readonly profiles: DirEntityStore<AgentProfileData, { status?: string }>;
  private readonly states: DirEntityStore<RuntimeStateData, void>;

  constructor(private readonly core: FileStoreCore) {
    const agentsDir = path.join(core.baseDir, 'agents');
    this.profiles = new DirEntityStore(core, {
      entityPath: id => path.join(agentsDir, id, 'profile.json'),
      listDir: () => agentsDir,
      matchesFilter: (profile, filter) => !filter?.status || profile.status === filter.status,
      notFound: id => `AgentProfile not found: ${id}`,
      alreadyExists: id => `AgentProfile already exists: ${id}`,
      deleteWholeDir: true,
    });
    this.states = new DirEntityStore(core, {
      entityPath: agentId => path.join(agentsDir, agentId, 'state.json'),
      listDir: () => agentsDir,
      matchesFilter: () => true,
      notFound: agentId => `RuntimeState not found for agent: ${agentId}`,
      alreadyExists: agentId => `RuntimeState already exists for agent: ${agentId}`,
      // agents/<id>/ 与 Profile 共享，State 删除绝不整目录 rm。
      deleteWholeDir: false,
    });
  }

  getProfile(id: string): Promise<AgentProfileData | null> {
    return this.profiles.get(id);
  }

  listProfiles(filter?: { status?: string }): Promise<AgentProfileData[]> {
    return this.profiles.list(filter);
  }

  createProfile(data: AgentProfileData): Promise<void> {
    return this.profiles.create(data.id, data);
  }

  updateProfile(id: string, patch: Partial<AgentProfileData>): Promise<void> {
    return this.profiles.update(id, patch);
  }

  deleteProfile(id: string): Promise<void> {
    return this.profiles.delete(id);
  }

  getState(agentId: string): Promise<RuntimeStateData | null> {
    return this.states.get(agentId);
  }

  listStates(): Promise<RuntimeStateData[]> {
    return this.states.list();
  }

  createState(agentId: string, data: RuntimeStateData): Promise<void> {
    return this.states.create(agentId, data);
  }

  updateState(agentId: string, patch: Partial<RuntimeStateData>): Promise<void> {
    return this.states.update(agentId, patch);
  }

  deleteState(agentId: string): Promise<void> {
    return this.states.delete(agentId);
  }

  /** 只回收 agents/ 的直接空子目录；无 agents/ 或无空目录均 removed=0。 */
  async sweepEmptyAgentDirs(): Promise<{ removed: number }> {
    const dir = path.join(this.core.baseDir, 'agents');
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (err: unknown) {
      if (isErrnoError(err) && err.code === 'ENOENT') return { removed: 0 };
      throw err;
    }
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (await this.removeDirIfEmpty(path.join(dir, entry.name))) removed++;
    }
    return { removed };
  }

  private async removeDirIfEmpty(dir: string): Promise<boolean> {
    try {
      const entries = await fs.promises.readdir(dir);
      if (entries.length > 0) return false;
      await fs.promises.rmdir(dir);
    } catch (err: unknown) {
      if (isErrnoError(err) && (err.code === 'ENOENT' || err.code === 'ENOTEMPTY')) return false;
      throw err;
    }
    invalidateRemovedPath(dir);
    return true;
  }
}
