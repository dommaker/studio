// Contract test: workunitStore — MVP-3 Review UI
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock the API module before importing store
vi.mock('../../api/workunit', () => ({
  workunitApi: {
    list: vi.fn().mockResolvedValue({ data: { data: [], pagination: { total: 0, page: 1, limit: 20, totalPages: 0 } } }),
    create: vi.fn().mockResolvedValue({ data: { data: {} } }),
    get: vi.fn(),
  },
}));

import { useWorkUnitStore, WORKUNIT_DETAIL_CACHE_STATS, WU_LIST_INVALIDATE_DEBOUNCE_MS } from '../workunitStore';
import { workunitApi } from '../../api/workunit';

// M4：每个用例前清理失效防抖定时器/在途簿记（模块级，不进 zustand state），防跨用例悬挂触发
beforeEach(() => {
  useWorkUnitStore.getState().__resetForTests();
});

// #545：闸门三动作（reviewPassed/reviewRejected/confirmPending）已从 store 删除——
// 写路径唯一正本为 utils/gateWriter（WuGateActions 直消费），其契约由 gateWriter.test.ts 单点覆盖

// #280：store 从 pagination.total 解析总数（旧版类型把 total 扁平化导致恒 0）
describe('workunitStore loadWorkUnits - pagination.total 解析（#280）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useWorkUnitStore.setState({
      workunits: [],
      total: 0,
      page: 1,
      limit: 20,
      statusFilter: null,
      typeFilter: null,
      loading: false,
      error: null,
    });
  });

  it('从 pagination.total 读取总数（而非顶层 total）', async () => {
    const sample = [
      { id: 'wu-1', scope: 'demo', status: 'pending', metadata: null },
      { id: 'wu-2', scope: 'demo2', status: 'in_review', metadata: null },
      { id: 'wu-3', scope: 'demo3', status: 'active', metadata: null },
    ];
    (workunitApi.list as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      data: {
        data: sample,
        pagination: { total: 3, page: 1, limit: 20, totalPages: 1 },
      },
    });

    const store = useWorkUnitStore.getState();
    await store.loadWorkUnits();

    const state = useWorkUnitStore.getState();
    expect(state.total).toBe(3);
    expect(state.workunits).toHaveLength(3);
    expect(state.page).toBe(1);
  });

  it('缺 pagination 字段时降级为 0（不崩）', async () => {
    (workunitApi.list as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      data: { data: [] },
    });
    const store = useWorkUnitStore.getState();
    await store.loadWorkUnits();
    expect(useWorkUnitStore.getState().total).toBe(0);
  });
});

// #318：SSE 负载驱动行更新——M4 修订：存量行就地直替/移出过滤就移除；created 与未知行
// 不本地猜插入，成员与 total/allTotal 一律由 invalidateListPage 失效重拉的服务端响应校准
// （±1 近似已移除；greenfield-opposition-remediation M4）
describe('workunitStore applyWorkunitEvent — SSE 负载驱动行更新（#318）', () => {
  const row = (id: string, overrides: Record<string, unknown> = {}) =>
    ({ id, scope: `scope-${id}`, type: 'task', status: 'active', metadata: null, ...overrides }) as unknown as import('../../api/workunit').WorkUnit;

  beforeEach(() => {
    vi.clearAllMocks();
    useWorkUnitStore.setState({
      workunits: [],
      total: 0,
      page: 1,
      limit: 20,
      statusFilter: null,
      typeFilter: null,
      loading: false,
      error: null,
    });
  });

  it('status_changed 直替已有行（负载字段全覆盖），total 不变', () => {
    useWorkUnitStore.setState({ workunits: [row('wu-1'), row('wu-2')], total: 2 });
    useWorkUnitStore.getState().applyWorkunitEvent(row('wu-2', { status: 'done', completedAt: '2026-08-24T00:00:00Z' }), { insertIfMissing: false });
    const s = useWorkUnitStore.getState();
    expect(s.workunits).toHaveLength(2);
    expect(s.workunits[1].status).toBe('done');
    expect(s.workunits[1].completedAt).toBe('2026-08-24T00:00:00Z');
    expect(s.total).toBe(2);
  });

  it('旧形状负载（无 claimable）直替时保留行原 claimable（ADR D2 回退）', () => {
    useWorkUnitStore.setState({ workunits: [row('wu-1', { status: 'unassigned', claimable: false })], total: 1 });
    useWorkUnitStore.getState().applyWorkunitEvent(row('wu-1', { status: 'unassigned', scope: '改后' }), { insertIfMissing: false });
    const s = useWorkUnitStore.getState();
    expect(s.workunits[0].scope).toBe('改后');
    expect(s.workunits[0].claimable).toBe(false);
  });

  it('行变更后不符 statusFilter → 就地移除；total 不本地近似（校准交失效重拉）', () => {
    useWorkUnitStore.setState({ statusFilter: 'active', workunits: [row('wu-1'), row('wu-2')], total: 5 });
    useWorkUnitStore.getState().applyWorkunitEvent(row('wu-1', { status: 'done' }), { insertIfMissing: false });
    const s = useWorkUnitStore.getState();
    expect(s.workunits.map(w => w.id)).toEqual(['wu-2']);
    expect(s.total).toBe(5); // M4：本地不动计数——由 invalidateListPage 重拉 pagination.total 校准
  });

  it('created / 未知行 status_changed → 一律不本地插入（M4 不猜插入位置），成员交失效重拉校准', () => {
    useWorkUnitStore.setState({ workunits: [row('wu-1')], total: 1 });
    useWorkUnitStore.getState().applyWorkunitEvent(row('wu-9'), { insertIfMissing: false });
    expect(useWorkUnitStore.getState().workunits).toHaveLength(1);
    expect(useWorkUnitStore.getState().total).toBe(1);
    useWorkUnitStore.getState().applyWorkunitEvent(row('wu-2'), { insertIfMissing: true });
    const s = useWorkUnitStore.getState();
    expect(s.workunits.map(w => w.id)).toEqual(['wu-1']); // created 也不再插头部
    expect(s.total).toBe(1);
  });

  it('created 不符 statusFilter / typeFilter 同样不插入（成员由失效重拉校准）', () => {
    useWorkUnitStore.setState({ statusFilter: 'active', workunits: [], total: 0 });
    useWorkUnitStore.getState().applyWorkunitEvent(row('wu-1', { status: 'pending' }), { insertIfMissing: true });
    expect(useWorkUnitStore.getState().workunits).toHaveLength(0);
    expect(useWorkUnitStore.getState().total).toBe(0);
    useWorkUnitStore.setState({ statusFilter: null, typeFilter: 'review' });
    useWorkUnitStore.getState().applyWorkunitEvent(row('wu-2', { status: 'active' }), { insertIfMissing: true });
    expect(useWorkUnitStore.getState().workunits).toHaveLength(0);
  });
});

