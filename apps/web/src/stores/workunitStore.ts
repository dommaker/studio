// WorkUnit Store — Agent Network §3.28c-1
import { create } from 'zustand';
import axios from 'axios';
import { workunitApi, type WorkUnit } from '../api/workunit';
import { createFreshIdTracker } from '../utils/freshIds';
import { errorMessage } from '../utils/errorMessage';
import { KeyedCacheLifecycle } from './keyedCacheLifecycle';
import { createFetchGate, type FetchGate } from './fetchDiscipline';

export const WORKUNIT_DETAIL_CACHE_LIMIT = 64;
export const WORKUNIT_DETAIL_INACTIVE_MS = 5 * 60 * 1000;

/**
 * M4（greenfield-opposition-remediation）：SSE 成员失效重拉的 trailing 防抖窗口——
 * 一次状态转换常伴随多类事件连发（created / status_changed / requirement.* 涟漪），
 * 合并为一次重拉防事件风暴（与 channelWorkStore suggestions 防抖同机制）。
 */
export const WU_LIST_INVALIDATE_DEBOUNCE_MS = 500;

/** 列表接口单页 limit 上限（refreshCurrentQuery 整窗重拉按此分块，已加载行不静默丢失）。 */
const WU_LIST_API_LIMIT_MAX = 100;

/**
 * #405：未归属判定 —— 无 reqId 且归因戳（task.pmoId）为 null。
 * 与 #428 服务端 parseWuPmoId 同口径（applyWorkunitEvent 的 SSE 增量
 * 匹配用；服务端过滤才是权威，本地判定只防增量事件混入）。
 * M2：改读 typed 公开读模型 task 分区（服务端 snapshotToData 统一投影），不再解析原始 metadata。
 */
function isUnattributedWu(wu: WorkUnit): boolean {
  if (wu.reqId) return false;
  const stamp = wu.task?.pmoId;
  return !(typeof stamp === 'string' && stamp);
}

interface WorkUnitState {
  workunits: WorkUnit[];
  total: number;
  page: number;
  limit: number;
  statusFilter: string | null;
  typeFilter: string | null;
  /** #405：未归属过滤开关（服务端 attributed=false，与 status/type 过滤交集组合） */
  unattributedOnly: boolean;
  /** #405：未归属 WU 总数徽标（服务端 total 口径，非当前页近似）；null = 未拉取 */
  unattributedTotal: number | null;
  /** 全量总数徽标（「总数」chip 专用）：total 是过滤态计数，切 tab 后不能冒充全量。
   *  无过滤的 loadWorkUnits 顺带同步；过滤态由 loadAllCount（limit=1 轻量查）补齐；null = 未拉取 */
  allTotal: number | null;
  /** 批次 D-2 项4：标题搜索词（服务端 q 过滤，与 status/type/attributed 交集）；null = 未激活 */
  searchQuery: string | null;
  loading: boolean;
  error: string | null;
  /**
   * M4：列表成员失效入口（SSE created/status_changed/removed 可能影响当前查询成员时调用）——
   * 不在本地猜插入位置、不做 ±1 近似计数；trailing 防抖合并事件风暴，single-flight 收敛
   * 在途重刷（期间新失效挂 pending 补一轮），total/allTotal/unattributedTotal 一律由
   * refreshCurrentQuery/loadAllCount/loadUnattributedCount 的服务端响应校准。
   * 列表页不在屏（store listOnScreen=false）时整体跳过：进页挂载 effect 会带全量首拉。
   */
  invalidateListPage: () => void;
  /**
   * M4：失效重拉的服务端校准本体——按当前过滤条件重拉「已加载窗口」（page 1 +
   * limit×已翻页数，保住追加式分页已加载的行），total 取 pagination.total，
   * 无过滤时顺带同步 allTotal，纯未归属过滤时顺带同步 unattributedTotal。
   */
  refreshCurrentQuery: () => Promise<void>;
  /** #549（B5 收口）：WU 详情快照区（drawer 唯一取数落点）——打开即 loadWorkUnitDetail
   *  REST 打底（不做 TTL 门禁）；status_changed 经 applyWorkunitEvent 就地 upsert；
   *  未打开过的 WU 事件 no-op（insertIfMissing:false 同口径，ADR 决策 2）。
   *  undefined = 未打开过（消费方显骨架） */
  detailById: Record<string, { wu: WorkUnit | null; notFound: boolean; error: string | null }>;
  /** #557：列表页在屏信号（WorkUnitListPage 挂载/卸载维护）——useWorkUnitStoreSync
   *  重连兜底的真实门槛，替代「空列表代理不在屏」：过滤无结果/首拉失败留空时重连照刷 */
  listOnScreen: boolean;
  /** #549：SSE created 新行渐隐高亮 id 集（批次 E-3 .wu-row-new）——集合与 per-id 2s 自清
   *  都在 store（机制 = utils/freshIds 共享件，与频道消息侧同一份），页面退回订阅者 */
  freshWuIds: ReadonlySet<string>;

