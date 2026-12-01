/**
 * core/store — apps/api 进程级 FileStore 唯一获取口（P2-b 存储边界收口）
 *
 * 架构硬规则（docs/architecture/target-architecture.md）：生产代码禁无参
 * `new FileStore()`（eslint error 级），消费方一律 getStore()，禁模块级单例、
 * 禁 import 期捕获（模块级 const s = getStore() 会冻结实例——一律函数内调用时获取）。
 *
 * 两个关键设计（均为测试隔离架构所迫，勿"简化"掉）：
 * 1. 构造必须经本模块对 '@dommaker/studio-shared' 的 import 发生——37 个测试
 *    vi.mock('@dommaker/studio-shared') 替换 FileStore 为 mock 类，拦截点就是这个
 *    specifier；若委托包内 getDefaultFileStore() 构造（直达 './file-store' 真实类），
 *    mock 全灭（P2-b 首轮 160 个测试失败的根因）。packages 侧持有器
 *    （studio-shared file-store-default.ts）只服务 packages 消费方。
 * 2. 未 init 时惰性兜底：按「当前 env 解析根」（STUDIO_DATA_DIR ?? STUDIO_HOME/data）
 *    建实例并按根缓存，env 变根 → 新实例——与历史「改 env 后新构造」逐点等价
 *    （vitest setup 钉隔离根 / 38 个动态 env 测试依赖）。
 *
 * service 级先例（P2.4，2026-10-16）：modules 下持 store 的服务单例一律
 * `export const getXxxService = createLazyService(() => new XxxService())`
 * （utils/services.ts），消费方 getXxxService().method()——勿回退模块级
 * `export const xxx = new XxxService()`。唯二例外是注释自证的测试 mock 锚点
 * （mcp/tool-store.ts fileStore、agent-loop/agent-loop-events.ts metricsFileStore）。
 *
 * 时序：bootstrap() 在 initConfig() 之后、runDataMigrations() 之前调 initStore() 钉定，
 * 并经 setDefaultFileStore 同步钉定 packages 持有器——生产态 apps/api 与 packages
 * 共享同一实例。
 */
import { FileStore, setDefaultFileStore, resetDefaultFileStoreForTesting } from '@dommaker/studio-shared';
import { createFileStoreCore, type FileStoreCore } from '@dommaker/studio-shared/file-io';
import { studioPath } from '@dommaker/studio-shared/studio-dir';
import { RequirementStore } from '../modules/requirements/persistence.js';
import { EvolutionProposalStore } from '../modules/evolution/persistence.js';
import { AgentStore } from '../modules/agents/persistence.js';
import { ChannelConfigStore, ChannelMessageStore } from '../modules/channels/persistence.js';
import type { WorkUnitArchiveAnchorReader } from '../modules/channels/index.js';
import { FileWorkUnitEventLogReader, WorkUnitStore } from '../modules/workunit/persistence.js';

interface StoreEntry {
  readonly core: FileStoreCore;
  readonly store: FileStore;
  readonly workUnitStore: WorkUnitStore;
  readonly workUnitEventLogReader: FileWorkUnitEventLogReader;
  readonly archiveAnchorReader: WorkUnitArchiveAnchorReader;
}

/** 统一内部 persistence 组合；后续域在此扩展，不向消费方暴露总 store。 */
interface PersistenceComposition {
  readonly requirementStore: RequirementStore;
  readonly evolutionProposalStore: EvolutionProposalStore;
  readonly agentStore: AgentStore;
  readonly channelConfigStore: ChannelConfigStore;
  readonly channelMessageStore: ChannelMessageStore;
}

/** 按数据根缓存的惰性实例（未钉定时的兜底面） */
const storesByRoot = new Map<string, StoreEntry>();
/** 显式钉定的实例（initStore 后生效） */
let pinned: StoreEntry | undefined;
/** 同一 core 只组合一次，reset 整体更换。 */
let compositions = new WeakMap<FileStoreCore, PersistenceComposition>();