// #538（ADR 2026-09-15 决策 5）：workunit:removed 删行分支——GC/TTL 删除不再悬挂到重连 refetch
describe('workunitStore removeWorkunit — workunit:removed 删行（#538）', () => {
  const row = (id: string, overrides: Record<string, unknown> = {}) =>
    ({ id, scope: `scope-${id}`, type: 'task', status: 'active', metadata: null, ...overrides }) as unknown as import('../../api/workunit').WorkUnit;

  beforeEach(() => {
    vi.clearAllMocks();
    useWorkUnitStore.setState({
      workunits: [row('wu-1'), row('wu-2')],
      total: 2,
      allTotal: 10,
      page: 1,
      limit: 20,
      statusFilter: null,
      typeFilter: null,
      loading: false,
      error: null,
    });
  });

  it('已知行：即时移除（删除是确定事实）；计数不动，徽标由失效重拉校准', () => {
    useWorkUnitStore.getState().removeWorkunit('wu-1');
    const s = useWorkUnitStore.getState();
    expect(s.workunits.map(w => w.id)).toEqual(['wu-2']);
    expect(s.total).toBe(2); // M4：不再本地 -1 近似
    expect(s.allTotal).toBe(10);
  });

  it('已打开的 detail 置 notFound 友好态（M4：整页详情即时反映清理）', () => {
    useWorkUnitStore.setState({
      detailById: { 'wu-1': { wu: row('wu-1'), notFound: false, error: null } },
    });
    useWorkUnitStore.getState().removeWorkunit('wu-1');
    const d = useWorkUnitStore.getState().detailById['wu-1'];
    expect(d.wu).toBeNull();
    expect(d.notFound).toBe(true);
    expect(d.error).toBeNull();
  });

  it('未知行也失效重拉：被删 WU 位于未加载页时由服务端响应校准 total/allTotal', async () => {
    useWorkUnitStore.setState({ listOnScreen: true, total: 5 });
    (workunitApi.list as unknown as ReturnType<typeof vi.fn>).mockImplementation(({ limit }: { limit: number }) =>
      limit === 1
        ? Promise.resolve({ data: { data: [], pagination: { total: 9, page: 1, limit: 1, totalPages: 9 } } })
        : Promise.resolve({
            data: { data: [row('wu-1')], pagination: { total: 1, page: 1, limit: 20, totalPages: 1 } },
          }));
    vi.useFakeTimers();
    try {
      useWorkUnitStore.getState().removeWorkunit('wu-404');
      // 防抖 window 内不发请求，到期后恰重拉一轮
      expect(workunitApi.list).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(WU_LIST_INVALIDATE_DEBOUNCE_MS);
      expect(workunitApi.list).toHaveBeenCalledWith(expect.objectContaining({ page: 1, limit: 20 }));
      const s = useWorkUnitStore.getState();
      expect(s.workunits.map(w => w.id)).toEqual(['wu-1']);
      expect(s.total).toBe(1);
      expect(s.allTotal).toBe(9);
    } finally {
      vi.useRealTimers();
    }
  });

  it('空 id：no-op（不失效重拉）', async () => {
    useWorkUnitStore.setState({ listOnScreen: true });
    vi.useFakeTimers();
    try {
      useWorkUnitStore.getState().removeWorkunit('');
      await vi.advanceTimersByTimeAsync(WU_LIST_INVALIDATE_DEBOUNCE_MS);
      expect(workunitApi.list).not.toHaveBeenCalled();
      const s = useWorkUnitStore.getState();
      expect(s.workunits).toHaveLength(2);
      expect(s.total).toBe(2);
      expect(s.allTotal).toBe(10);
    } finally {
      vi.useRealTimers();
    }
  });
});