  // Actions
  loadWorkUnits: (params?: { status?: string; type?: string; page?: number }) => Promise<void>;
  /**
   * E2-5（2026-09 页面重设计，承接批次 B-3）：追加式翻页——拉下一页拼接到现有列表尾部
   * （按 id 去重：SSE created 插头部会让后续页行与前页重叠），page 随响应前进。
   * 在途/已到底（workunits.length >= total）时 no-op；统计口径不变（total = pagination.total）。
   */
  loadMoreWorkUnits: () => Promise<void>;
  /**
   * #318：SSE 负载驱动行更新（对齐批 3 模式，替代 eventTick 整页重拉）。
   * M4 修订：列表只做「存量行就地直替 / 移出过滤就移除」两种确定操作；created 与
   * 未知行的 status_changed 可能改变当前查询成员（分页下无法判定页内归属），一律
   * 不本地插入，交 invalidateListPage 失效重拉当前查询页，total/allTotal 由服务端
   * 响应校准（±1 近似已移除）。detail slice 不受影响：全量 SSE 快照就地 upsert
   * （整页详情与抽屉同一份 detailById，M4 验收）。
   */
  applyWorkunitEvent: (wu: WorkUnit, opts: { insertIfMissing: boolean }) => void;
  /** #538（ADR 2026-09-15 决策 5）：workunit:removed 删行分支——按 id 即时移除（删除是
   *  确定事实，不再本地维护 total/allTotal 计数；计数由 invalidateListPage 的服务端重拉
   *  校准）；已打开的 detail slice 置 notFound 友好态（整页详情即时反映清理）；
   *  未知行也触发失效重拉（被删 WU 可能在未加载页，total 需服务端校准）；空 id no-op */
  removeWorkunit: (id: string) => void;
  createWorkUnit: (data: { scope: string; type?: string }) => Promise<WorkUnit>;
  setStatusFilter: (status: string | null) => void;
  setTypeFilter: (type: string | null) => void;
  /** #405：切换未归属过滤（重置到第 1 页并重拉；on 时顺带同步徽标计数） */
  setUnattributedOnly: (on: boolean) => void;
  /** 批次 D-2 项4：设置标题搜索词（重置到第 1 页并重拉；null/空白 = 清除搜索） */
  setSearchQuery: (q: string | null) => void;
  /** #405：轻量拉取未归属总数徽标（limit=1 只取 pagination.total，best-effort 失败留旧值） */
  loadUnattributedCount: () => Promise<void>;
  /** 轻量拉取全量总数徽标（无任何过滤，limit=1 只取 pagination.total，best-effort 失败留旧值） */
  loadAllCount: () => Promise<void>;
  /** #549：WU 详情 REST 打底（drawer 打开/换 id 即拉，不做 TTL 门禁）；404 → notFound 友好态，
   *  其他错误 → error 文案（errorMessage 正本，服务端 error.message 优先） */
  loadWorkUnitDetail: (id: string) => Promise<void>;
  /** 详情抽屉订阅：引用计数归零后进入有界非活跃 LRU。 */
  subscribeDetail: (id: string) => () => void;
  /** #549：created 事件路由驱动——新行 id 进 fresh 集（per-id 2s 自清） */
  markWuFresh: (id: string) => void;
  /** #557：列表页挂载/卸载登记录在屏信号 */
  setListOnScreen: (on: boolean) => void;
  /** 测试重置：detail/fresh 切片 + fresh tracker 计时器（防跨测悬挂） */
  __resetForTests: () => void;
}

const detailGates = new Map<string, FetchGate>();
function detailGateOf(id: string): FetchGate {
  let gate = detailGates.get(id);
  if (!gate) {
    gate = createFetchGate();
    detailGates.set(id, gate);
  }
  return gate;
}

const detailLifecycle = new KeyedCacheLifecycle({
  maxInactive: WORKUNIT_DETAIL_CACHE_LIMIT,
  inactiveMs: WORKUNIT_DETAIL_INACTIVE_MS,
  onEvict: (id) => {
    detailGates.get(id)?.nextSeq();
    detailGates.delete(id);
    useWorkUnitStore.setState(st => {
      const detailById = { ...st.detailById };
      delete detailById[id];
      return { detailById };
    });
  },
});