/** 与 FileStore 无参构造同源的数据根解析式 */
function resolveDefaultRoot(): string {
  return process.env.STUDIO_DATA_DIR ?? studioPath('data');
}

function createEntry(root: string): StoreEntry {
  const core = createFileStoreCore(root);
  const workUnitStore = new WorkUnitStore(core);
  const archiveAnchorReader = {
    listArchiveAnchors: async () => (await workUnitStore.getIndex()).map(
      ({ id, status, closedAt, updatedAt }) => ({ id, status, closedAt, updatedAt }),
    ),
  };
  return {
    core,
    workUnitStore,
    workUnitEventLogReader: new FileWorkUnitEventLogReader(core),
    archiveAnchorReader,
    store: new FileStore(root, undefined, core, archiveAnchorReader),
  };
}

function getEntry(): StoreEntry {
  if (pinned) return pinned;
  const root = resolveDefaultRoot();
  let entry = storesByRoot.get(root);
  if (!entry) {
    entry = createEntry(root);
    storesByRoot.set(root, entry);
  }
  return entry;
}

/**
 * 启动期钉定进程级 FileStore（bootstrap 调一次）。
 * root 缺省 = 复用 env 解析根的惰性缓存实例，保证早于此调用的 import 期捕获
 * （存量模块级 `new XService(getStore())`）与钉定后是同一实例；显式 root 则新建并钉定。
 */
export function initStore(root?: string): FileStore {
  const entry = root === undefined ? getEntry() : createEntry(root);
  pinned = entry;
  setDefaultFileStore(entry.store);
  return entry.store;
}

/** 获取进程级 FileStore（消费方唯一入口；函数内调用时获取，禁模块级捕获） */
export function getStore(): FileStore {
  return getEntry().store;
}

function getPersistenceComposition(): PersistenceComposition {
  const { core, archiveAnchorReader } = getEntry();
  let composition = compositions.get(core);
  if (!composition) {
    composition = {
      requirementStore: new RequirementStore(core),
      evolutionProposalStore: new EvolutionProposalStore(core),
      agentStore: new AgentStore(core),
      channelConfigStore: new ChannelConfigStore(core),
      channelMessageStore: new ChannelMessageStore(core, archiveAnchorReader),
    };
    compositions.set(core, composition);
  }
  return composition;
}

/** Requirements owner 与 bootstrap 专用；同 root/core 恒为同一实例。 */
export function getRequirementStore(): RequirementStore {
  return getPersistenceComposition().requirementStore;
}

/** Evolution owner 与 bootstrap 专用；同 root/core 恒为同一实例。 */
export function getEvolutionProposalStore(): EvolutionProposalStore {
  return getPersistenceComposition().evolutionProposalStore;
}

/** Agents owner 与 bootstrap 专用；跨域消费只能经 ports。 */
export function getAgentStore(): AgentStore {
  return getPersistenceComposition().agentStore;
}

/** Channels owner 与 bootstrap 专用；跨域消费只能经 ports。 */
export function getChannelConfigStore(): ChannelConfigStore {
  return getPersistenceComposition().channelConfigStore;
}

/** Channels Messages owner 与 bootstrap 专用；跨域消费只能经只读 provider。 */
export function getChannelMessageStore(): ChannelMessageStore {
  return getPersistenceComposition().channelMessageStore;
}

/** WorkUnit owner 与 bootstrap 专用；跨域消费只能经 provider-owned ports。 */
export function getWorkUnitStore(): WorkUnitStore {
  return getEntry().workUnitStore;
}

/** Ops event reader 的 bootstrap 专用组合口；业务消费方经 WorkUnitEventLogReader。 */
export function getWorkUnitEventLogReader(): FileWorkUnitEventLogReader {
  return getEntry().workUnitEventLogReader;
}

/** 测试专用：清除钉定与惰性缓存（业务代码/业务测试不应调用） */
export function resetStoreForTesting(): void {
  pinned = undefined;
  storesByRoot.clear();
  compositions = new WeakMap();
  resetDefaultFileStoreForTesting();
}