// E2-5（承接批次 B-3）：追加式翻页——loadMoreWorkUnits 拉下一页拼接尾部（按 id 去重），page 随响应前进
describe('workunitStore loadMoreWorkUnits — 追加式分页（E2-5）', () => {
  const row = (id: string, overrides: Record<string, unknown> = {}) =>
    ({ id, scope: `scope-${id}`, type: 'task', status: 'active', metadata: null, ...overrides }) as unknown as import('../../api/workunit').WorkUnit;

  beforeEach(() => {
    vi.clearAllMocks();
    useWorkUnitStore.setState({
      workunits: [row('wu-1'), row('wu-2')],
      total: 5,
      page: 1,
      limit: 2,
      statusFilter: null,
      typeFilter: null,
      unattributedOnly: false,
      unattributedTotal: null,
      loading: false,
      error: null,
    });
  });

  it('拉下一页追加拼接（不去重时含 SSE 插头部重叠行 → 按 id 去重），page/total 随响应前进', async () => {
    (workunitApi.list as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      data: {
        // wu-2 重叠（SSE created 插头部顶位导致），应被去重
        data: [row('wu-2'), row('wu-3'), row('wu-4')],
        pagination: { total: 5, page: 2, limit: 2, totalPages: 3 },
      },
    });

    await useWorkUnitStore.getState().loadMoreWorkUnits();

    const s = useWorkUnitStore.getState();
    expect(workunitApi.list).toHaveBeenCalledWith(expect.objectContaining({ page: 2, limit: 2 }));
    expect(s.workunits.map(w => w.id)).toEqual(['wu-1', 'wu-2', 'wu-3', 'wu-4']);
    expect(s.page).toBe(2);
    expect(s.total).toBe(5);
    expect(s.loading).toBe(false);
  });

  it('携带当前过滤维度（statusFilter / unattributedOnly）请求下一页', async () => {
    useWorkUnitStore.setState({ statusFilter: 'active', unattributedOnly: true });
    (workunitApi.list as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      data: { data: [row('wu-3')], pagination: { total: 5, page: 2, limit: 2, totalPages: 3 } },
    });

    await useWorkUnitStore.getState().loadMoreWorkUnits();

    expect(workunitApi.list).toHaveBeenCalledWith(expect.objectContaining({ status: 'active', attributed: false, page: 2 }));
  });

  it('已到底（workunits.length >= total）或在途 → no-op 不发请求', async () => {
    useWorkUnitStore.setState({ workunits: [row('wu-1'), row('wu-2')], total: 2 });
    await useWorkUnitStore.getState().loadMoreWorkUnits();
    expect(workunitApi.list).not.toHaveBeenCalled();

    useWorkUnitStore.setState({ total: 5, loading: true });
    await useWorkUnitStore.getState().loadMoreWorkUnits();
    expect(workunitApi.list).not.toHaveBeenCalled();
  });

  it('请求失败 → error 置位、loading 复位、原列表不动', async () => {
    (workunitApi.list as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('network down'));

    await useWorkUnitStore.getState().loadMoreWorkUnits();

    const s = useWorkUnitStore.getState();
    expect(s.error).toBe('network down');
    expect(s.loading).toBe(false);
    expect(s.workunits.map(w => w.id)).toEqual(['wu-1', 'wu-2']);
    expect(s.page).toBe(1);
  });
});
// #405：未归属过滤（消费 #428 attributed=false 服务端过滤）——
// 请求带参、徽标计数取服务端 total（非当前页近似）、SSE 增量不混入不符行
describe('workunitStore 未归属过滤（#405）', () => {
  const row = (id: string, overrides: Record<string, unknown> = {}) =>
    ({ id, scope: `scope-${id}`, type: 'task', status: 'active', metadata: null, ...overrides }) as unknown as import('../../api/workunit').WorkUnit;

  beforeEach(() => {
    vi.clearAllMocks();
    useWorkUnitStore.setState({
      workunits: [],
      total: 0,
      page: 1,
      limit: 20,
      statusFilter: null,
      typeFilter: null,
      unattributedOnly: false,
      unattributedTotal: null,
      loading: false,
      error: null,
    });
  });

  it('setUnattributedOnly(true)：请求带 attributed=false，徽标计数取 pagination.total（服务端口径）', async () => {
    (workunitApi.list as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      data: {
        data: [row('wu-o1')],
        pagination: { total: 42, page: 1, limit: 20, totalPages: 3 },
      },
    });

    await useWorkUnitStore.getState().setUnattributedOnly(true);

    expect(workunitApi.list).toHaveBeenCalledWith(expect.objectContaining({ attributed: false }));
    const s = useWorkUnitStore.getState();
    expect(s.unattributedOnly).toBe(true);
    expect(s.unattributedTotal).toBe(42); // 服务端 total，非当前页条数 1
  });

  it('setUnattributedOnly(false)：取消过滤，请求不带 attributed，恢复原列表行为', async () => {
    useWorkUnitStore.setState({ unattributedOnly: true });

    await useWorkUnitStore.getState().setUnattributedOnly(false);

    expect(workunitApi.list).toHaveBeenCalledWith(expect.objectContaining({ attributed: undefined }));
    expect(useWorkUnitStore.getState().unattributedOnly).toBe(false);
  });

  it('loadUnattributedCount：limit=1 轻量查询取服务端 total 作徽标', async () => {
    (workunitApi.list as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      data: { data: [row('wu-x')], pagination: { total: 42, page: 1, limit: 1, totalPages: 42 } },
    });

    await useWorkUnitStore.getState().loadUnattributedCount();

    expect(workunitApi.list).toHaveBeenCalledWith(expect.objectContaining({ attributed: false, limit: 1 }));
    expect(useWorkUnitStore.getState().unattributedTotal).toBe(42);
  });

  it('unattributedOnly 时 SSE created：不本地插入（未归属判定归服务端失效重拉校准）', () => {
    useWorkUnitStore.setState({ unattributedOnly: true, workunits: [], total: 0 });

    useWorkUnitStore.getState().applyWorkunitEvent(row('wu-a', { reqId: 'REQ-1' }), { insertIfMissing: true });
    useWorkUnitStore.getState().applyWorkunitEvent(row('wu-b', { task: { title: 't', pmoId: 'PMO-1', fogId: null } }), { insertIfMissing: true });
    useWorkUnitStore.getState().applyWorkunitEvent(row('wu-d'), { insertIfMissing: true });
    expect(useWorkUnitStore.getState().workunits).toHaveLength(0);
    expect(useWorkUnitStore.getState().total).toBe(0);
  });

  it('unattributedOnly 时行变更后获得归属 → 就地移除；total 不本地近似', () => {
    useWorkUnitStore.setState({ unattributedOnly: true, workunits: [row('wu-1')], total: 5 });

    useWorkUnitStore.getState().applyWorkunitEvent(row('wu-1', { reqId: 'REQ-9' }), { insertIfMissing: false });

    const s = useWorkUnitStore.getState();
    expect(s.workunits).toHaveLength(0);
    expect(s.total).toBe(5); // 校准交失效重拉
  });

  it('unattributedOnly 与 statusFilter 组合：未知行不插入（交集判定归服务端）', () => {
    useWorkUnitStore.setState({ unattributedOnly: true, statusFilter: 'active', workunits: [], total: 0 });

    useWorkUnitStore.getState().applyWorkunitEvent(row('wu-1', { status: 'done' }), { insertIfMissing: true });
    expect(useWorkUnitStore.getState().workunits).toHaveLength(0);

    useWorkUnitStore.getState().applyWorkunitEvent(row('wu-2', { status: 'active' }), { insertIfMissing: true });
    expect(useWorkUnitStore.getState().workunits).toHaveLength(0);
  });

  it('组合过滤下徽标不被交集计数污染（code-review 回归：徽标 = 未归属总数，非 未归属∩状态）', async () => {
    // 先开未归属过滤：徽标 = 服务端总数 42
    (workunitApi.list as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      data: { data: [row('wu-o1')], pagination: { total: 42, page: 1, limit: 20, totalPages: 3 } },
    });
    await useWorkUnitStore.getState().setUnattributedOnly(true);
    expect(useWorkUnitStore.getState().unattributedTotal).toBe(42);

    // 再叠加状态过滤：交集查询 total=3 不得覆盖徽标
    (workunitApi.list as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      data: { data: [row('wu-o2')], pagination: { total: 3, page: 1, limit: 20, totalPages: 1 } },
    });
    useWorkUnitStore.getState().setStatusFilter('active');
    await new Promise(resolve => setTimeout(resolve, 0)); // 等 loadWorkUnits 落完

    const s = useWorkUnitStore.getState();
    expect(s.unattributedTotal).toBe(42); // 徽标保持未归属总数
    expect(s.total).toBe(3); // 列表计数是交集（各自口径正确）
  });
});