export const WORKUNIT_DETAIL_CACHE_STATS = () => detailLifecycle.stats();

// M4：列表失效簿记（模块级，store 私有）：单定时器 trailing 合并；single-flight 保证同一时刻
// 至多一轮重刷在途，期间新失效挂 pending，在途结束后补一轮（事件风暴下请求数与轮数解耦）。
let listInvalidateTimer: ReturnType<typeof setTimeout> | null = null;
let listInvalidateInflight = false;
let listInvalidatePending = false;

function runListInvalidate(): void {
  if (listInvalidateInflight) {
    listInvalidatePending = true;
    return;
  }
  listInvalidateInflight = true;
  void (async () => {
    try {
      const store = useWorkUnitStore.getState();
      if (!store.listOnScreen) return; // 不在屏整体跳过：进页挂载 effect 自带全量首拉
      await Promise.all([
        store.refreshCurrentQuery(),
        store.loadAllCount(),
        store.loadUnattributedCount(),
      ]);
    } finally {
      listInvalidateInflight = false;
      if (listInvalidatePending) {
        listInvalidatePending = false;
        runListInvalidate();
      }
    }
  })();
}

export const useWorkUnitStore = create<WorkUnitState>((set, get) => ({
  workunits: [],
  total: 0,
  page: 1,
  limit: 20,
  statusFilter: null,
  typeFilter: null,
  unattributedOnly: false,
  unattributedTotal: null,
  allTotal: null,
  searchQuery: null,
  loading: false,
  error: null,
  detailById: {},
  listOnScreen: false,
  freshWuIds: new Set(),

  loadWorkUnits: async (params) => {
    set({ loading: true, error: null });
    try {
      const { statusFilter, typeFilter, unattributedOnly, searchQuery, page, limit } = get();
      const { data } = await workunitApi.list({
        status: params?.status ?? statusFilter ?? undefined,
        type: params?.type ?? typeFilter ?? undefined,
        // #405：未归属过滤走服务端（#428 attributed 参数）
        attributed: unattributedOnly ? false : undefined,
        // 批次 D-2 项4：标题搜索走服务端 q 参数
        q: searchQuery ?? undefined,
        page: params?.page ?? page,
        limit,
      });
      // 契约分页壳 PaginatedBody（{ data, pagination } 必填），无第二形态
      const result = data;
      set({
        workunits: result.data,
        total: result.pagination.total,
        page: result.pagination.page,
        // #405：仅无 status/type/q 过滤时本次 total 才是未归属总数，可同步徽标；
        // 交集过滤下 total 是交集计数，不能覆盖徽标（徽标由 loadUnattributedCount 维护）
        ...(unattributedOnly && !(params?.status ?? statusFilter) && !(params?.type ?? typeFilter) && !searchQuery
          ? { unattributedTotal: result.pagination.total } : {}),
        // 全量总数徽标：仅无任何过滤时本次 total 才是全量，可同步 allTotal；
        // 过滤态下 total 是过滤计数，「总数」chip 不得随之变脸（过滤态由 loadAllCount 补齐）
        ...(!unattributedOnly && !(params?.status ?? statusFilter) && !(params?.type ?? typeFilter) && !searchQuery
          ? { allTotal: result.pagination.total } : {}),
        loading: false,
      });
    } catch (e) {
      set({ error: (e instanceof Error ? e.message : undefined) ?? 'Failed to load workunits', loading: false });
    }
  },

  loadMoreWorkUnits: async () => {
    const { workunits, total, page, loading } = get();
    if (loading || workunits.length >= total) return;
    set({ loading: true, error: null });
    try {
      const { statusFilter, typeFilter, unattributedOnly, searchQuery, limit } = get();
      const { data } = await workunitApi.list({
        status: statusFilter ?? undefined,
        type: typeFilter ?? undefined,
        attributed: unattributedOnly ? false : undefined,
        q: searchQuery ?? undefined,
        page: page + 1,
        limit,
      });
      const result = data;
      const incoming = result.data;
      // SSE created 插头部会让下一页与前页行重叠——按 id 去重再拼接
      const seen = new Set(get().workunits.map(w => w.id));
      set({
        workunits: [...get().workunits, ...incoming.filter(w => !seen.has(w.id))],
        total: result.pagination.total,
        page: result.pagination.page,
        loading: false,
      });
    } catch (e) {
      set({ error: (e instanceof Error ? e.message : undefined) ?? 'Failed to load workunits', loading: false });
    }
  },

  applyWorkunitEvent: (wu, { insertIfMissing }) => {
    const { workunits, statusFilter, typeFilter, unattributedOnly, searchQuery, detailById } = get();
    const matches = (statusFilter === null || wu.status === statusFilter)
      && (typeFilter === null || wu.type === typeFilter)
      // #405：未归属过滤态下 SSE 增量不把已归属行混入（服务端口径的本地镜像判定）
      && (!unattributedOnly || isUnattributedWu(wu))
      // 批次 D-2 项4：搜索态下 SSE 增量不匹配 q 就不插入（scope 子串，大小写不敏感，与服务端同口径）
      && (!searchQuery || wu.scope.toLowerCase().includes(searchQuery.toLowerCase()));
    // #549：detail slice 就地 upsert——已打开（有快照条目）才直替；未打开过的 WU 事件 no-op。
    // M4：整页详情与抽屉同消费这份全量 SSE 快照，此分支与列表失效解耦、不受其影响。
    const detail = detailById[wu.id];
    const nextDetailById = detail ? { ...detailById, [wu.id]: { ...detail, wu } } : detailById;
    const idx = workunits.findIndex(w => w.id === wu.id);
    if (idx >= 0) {
      if (!matches) {
        // 过滤态下移出当前列表：就地移除（即时反馈），计数不本地近似——失效重拉由服务端校准
        set({ workunits: workunits.filter(w => w.id !== wu.id), detailById: nextDetailById });
        get().invalidateListPage();
        return;
      }
      const next = [...workunits];
      // ADR D2 回退：旧形状负载（无 claimable）直替时保留行原值，不丢「被阻塞」徽标
      next[idx] = { ...wu, claimable: wu.claimable ?? workunits[idx].claimable };
      set({ workunits: next, detailById: nextDetailById });
      return;
    }
    // M4：未知行不本地插入（insertIfMissing 保留在签名内以兼容 gateWriter 冻结契约，语义不再使用）——
    // created / 新进过滤集的 status_changed 都可能改变当前查询成员，分页下无法判定页内归属，
    // 统一失效重拉当前查询页，由服务端查询校准成员与计数。
    set({ detailById: nextDetailById });
    get().invalidateListPage();
  },

  removeWorkunit: (id) => {
    if (!id) return;
    const { workunits, detailById } = get();
    const detail = detailById[id];
    const known = workunits.some(w => w.id === id);
    // 已打开的 detail 置 notFound：整页详情即时反映清理，不再等 REST 404
    const nextDetail = detail ? { ...detailById, [id]: { wu: null, notFound: true, error: null } } : detailById;
    if (known) {
      set({ workunits: workunits.filter(w => w.id !== id), detailById: nextDetail });
    } else if (detail) {
      set({ detailById: nextDetail });
    }
    // 未知行也可能来自未加载页：删除同样改变 total/徽标，按失效重拉契约交服务端校准。
    get().invalidateListPage();
  },

  invalidateListPage: () => {
    if (listInvalidateTimer) clearTimeout(listInvalidateTimer);
    listInvalidateTimer = setTimeout(() => {
      listInvalidateTimer = null;
      runListInvalidate();
    }, WU_LIST_INVALIDATE_DEBOUNCE_MS);
  },

  refreshCurrentQuery: async () => {
    const { page, limit, statusFilter, typeFilter, unattributedOnly, searchQuery } = get();
    const coveredPages = Math.max(1, page);
    const windowSize = coveredPages * limit;
    set({ loading: true, error: null });
    try {
      const query = {
        status: statusFilter ?? undefined,
        type: typeFilter ?? undefined,
        attributed: unattributedOnly ? false : undefined,
        q: searchQuery ?? undefined,
      };
      let rows: WorkUnit[];
      let total: number;
      if (windowSize <= WU_LIST_API_LIMIT_MAX) {
        const { data } = await workunitApi.list({ ...query, page: 1, limit: windowSize });
        rows = data.data;
        total = data.pagination.total;
      } else {
        // 服务端 limit 上限 100：已加载窗口超过上限时按 100 分块拉全再拼接，
        // 不能把 limit 截到 100（否则后续已翻页行被静默丢弃、page 被错误折算）。
        const chunkPages = Math.ceil(windowSize / WU_LIST_API_LIMIT_MAX);
        const responses = await Promise.all(Array.from({ length: chunkPages }, (_, index) =>
          workunitApi.list({ ...query, page: index + 1, limit: WU_LIST_API_LIMIT_MAX })));
        const seen = new Set<string>();
        rows = [];
        total = 0;
        for (const { data } of responses) {
          total = data.pagination.total;
          for (const wu of data.data) {
            if (seen.has(wu.id)) continue;
            seen.add(wu.id);
            rows.push(wu);
          }
        }
        rows = rows.slice(0, windowSize);
      }
      const loadedPages = Math.max(1, Math.ceil(rows.length / limit));
      set({
        workunits: rows,
        total,
        page: Math.min(coveredPages, loadedPages),
        // 无 status/type/q 过滤时本次 total 即全量，顺带同步徽标（过滤态由 loadAllCount 校准）
        ...(!unattributedOnly && !statusFilter && !typeFilter && !searchQuery
          ? { allTotal: total } : {}),
        // 纯未归属过滤时本次 total 即未归属总数，顺带同步徽标（组合过滤态由 loadUnattributedCount 校准）
        ...(unattributedOnly && !statusFilter && !typeFilter && !searchQuery
          ? { unattributedTotal: total } : {}),
        loading: false,
      });
    } catch (e) {
      set({ error: (e instanceof Error ? e.message : undefined) ?? 'Failed to load workunits', loading: false });
    }
  },

  createWorkUnit: async (data) => {
    const { data: env } = await workunitApi.create(data);
    // Refresh list
    await get().loadWorkUnits();
    return env.data;
  },

  setStatusFilter: (status) => {
    set({ statusFilter: status, page: 1 });
    get().loadWorkUnits({ status: status ?? undefined, page: 1 });
  },

  setTypeFilter: (type) => {
    set({ typeFilter: type, page: 1 });
    get().loadWorkUnits({ type: type ?? undefined, page: 1 });
  },

  setUnattributedOnly: (on) => {
    set({ unattributedOnly: on, page: 1 });
    get().loadWorkUnits({ page: 1 });
  },

  setSearchQuery: (q) => {
    const normalized = q && q.trim() ? q.trim() : null;
    if (normalized === get().searchQuery) return; // 词未变不重拉（防抖尾抖/重复提交）
    set({ searchQuery: normalized, page: 1 });
    get().loadWorkUnits({ page: 1 });
  },

  loadUnattributedCount: async () => {
    try {
      const { data } = await workunitApi.list({ attributed: false, page: 1, limit: 1 });
      set({ unattributedTotal: data.pagination.total });
    } catch {
      // best-effort：徽标留旧值（null = 不显示数字），下次加载/重连自愈
    }
  },

  loadAllCount: async () => {
    try {
      const { data } = await workunitApi.list({ page: 1, limit: 1 });
      set({ allTotal: data.pagination.total });
    } catch {
      // best-effort：徽标留旧值（null = chip 回退显示过滤态 total），下次加载/重连自愈
    }
  },

  loadWorkUnitDetail: async (id) => {
    detailLifecycle.touch(id);
    const incarnation = detailLifecycle.incarnation(id);
    const gate = detailGateOf(id);
    const seq = gate.nextSeq();
    const isCurrent = () => gate.isLatest(seq) && detailLifecycle.incarnation(id) === incarnation;
    try {
      const { data: env } = await workunitApi.get(id);
      if (!isCurrent()) return;
      set({ detailById: { ...get().detailById, [id]: { wu: env.data, notFound: false, error: null } } });
    } catch (e) {
      if (!isCurrent()) return;
      // #241 口径：404 = 悬空 WU 单列友好态（无 error 文案）；其余错误走 errorMessage 正本
      const notFound = axios.isAxiosError(e) && e.response?.status === 404;
      set({
        detailById: {
          ...get().detailById,
          [id]: { wu: null, notFound, error: notFound ? null : errorMessage(e) },
        },
      });
    }
  },

  subscribeDetail: (id) => detailLifecycle.acquire(id),

  markWuFresh: (id) => {
    freshTracker.mark(id);
  },

  setListOnScreen: (on) => {
    set({ listOnScreen: on });
  },

  __resetForTests: () => {
    detailLifecycle.dispose();
    detailGates.clear();
    freshTracker.dispose();
    if (listInvalidateTimer) clearTimeout(listInvalidateTimer);
    listInvalidateTimer = null;
    listInvalidateInflight = false;
    listInvalidatePending = false;
    set({ detailById: {}, freshWuIds: new Set() });
  },
}));

// #549：fresh 高亮计时唯一一份（utils/freshIds 共享件，与频道消息侧同机制）——
// 模块级单例：集合快照回写 store，页面只读 freshWuIds。回调惰性求值，模块初始化后才被触发
const freshTracker = createFreshIdTracker(ids => {
  useWorkUnitStore.setState({ freshWuIds: ids });
});