// 批次 D-2 项4：标题搜索 —— q 状态进 loadWorkUnits/loadMoreWorkUnits 参数，
// SSE 增量不匹配 q 就不插入（与 status 过滤同模式）
describe('workunitStore 标题搜索（批次 D-2 项4）', () => {
  const row = (id: string, overrides: Record<string, unknown> = {}) =>
    ({ id, scope: `scope-${id}`, type: 'task', status: 'active', metadata: null, ...overrides }) as unknown as import('../../api/workunit').WorkUnit;

  beforeEach(() => {
    vi.clearAllMocks();
    useWorkUnitStore.setState({
      workunits: [],
      total: 0,
      page: 1,
      limit: 20,
      statusFilter: null,
      typeFilter: null,
      unattributedOnly: false,
      unattributedTotal: null,
      searchQuery: null,
      loading: false,
      error: null,
    });
  });

  it('setSearchQuery：请求带 q 且重置到第 1 页', async () => {
    await useWorkUnitStore.getState().setSearchQuery('登录');

    expect(workunitApi.list).toHaveBeenCalledWith(expect.objectContaining({ q: '登录', page: 1 }));
    expect(useWorkUnitStore.getState().searchQuery).toBe('登录');
  });

  it('setSearchQuery 空白 → null（清除搜索），请求不带 q', async () => {
    useWorkUnitStore.setState({ searchQuery: '登录' });

    await useWorkUnitStore.getState().setSearchQuery('   ');

    expect(workunitApi.list).toHaveBeenCalledWith(expect.objectContaining({ q: undefined }));
    expect(useWorkUnitStore.getState().searchQuery).toBeNull();
  });

  it('词未变 → no-op 不重拉（防抖尾抖/重复提交防护）', async () => {
    useWorkUnitStore.setState({ searchQuery: '登录' });

    await useWorkUnitStore.getState().setSearchQuery('登录');

    expect(workunitApi.list).not.toHaveBeenCalled();
  });

  it('loadMoreWorkUnits 携带当前 q 请求下一页', async () => {
    useWorkUnitStore.setState({ searchQuery: 'login', workunits: [row('wu-1')], total: 5 });
    (workunitApi.list as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      data: { data: [row('wu-2')], pagination: { total: 5, page: 2, limit: 20, totalPages: 1 } },
    });

    await useWorkUnitStore.getState().loadMoreWorkUnits();

    expect(workunitApi.list).toHaveBeenCalledWith(expect.objectContaining({ q: 'login', page: 2 }));
  });

  it('搜索态下 SSE created：不本地插入（q 匹配判定归服务端失效重拉校准）', () => {
    useWorkUnitStore.setState({ searchQuery: 'login', workunits: [], total: 0 });

    useWorkUnitStore.getState().applyWorkunitEvent(row('wu-a', { scope: '实现登录功能' }), { insertIfMissing: true });
    useWorkUnitStore.getState().applyWorkunitEvent(row('wu-b', { scope: 'Fix Login redirect' }), { insertIfMissing: true });
    const s = useWorkUnitStore.getState();
    expect(s.workunits).toHaveLength(0);
    expect(s.total).toBe(0);
  });

  it('搜索态下行 scope 变更后不再匹配 q → 就地移除；total 不本地近似', () => {
    useWorkUnitStore.setState({ searchQuery: '登录', workunits: [row('wu-1', { scope: '登录功能' })], total: 5 });

    useWorkUnitStore.getState().applyWorkunitEvent(row('wu-1', { scope: '登出功能' }), { insertIfMissing: false });

    const s = useWorkUnitStore.getState();
    expect(s.workunits).toHaveLength(0);
    expect(s.total).toBe(5); // 校准交失效重拉
  });

  it('搜索态下未归属徽标不被交集计数污染（同 #405 组合口径）', async () => {
    (workunitApi.list as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      data: { data: [row('wu-o1')], pagination: { total: 42, page: 1, limit: 20, totalPages: 3 } },
    });
    await useWorkUnitStore.getState().setUnattributedOnly(true);
    expect(useWorkUnitStore.getState().unattributedTotal).toBe(42);

    // 叠加搜索：交集查询 total=3 不得覆盖徽标
    (workunitApi.list as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      data: { data: [row('wu-o2')], pagination: { total: 3, page: 1, limit: 20, totalPages: 1 } },
    });
    await useWorkUnitStore.getState().setSearchQuery('登录');

    const s = useWorkUnitStore.getState();
    expect(s.unattributedTotal).toBe(42);
    expect(s.total).toBe(3);
  });
});

// 全量总数徽标 allTotal（「总数」chip 专用）：total 是过滤态计数，切 tab 后不得冒充全量——
// 无过滤 loadWorkUnits 顺带同步；过滤态由 loadAllCount（limit=1）补齐；
// M4：SSE created/removed 不再本地 ±1，徽标由失效重拉的服务端响应统一校准
describe('workunitStore 全量总数徽标 allTotal', () => {
  const row = (id: string, overrides: Record<string, unknown> = {}) =>
    ({ id, scope: `scope-${id}`, type: 'task', status: 'active', metadata: null, ...overrides }) as unknown as import('../../api/workunit').WorkUnit;

  beforeEach(() => {
    vi.clearAllMocks();
    useWorkUnitStore.setState({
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
    });
  });

  it('无过滤 loadWorkUnits 顺带同步 allTotal；带 status 过滤的加载不覆盖 allTotal', async () => {
    (workunitApi.list as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      data: { data: [row('wu-1')], pagination: { total: 47, page: 1, limit: 20, totalPages: 3 } },
    });
    await useWorkUnitStore.getState().loadWorkUnits();
    expect(useWorkUnitStore.getState().allTotal).toBe(47);

    // 切 tab：过滤计数 total=3，allTotal 保持 47（chip 不变脸）
    (workunitApi.list as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      data: { data: [row('wu-2', { status: 'pending' })], pagination: { total: 3, page: 1, limit: 20, totalPages: 1 } },
    });
    useWorkUnitStore.getState().setStatusFilter('pending');
    await new Promise(resolve => setTimeout(resolve, 0));
    const s = useWorkUnitStore.getState();
    expect(s.total).toBe(3);
    expect(s.allTotal).toBe(47);
  });

  it('loadAllCount：limit=1 无过滤轻量查询取服务端 total；失败留旧值', async () => {
    (workunitApi.list as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      data: { data: [row('wu-x')], pagination: { total: 47, page: 1, limit: 1, totalPages: 47 } },
    });
    await useWorkUnitStore.getState().loadAllCount();
    expect(workunitApi.list).toHaveBeenCalledWith({ page: 1, limit: 1 });
    expect(useWorkUnitStore.getState().allTotal).toBe(47);

    (workunitApi.list as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('network down'));
    await useWorkUnitStore.getState().loadAllCount();
    expect(useWorkUnitStore.getState().allTotal).toBe(47); // 留旧值
  });

  it('M4：SSE created 不本地动 allTotal（null 保持 null，有值保持原值）——校准归失效重拉', () => {
    useWorkUnitStore.setState({ statusFilter: 'active', workunits: [row('wu-1')], total: 5, allTotal: 47 });

    useWorkUnitStore.getState().applyWorkunitEvent(row('wu-9', { status: 'pending' }), { insertIfMissing: true });
    useWorkUnitStore.getState().applyWorkunitEvent(row('wu-2'), { insertIfMissing: true });
    useWorkUnitStore.getState().applyWorkunitEvent(row('wu-1', { status: 'done' }), { insertIfMissing: false });
    const s = useWorkUnitStore.getState();
    expect(s.workunits).toHaveLength(0); // wu-1 行已迁移出 active 过滤 → 就地移除；未知行不插入
    expect(s.allTotal).toBe(47); // 不本地 ±1
    expect(s.total).toBe(5);

    useWorkUnitStore.setState({ allTotal: null });
    useWorkUnitStore.getState().applyWorkunitEvent(row('wu-3'), { insertIfMissing: true });
    expect(useWorkUnitStore.getState().allTotal).toBeNull(); // 不凭空造数
  });
});

// M4（greenfield-opposition-remediation）：列表成员失效重拉——SSE created/status_changed/removed
// 可能影响当前查询成员时失效并重拉（trailing 防抖合并事件风暴 + single-flight 收敛在途），
// total/allTotal/unattributedTotal 一律由服务端响应校准（±1 近似已移除）。
describe('workunitStore M4 — 列表成员失效重拉（去抖 / single-flight / 服务端校准）', () => {
  const row = (id: string, overrides: Record<string, unknown> = {}) =>
    ({ id, scope: `scope-${id}`, type: 'task', status: 'active', metadata: null, ...overrides }) as unknown as import('../../api/workunit').WorkUnit;

  beforeEach(() => {
    vi.clearAllMocks();
    useWorkUnitStore.setState({
      workunits: [row('wu-1'), row('wu-2')],
      total: 2,
      allTotal: 2,
      page: 1,
      limit: 20,
      statusFilter: null,
      typeFilter: null,
      unattributedOnly: false,
      unattributedTotal: null,
      searchQuery: null,
      loading: false,
      error: null,
      listOnScreen: true,
    });
  });

  it('事件风暴 → 500ms trailing 防抖合并为一次重刷；成员与计数全由服务端响应校准', async () => {
    (workunitApi.list as unknown as ReturnType<typeof vi.fn>).mockImplementation(({ limit }: { limit: number }) =>
      limit === 1
        ? Promise.resolve({ data: { data: [], pagination: { total: 42, page: 1, limit: 1, totalPages: 42 } } })
        : Promise.resolve({
            data: {
              data: [row('wu-a'), row('wu-b'), row('wu-c'), row('wu-1')],
              pagination: { total: 42, page: 1, limit: 20, totalPages: 3 },
            },
          }));
    vi.useFakeTimers();
    try {
      // 连发：created ×2 + 未知行 status_changed + 存量行迁移 + removed——合并为一轮
      useWorkUnitStore.getState().applyWorkunitEvent(row('wu-a'), { insertIfMissing: true });
      useWorkUnitStore.getState().applyWorkunitEvent(row('wu-b'), { insertIfMissing: true });
      useWorkUnitStore.getState().applyWorkunitEvent(row('wu-c'), { insertIfMissing: false });
      useWorkUnitStore.getState().applyWorkunitEvent(row('wu-1', { status: 'done' }), { insertIfMissing: false });
      useWorkUnitStore.getState().removeWorkunit('wu-2');
      expect(workunitApi.list).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(WU_LIST_INVALIDATE_DEBOUNCE_MS);
      // 一轮 = 当前查询页 + 全量徽标 + 未归属徽标（limit=1 ×2）
      expect(workunitApi.list).toHaveBeenCalledTimes(3);
      expect(workunitApi.list).toHaveBeenCalledWith(expect.objectContaining({ page: 1, limit: 20 }));

      const s = useWorkUnitStore.getState();
      // 服务端口径：新建成员 wu-a/b/c 在列、被删的 wu-2 不在列、total/allTotal/unattributedTotal = 42
      expect(s.workunits.map(w => w.id)).toEqual(['wu-a', 'wu-b', 'wu-c', 'wu-1']);
      expect(s.total).toBe(42);
      expect(s.allTotal).toBe(42);
      expect(s.unattributedTotal).toBe(42);
    } finally {
      vi.useRealTimers();
    }
  });

  it('single-flight：重刷在途时新失效挂 pending，在途结束后恰补一轮', async () => {
    let resolveMain: ((v: unknown) => void) | undefined;
    (workunitApi.list as unknown as ReturnType<typeof vi.fn>).mockImplementation(({ limit }: { limit: number }) =>
      limit === 1
        ? Promise.resolve({ data: { data: [], pagination: { total: 7, page: 1, limit: 1, totalPages: 7 } } })
        : new Promise((r) => { resolveMain = r; }));
    vi.useFakeTimers();
    try {
      useWorkUnitStore.getState().applyWorkunitEvent(row('wu-a'), { insertIfMissing: true });
      await vi.advanceTimersByTimeAsync(WU_LIST_INVALIDATE_DEBOUNCE_MS);
      expect(workunitApi.list).toHaveBeenCalledTimes(3); // 一轮在途（主查询挂起，两个徽标查询已解）

      // 在途期间再来事件：single-flight 挂 pending，不并发起新一轮
      useWorkUnitStore.getState().applyWorkunitEvent(row('wu-b'), { insertIfMissing: true });
      await vi.advanceTimersByTimeAsync(WU_LIST_INVALIDATE_DEBOUNCE_MS);
      expect(workunitApi.list).toHaveBeenCalledTimes(3);

      resolveMain!({
        data: { data: [row('wu-b')], pagination: { total: 7, page: 1, limit: 20, totalPages: 1 } },
      });
      await vi.advanceTimersByTimeAsync(0); // pending 补轮发起（主查询再次挂起）
      expect(workunitApi.list).toHaveBeenCalledTimes(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it('列表页不在屏（listOnScreen=false）→ 失效整体跳过（进页挂载首拉兜底）', async () => {
    useWorkUnitStore.setState({ listOnScreen: false });
    vi.useFakeTimers();
    try {
      useWorkUnitStore.getState().applyWorkunitEvent(row('wu-a'), { insertIfMissing: true });
      useWorkUnitStore.getState().removeWorkunit('wu-1');
      await vi.advanceTimersByTimeAsync(WU_LIST_INVALIDATE_DEBOUNCE_MS);
      expect(workunitApi.list).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('存量行就地直替（无成员变化）→ 不失效重拉', async () => {
    vi.useFakeTimers();
    try {
      useWorkUnitStore.getState().applyWorkunitEvent(row('wu-1', { status: 'in_review' }), { insertIfMissing: false });
      await vi.advanceTimersByTimeAsync(WU_LIST_INVALIDATE_DEBOUNCE_MS);
      expect(useWorkUnitStore.getState().workunits[0].status).toBe('in_review');
      expect(workunitApi.list).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshCurrentQuery 整窗重拉：page>1 时按 page 1 + limit×页数拉取，保住已加载行', async () => {
    useWorkUnitStore.setState({ page: 3, limit: 20, workunits: [], total: 60 });
    const window = Array.from({ length: 55 }, (_, i) => row(`wu-w${i}`));
    (workunitApi.list as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      data: { data: window, pagination: { total: 55, page: 1, limit: 60, totalPages: 1 } },
    });
    await useWorkUnitStore.getState().refreshCurrentQuery();
    expect(workunitApi.list).toHaveBeenCalledWith(expect.objectContaining({ page: 1, limit: 60 }));
    const s = useWorkUnitStore.getState();
    expect(s.workunits).toHaveLength(55);
    expect(s.page).toBe(3); // ceil(55/20) = 3：loadMore 从第 4 页续
    expect(s.total).toBe(55);
  });

  it('refreshCurrentQuery 已加载窗口 >100：按 100 分块拉全，不丢已翻页行、page 按原 limit 折算', async () => {
    const all = Array.from({ length: 130 }, (_, i) => row(`wu-p${i + 1}`));
    useWorkUnitStore.setState({ page: 6, limit: 20, workunits: all.slice(0, 120), total: 130 });
    const list = workunitApi.list as unknown as ReturnType<typeof vi.fn>;
    list.mockImplementation(({ page: p, limit: l }: { page: number; limit: number }) => ({
      data: {
        data: all.slice((p - 1) * l, p * l),
        pagination: { total: 130, page: p, limit: l, totalPages: Math.ceil(130 / l) },
      },
    }));
    await useWorkUnitStore.getState().refreshCurrentQuery();
    const calls = list.mock.calls as Array<[{ page: number; limit: number }]>;
    expect(calls.map(([args]) => ({ page: args.page, limit: args.limit }))).toEqual([
      { page: 1, limit: 100 },
      { page: 2, limit: 100 },
    ]);
    const s = useWorkUnitStore.getState();
    expect(s.workunits).toHaveLength(120);
    expect(s.workunits[0].id).toBe('wu-p1');
    expect(s.workunits[119].id).toBe('wu-p120');
    expect(s.page).toBe(6); // ceil(120/20) = 6：loadMore 从第 7 页续
    expect(s.total).toBe(130);
  });

  it('refreshCurrentQuery 失败 → error 置位、loading 复位，原列表不动（下次失效/进页重试）', async () => {
    (workunitApi.list as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('boom'));
    await useWorkUnitStore.getState().refreshCurrentQuery();
    const s = useWorkUnitStore.getState();
    expect(s.error).toBe('boom');
    expect(s.loading).toBe(false);
    expect(s.workunits.map(w => w.id)).toEqual(['wu-1', 'wu-2']); // 旧数据保留
  });
});


// #549（B5 收口）：detail slice（byId 快照区）——drawer 打开即 REST 打底（不做 TTL 门禁），
// status_changed 经 applyWorkunitEvent 就地 upsert；未打开过的 WU 事件 no-op（ADR 决策 2 口径）。
// M4：整页详情与抽屉同消费这份 detailById（REST 打底 + 全量 SSE 快照一条缝）。
describe('workunitStore detail slice（#549）', () => {
  const row = (id: string, overrides: Record<string, unknown> = {}) =>
    ({ id, scope: `scope-${id}`, type: 'task', status: 'active', metadata: null, ...overrides }) as unknown as import('../../api/workunit').WorkUnit;

  beforeEach(() => {
    vi.clearAllMocks();
    useWorkUnitStore.getState().__resetForTests();
  });

  it('loadWorkUnitDetail：REST 打底落 detailById（wu 快照，error/notFound 复位）', async () => {
    (workunitApi.get as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ data: { data: row('wu-1') } });

    await useWorkUnitStore.getState().loadWorkUnitDetail('wu-1');

    expect(workunitApi.get).toHaveBeenCalledWith('wu-1');
    const d = useWorkUnitStore.getState().detailById['wu-1'];
    expect(d.wu?.id).toBe('wu-1');
    expect(d.error).toBeNull();
    expect(d.notFound).toBe(false);
  });

  it('loadWorkUnitDetail 404 → notFound 友好态（无 error 文案）', async () => {
    (workunitApi.get as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      Object.assign(new Error('Request failed with status code 404'), { isAxiosError: true, response: { status: 404 } }),
    );

    await useWorkUnitStore.getState().loadWorkUnitDetail('wu-gone');

    const d = useWorkUnitStore.getState().detailById['wu-gone'];
    expect(d.notFound).toBe(true);
    expect(d.error).toBeNull();
    expect(d.wu).toBeNull();
  });

  it('loadWorkUnitDetail 非 404 → error 文案（服务端 error.message 优先）', async () => {
    (workunitApi.get as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      Object.assign(new Error('Request failed with status code 500'), {
        isAxiosError: true,
        response: { status: 500, data: { error: { message: '服务端挂了' } } },
      }),
    );

    await useWorkUnitStore.getState().loadWorkUnitDetail('wu-1');

    const d = useWorkUnitStore.getState().detailById['wu-1'];
    expect(d.notFound).toBe(false);
    expect(d.error).toBe('服务端挂了');
  });

  it('applyWorkunitEvent：已打开的 detail 就地 upsert（含 status_changed 与 created）；未打开 no-op', async () => {
    (workunitApi.get as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ data: { data: row('wu-1') } });
    await useWorkUnitStore.getState().loadWorkUnitDetail('wu-1');

    useWorkUnitStore.getState().applyWorkunitEvent(row('wu-1', { status: 'done' }), { insertIfMissing: false });
    expect(useWorkUnitStore.getState().detailById['wu-1'].wu?.status).toBe('done');

    useWorkUnitStore.getState().applyWorkunitEvent(row('wu-2'), { insertIfMissing: true });
    expect(useWorkUnitStore.getState().detailById['wu-2']).toBeUndefined();

    // 未知行 status_changed（insertIfMissing: false）不动 detail
    useWorkUnitStore.getState().applyWorkunitEvent(row('wu-9'), { insertIfMissing: false });
    expect(useWorkUnitStore.getState().detailById['wu-9']).toBeUndefined();
  });
});

// #549：fresh 高亮集合——created 事件路由驱动 markWuFresh，per-id 2s 自清（机制 = utils/freshIds 共享件）
describe('workunitStore fresh 集合（#549）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useWorkUnitStore.getState().__resetForTests();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('markWuFresh → id 进 freshWuIds，2s 后自清', () => {
    useWorkUnitStore.getState().markWuFresh('wu-1');
    expect(useWorkUnitStore.getState().freshWuIds.has('wu-1')).toBe(true);

    vi.advanceTimersByTime(2100);
    expect(useWorkUnitStore.getState().freshWuIds.has('wu-1')).toBe(false);
  });

  it('per-id 语义：后到的 id 不重计先到 id 的计时', () => {
    useWorkUnitStore.getState().markWuFresh('wu-1');
    vi.advanceTimersByTime(1500);
    useWorkUnitStore.getState().markWuFresh('wu-2');
    vi.advanceTimersByTime(600); // wu-1 到 2s
    expect(useWorkUnitStore.getState().freshWuIds.has('wu-1')).toBe(false);
    expect(useWorkUnitStore.getState().freshWuIds.has('wu-2')).toBe(true);
  });
});


// #557：listOnScreen —— 列表页在屏信号（useWorkUnitStoreSync 重连兜底的真实门槛，
// 替代「空列表代理不在屏」：过滤无结果/首拉失败留空时重连照刷）
describe('workunitStore listOnScreen（#557）', () => {
  it('默认 false；setListOnScreen 双向切换', () => {
    useWorkUnitStore.setState({ listOnScreen: false });
    expect(useWorkUnitStore.getState().listOnScreen).toBe(false);

    useWorkUnitStore.getState().setListOnScreen(true);
    expect(useWorkUnitStore.getState().listOnScreen).toBe(true);

    useWorkUnitStore.getState().setListOnScreen(false);
    expect(useWorkUnitStore.getState().listOnScreen).toBe(false);
  });
});

describe('workunitStore — PERF-06 详情生命周期', () => {
  it('自动访问 1000 详情后驻留键和释放定时器有界，可重新加载已淘汰详情', async () => {
    const getMock = vi.mocked(workunitApi.get);
    getMock.mockImplementation((id: string) => Promise.resolve({ data: { data: { id } } }) as never);
    const store = useWorkUnitStore.getState();
    for (let i = 0; i < 1000; i++) {
      const id = `scale-wu-${i}`;
      const release = store.subscribeDetail(id);
      await store.loadWorkUnitDetail(id);
      release();
    }
    expect(WORKUNIT_DETAIL_CACHE_STATS().keys).toBeLessThanOrEqual(64);
    console.info('[PERF-06] 1000 workunit details', WORKUNIT_DETAIL_CACHE_STATS());
    expect(WORKUNIT_DETAIL_CACHE_STATS().timers).toBeLessThanOrEqual(1);
    expect(Object.keys(useWorkUnitStore.getState().detailById).length).toBeLessThanOrEqual(64);
    const release = store.subscribeDetail('scale-wu-0');
    await store.loadWorkUnitDetail('scale-wu-0');
    expect(useWorkUnitStore.getState().detailById['scale-wu-0']?.wu?.id).toBe('scale-wu-0');
    release();
  });

  it('详情成功/失败响应按 incarnation 与请求序守卫', async () => {
    const getMock = vi.mocked(workunitApi.get);
    const store = useWorkUnitStore.getState();
    store.__resetForTests();
    let resolveOld!: (v: unknown) => void;
    getMock.mockImplementationOnce(() => new Promise(r => { resolveOld = r; }) as never);
    const oldRequest = store.loadWorkUnitDetail('wu-aba');
    store.__resetForTests();
    getMock.mockResolvedValueOnce({ data: { data: { id: 'wu-aba', scope: 'new' } } } as never);
    await store.loadWorkUnitDetail('wu-aba');
    resolveOld({ data: { data: { id: 'wu-aba', scope: 'stale' } } });
    await oldRequest;
    expect(useWorkUnitStore.getState().detailById['wu-aba']?.wu?.scope).toBe('new');

    let rejectFirst!: (e: Error) => void;
    let resolveSecond!: (v: unknown) => void;
    getMock
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject; }) as never)
      .mockImplementationOnce(() => new Promise(r => { resolveSecond = r; }) as never);
    const first = store.loadWorkUnitDetail('wu-aba');
    const second = store.loadWorkUnitDetail('wu-aba');
    resolveSecond({ data: { data: { id: 'wu-aba', scope: 'latest' } } });
    await second;
    rejectFirst(new Error('stale failure'));
    await first;
    expect(useWorkUnitStore.getState().detailById['wu-aba']?.wu?.scope).toBe('latest');
    expect(useWorkUnitStore.getState().detailById['wu-aba']?.error).toBeNull();
  });
});
