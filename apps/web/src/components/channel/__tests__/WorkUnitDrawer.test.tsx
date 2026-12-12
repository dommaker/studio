// WorkUnitDrawer — 右抽屉 smoke test：WU 详情（真实 token 事件 + 全局开销红线）/ REQ 全链路
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';

const { mockWuGet, mockListTokenEvents, mockListExecSteps, mockReviewPassed, mockReviewRejected, mockGetChain, mockGetOverhead, mockStreamChunks, mockResume, mockClose, mockChannelGet, mockGetAgentSummary, mockGetAgentInstance, mockListAllAgents, mockOnEvent, mockListAgents, mockTranscriptGet } = vi.hoisted(() => ({
  mockWuGet: vi.fn(),
  mockListTokenEvents: vi.fn(),
  mockListExecSteps: vi.fn(),
  mockReviewPassed: vi.fn(),
  mockReviewRejected: vi.fn(),
  mockGetChain: vi.fn(),
  mockGetOverhead: vi.fn(),
  mockStreamChunks: vi.fn(),
  mockResume: vi.fn(),
  mockClose: vi.fn(),
  mockChannelGet: vi.fn(),
  mockGetAgentSummary: vi.fn(),
  mockGetAgentInstance: vi.fn(),
  mockListAllAgents: vi.fn(),
  mockOnEvent: vi.fn(),
  // E2-1：ReviewHint 挪入抽屉（频道成员判断）
  mockListAgents: vi.fn(),
  // E2-2：会话原文折叠节（TranscriptViewer）
  mockTranscriptGet: vi.fn(),
}));

vi.mock('../../../api/workunit', async () => {
  const actual = await vi.importActual('../../../api/workunit');
  return {
    ...actual,
    workunitApi: {
      // envelope 在 mock 边界构造（{ data: { data: 负载 } }，与真实 wire 同形）；各 mock 只提供负载
      get: (id: string) => mockWuGet(id).then((wu: unknown) => ({ data: { data: wu } })),
      listTokenEvents: mockListTokenEvents,
      listExecutionStepEvents: mockListExecSteps,
      reviewPassed: (id: string, ...rest: unknown[]) => mockReviewPassed(id, ...rest).then((wu: unknown) => ({ data: { data: wu } })),
      reviewRejected: (id: string, ...rest: unknown[]) => mockReviewRejected(id, ...rest).then((wu: unknown) => ({ data: { data: wu } })),
      resume: (id: string) => mockResume(id).then((wu: unknown) => ({ data: { data: wu } })),
      close: (id: string) => mockClose(id).then((wu: unknown) => ({ data: { data: wu } })),
    },
  };
});

vi.mock('../../../api/requirements', () => ({
  requirementApi: { getChain: mockGetChain },
}));

// #545：gateWriter 的 channelWorkStore 双写落点在模块级测试单点覆盖；本文件 stub 掉该 store，
// 防真实 markSuggestionsDirty 防抖定时器跨测悬挂（API 透传仍走真实 gateWriter）。
// #549：workunitStore 用真实实现——drawer 已是 detail slice 订阅者，SSE 事件经挂载的
// useWorkUnitStoreSync（真实 hook）路由进 store，契约即集成断言
vi.mock('../../../stores/channelWorkStore', () => ({
  useChannelWorkStore: { getState: () => ({ applyWorkunitSnapshot: vi.fn(), markSuggestionsDirty: vi.fn() }) },
}));

vi.mock('../../../api/monitoring', () => ({
  monitoringApi: {
    getOverhead: mockGetOverhead,
    // #290（清单 #24）：负责人解析（AssigneeLabel → useAssigneeDisplay）
    getAgentSummary: mockGetAgentSummary,
    getAgentInstance: mockGetAgentInstance,
  },
}));

// #275（#251 断点2）：WU 抽屉「#频道名」回频道入口——频道名取自 channelApi.get
vi.mock('../../../api/channel', async () => {
  const actual = await vi.importActual('../../../api/channel');
  return {
    ...actual,
    channelApi: {
      ...(actual as { channelApi: object }).channelApi,
      get: mockChannelGet,
      listAllAgents: mockListAllAgents,
      // E2-1：ReviewHint 频道成员（抽屉自取数）
      listAgents: mockListAgents,
      // #346：rosterStore.ensureFresh 会拉 channelApi.list——必须 stub 掉，
      // 否则真实 axios 请求跨测悬挂落地，把 TTL 锚点打进下一测（store 化前无此调用）
      list: vi.fn().mockRejectedValue(new Error('not mocked here')),
    },
  };
});

// E2-2：TranscriptViewer 会话原文（默认折叠不请求，展开才拉）
vi.mock('../../../api/transcript', () => ({
  transcriptsApi: { get: mockTranscriptGet },
}));

// SSE context — 抽屉直接订阅 workunit.status_changed / workunit.tokens（决策 8），用例手工驱动事件；
// onReconnect 置空（#318 后内嵌 ExecutionSteps 经此注册重连对齐）
vi.mock('../../../api/sseHooks', () => ({
  useSseContext: () => ({ onEvent: mockOnEvent, onReconnect: () => () => {} }),
}));

// Layer B 步内流式 hook — 由用例控制返回的实时 chunk
vi.mock('../../../hooks/useWorkUnitStreamEvents', () => ({
  useWorkUnitStreamEvents: () => mockStreamChunks(),
}));

import { WorkUnitDrawer } from '../WorkUnitDrawer';
import type { DrawerState, DrawerTodoNav } from '../WorkUnitDrawer';
import { useRosterStore } from '../../../stores/rosterStore';
import { useRequirementChainStore } from '../../../stores/requirementChainStore';
import { useWorkUnitStore } from '../../../stores/workunitStore';
import { useWorkUnitStoreSync } from '../../../hooks/useWorkUnitStoreSync';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

// 决策 8：SSE 事件捕获（mockOnEvent 注册的回调，用例手工驱动）。
// #318 起内嵌 ExecutionSteps 也经 onEvent 订阅 → 多订阅者广播，不再是单一 handler 覆盖
let sseHandlers: Array<(msg: { event_type: string; data?: unknown }) => void> = [];
const sseHandler = (msg: { event_type: string; data?: unknown }) => sseHandlers.forEach(h => h(msg));

const WU = {
  id: 'WU-1017',
  parentId: null,
  dependsOn: '',
  type: 'dev',
  scope: '方向稿 A/B 原型页搭建',
  assigneeId: 'coder-1',
  status: 'active',
  failureType: null,
  retryCount: 1,
  timeoutAt: null,
  channelId: 'ch-1',
  reqId: 'REQ-0042',
  metadata: JSON.stringify({ stepCount: 7 }),
  createdAt: '2026-07-19T09:00:00Z',
  updatedAt: '2026-07-19T10:00:00Z',
  claimedAt: '2026-07-19T09:01:00Z',
  completedAt: null,
};

const TOKEN_EVENTS = [
  // 本 WU 两条（一条 CLI 未回报 usage），一条其他 WU 应被过滤，一条坏行应被跳过
  { payload: JSON.stringify({ workUnitId: 'WU-1017', injectedTokens: 2000, executionTokens: 8000, totalTokens: 10000 }), createdAt: '2026-07-19T09:30:00Z' },
  { payload: JSON.stringify({ workUnitId: 'WU-1017', injectedTokens: 1000, executionTokens: null, totalTokens: 1000 }), createdAt: '2026-07-19T10:30:00Z' },
  { payload: JSON.stringify({ workUnitId: 'WU-9999', injectedTokens: 999, executionTokens: 1, totalTokens: 1000 }), createdAt: '2026-07-19T10:00:00Z' },
  { payload: '{broken', createdAt: '2026-07-19T10:01:00Z' },
];

const OVERHEAD = {
  windowDays: 30,
  executions: 12,
  workUnits: 8,
  avgInjectedTokens: 1800,
  injectedBudget: 2000,
  injectedBudgetUsedPct: 90,
  avgExecutionTokens: 9000,
  executionCoveragePct: 75,
  avgOverheadRatio: 0.2,
  overheadBudget: 1.2,
  extractionTokens: 500,
  source: 'events' as const,
  timestamp: '2026-07-20T00:00:00Z',
};

const CHAIN = {
  requirement: {
    id: 'REQ-0042', seq: 42, title: '主界面视觉方向稿', status: 'in-progress' as const,
    createdAt: '2026-07-18T15:00:00Z', createdBy: '张弛', docs: ['docs/plans/x.md'],
  },
  workunits: [
    { id: 'WU-1017', title: '方向稿 A/B 原型页搭建', status: 'active', assigneeId: 'coder-1' },
    { id: 'WU-1015', title: 'REQ chips 条落地', status: 'done', assigneeId: 'coder-1' },
  ],
};

// #549：真实 sync hook 挂载（App 级形状镜像）——SSE status_changed/created/removed 路由进
// workunitStore，drawer 测试保持「发事件 → 断言 UI」的集成口径
function WorkUnitSyncBridge() {
  useWorkUnitStoreSync();
  return null;
}

const renderDrawer = (drawer: DrawerState, extra: { onClose?: () => void; onOpenWu?: (id: string) => void; onOpenReq?: (id: string) => void; todoNav?: DrawerTodoNav } = {}) =>
  render(
    <MemoryRouter initialEntries={['/']}>
      <WorkUnitSyncBridge />
      <Routes>
        <Route
          path="/"
          element={
            <WorkUnitDrawer
              drawer={drawer}
              onClose={extra.onClose ?? vi.fn()}
              onOpenWu={extra.onOpenWu ?? vi.fn()}
              onOpenReq={extra.onOpenReq ?? vi.fn()}
              {...(extra.todoNav ? { todoNav: extra.todoNav } : {})}
            />
          }
        />
        {/* #275 断点2 断言落点：抽屉内点频道链接跳频道页（页面级跳转走 react-router） */}
        <Route path="/channels/:id" element={<div>频道页</div>} />
        {/* E2-1：ReviewHint「去设置」改链 /agents（E8-3） */}
        <Route path="/agents" element={<div>Agent 页</div>} />
        {/* D-2 项2：抽屉内「↗ 详情页」深链落点 */}
        <Route path="/workunits/:id" element={<div>WU 详情页</div>} />
      </Routes>
    </MemoryRouter>,
  );

describe('WorkUnitDrawer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // #412：REQ 链路读 requirementChainStore（模块级 TTL 簿记），每测重置避免缓存跨测串味
    useRequirementChainStore.getState().__resetForTests();
    // #346：负责人解析面读 rosterStore（模块级单例），每测重置避免 TTL 缓存跨测串味
    useRosterStore.setState({
      profiles: [], agents: [], channels: [],
      loading: false, error: null, forbidden: false,
      loadedAt: null, channelsLoadedOnce: false, agentsLoadedOnce: false,
      inflight: null, lastToken: null,
    });
    // #549：drawer 读真实 workunitStore detail slice（模块级单例），每测重置防快照跨测串味
    useWorkUnitStore.getState().__resetForTests();
    useWorkUnitStore.setState({
      workunits: [], total: 0, page: 1, limit: 20,
      statusFilter: null, typeFilter: null,
      unattributedOnly: false, unattributedTotal: null, allTotal: null,
      searchQuery: null, loading: false, error: null,
    });
    sseHandlers = [];
    mockOnEvent.mockImplementation((h: (msg: { event_type: string; data?: unknown }) => void) => {
      sseHandlers.push(h);
      return () => { sseHandlers = sseHandlers.filter(x => x !== h); };
    });
    mockWuGet.mockResolvedValue(WU);
    mockListTokenEvents.mockResolvedValue({ data: { events: TOKEN_EVENTS, total: TOKEN_EVENTS.length } });
    mockListExecSteps.mockResolvedValue({ data: { events: [], total: 0 } });
    mockReviewPassed.mockResolvedValue({ ...WU, status: 'done' });
    mockReviewRejected.mockResolvedValue({ ...WU, status: 'active' });
    mockResume.mockResolvedValue({ ...WU, status: 'active' });
    mockClose.mockResolvedValue({ ...WU, status: 'closed' });
    mockGetOverhead.mockResolvedValue({ data: { data: OVERHEAD } });
    mockGetChain.mockResolvedValue({ data: { data: CHAIN } });
    mockStreamChunks.mockReturnValue([]);
    mockChannelGet.mockResolvedValue({ data: { data: { id: 'ch-1', name: '研发', type: 'dev' } } });
    // #290（清单 #24）：负责人解析默认「查无」——摘要空、profile 列表空
    // （实例档案点查段 2026-09-10 已删除，getAgentInstance mock 仅作绑定占位，正常不应被调用）
    mockGetAgentSummary.mockResolvedValue({
      data: { data: { agents: [], summary: { total: 0, idle: 0, active: 0, error: 0, terminated: 0 } } },
    });
    mockGetAgentInstance.mockRejectedValue(new Error('404'));
    mockListAllAgents.mockResolvedValue({ data: { data: [] } });
    // E2-1：默认频道有成员（ReviewHint 不渲染，保持既有 in_review 用例语义）；特定用例覆盖为空
    mockListAgents.mockResolvedValue({ data: { data: [{ id: 'p-coder', name: 'Coder', description: null }] } });
    // E2-2：会话原文默认一条
    mockTranscriptGet.mockResolvedValue({
      data: { data: { entries: [{ step: 1, action: 'run', rawOutput: 'raw 输出内容', createdAt: '2026-07-19T09:35:00Z' }], total: 1 } },
    });
  });

  it('renders nothing when drawer is null', () => {
    const { container } = renderDrawer(null);
    expect(container.firstChild).toBeNull();
  });

  // #395（spec §4.6）：<768 抽屉全屏化的左上返回（≥768 由 CSS 隐藏，DOM 常驻）；点击 = 关抽屉
  it('头部「← 返回」按钮：渲染且点击调 onClose', async () => {
    const onClose = vi.fn();
    renderDrawer({ kind: 'wu', id: 'WU-1017' }, { onClose });
    const back = screen.getByRole('button', { name: '返回' });
    expect(back.className).toContain('mc-drawer-back');
    fireEvent.click(back);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 批次 F-2：Escape 关闭抽屉
  it('Escape 调 onClose 关闭抽屉', () => {
    const onClose = vi.fn();
    renderDrawer({ kind: 'wu', id: 'WU-1017' }, { onClose });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Escape 事件源在弹层（.modal-overlay）内时让弹层自管，不关抽屉', () => {
    const onClose = vi.fn();
    renderDrawer({ kind: 'wu', id: 'WU-1017' }, { onClose });
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    const inner = document.createElement('button');
    overlay.appendChild(inner);
    document.body.appendChild(overlay);
    try {
      fireEvent.keyDown(inner, { key: 'Escape' });
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      overlay.remove();
    }
  });

  it('shows WorkUnit detail with status, owner, REQ link and step count', async () => {
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    await waitFor(() => expect(screen.getByText('方向稿 A/B 原型页搭建')).toBeTruthy());
    expect(screen.getAllByText('进行中').length).toBeGreaterThan(0); // #182：状态 chip 与速览节各出现一次
    expect(screen.getByText('@coder-1')).toBeTruthy();
    expect(screen.getByText('REQ-0042 ›')).toBeTruthy();
    expect(screen.getByText('7')).toBeTruthy(); // stepCount
  });

  // #290（清单 #24）：负责人行三级解析口径（与 WU 详情页同一 hook）
  it('#290 负责人解析到角色名：显示 @角色名 并链到 /agents/:roleId', async () => {
    mockGetAgentSummary.mockResolvedValue({
      data: { data: {
        agents: [{ id: 'coder-1', roleId: 'role-coder', name: 'Coder', status: 'idle', currentWorkUnitId: null, startedAt: '2026-07-19T08:00:00Z' }],
        summary: { total: 1, idle: 1, active: 0, error: 0, terminated: 0 },
      } },
    });
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    const link = await screen.findByText('@Coder');
    expect(link.closest('a')?.getAttribute('href')).toBe('/agents/role-coder');
    expect(screen.queryByText('@coder-1')).toBeNull();
  });

  it('#290 负责人带 assigneeRoleId 认领快照：实例离线（摘要未命中）仍解析为角色名，不发实例档案点查', async () => {
    // 2026-09-10：离线实例档案点查段已删除（被回收实例点查必 404）；认领快照接管该场景
    mockWuGet.mockResolvedValue({ ...WU, assigneeRoleId: 'role-coder' });
    mockListAllAgents.mockResolvedValue({ data: { data: [{ id: 'role-coder', name: 'Coder' }] } });
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    const link = await screen.findByText('@Coder');
    expect(link.closest('a')?.getAttribute('href')).toBe('/agents/role-coder');
    expect(mockGetAgentInstance).not.toHaveBeenCalled();
  });

  it('#290 负责人查无对应角色：回退短 UUID 且不可点（解析全程无实例档案点查）', async () => {
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    const chip = await screen.findByText('@coder-1'); // 'coder-1' 截 8 位仍为其本身
    // 等异步解析落定后再断言零点查（旧版②段必发 getAgentInstance，404 防回归）
    await act(async () => { await new Promise(r => setTimeout(r, 50)); });
    expect(mockGetAgentInstance).not.toHaveBeenCalled();
    expect(chip.closest('a')).toBeNull();
  });

  it('aggregates only this WorkUnit token events and marks unavailable CLI usage', async () => {
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    await waitFor(() => expect(screen.getByText('2 次执行', { exact: false })).toBeTruthy());
    // 注入合计 3.0k（2000+1000；WU-9999 被过滤）
    expect(screen.getByText('3.0k')).toBeTruthy();
    // 合计 11.0k（10000+1000）
    expect(screen.getByText('11.0k')).toBeTruthy();
    expect(screen.getByText(/1 次 CLI 未回报 usage/)).toBeTruthy();
  });

  it('shows global overhead redline from monitoring API', async () => {
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    await waitFor(() => expect(screen.getByText(/封装开销 0\.20x/)).toBeTruthy());
    expect(screen.getByText(/红线 1\.2x/)).toBeTruthy();
    expect(screen.getByText(/预算 2\.0k/)).toBeTruthy();
  });

  it('honestly reports insufficient overhead data instead of fabricating', async () => {
    mockGetOverhead.mockResolvedValue({ data: { data: { ...OVERHEAD, source: 'insufficient-data' } } });
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    await waitFor(() => expect(screen.getByText('窗口内度量数据不足')).toBeTruthy());
    expect(screen.queryByText(/封装开销 0\.20x/)).toBeNull();
  });

  it('shows empty token note when no events for this WorkUnit', async () => {
    mockListTokenEvents.mockResolvedValue({ data: { events: [], total: 0 } });
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    await waitFor(() => expect(screen.getByText('窗口内无 token 度量事件')).toBeTruthy());
  });

  it('REQ chain renders workunit nodes and forwards click to onOpenWu', async () => {
    const onOpenWu = vi.fn();
    renderDrawer({ kind: 'req', id: 'REQ-0042' }, { onOpenWu });
    await waitFor(() => expect(screen.getByText('主界面视觉方向稿')).toBeTruthy());
    expect(screen.getByText('REQ-0042 全链路')).toBeTruthy();
    expect(screen.getByText('任务链路（2）')).toBeTruthy();
    fireEvent.click(screen.getByText('WU-1015').closest('button')!);
    expect(onOpenWu).toHaveBeenCalledWith('WU-1015');
  });

  it('WU detail REQ link forwards to onOpenReq', async () => {
    const onOpenReq = vi.fn();
    renderDrawer({ kind: 'wu', id: 'WU-1017' }, { onOpenReq });
    await waitFor(() => expect(screen.getByText('REQ-0042 ›')).toBeTruthy());
    fireEvent.click(screen.getByText('REQ-0042 ›'));
    expect(onOpenReq).toHaveBeenCalledWith('REQ-0042');
  });

  // #275（#251 断点2）：WU 抽屉补「#频道名」回频道入口——反向链路（WU→频道）在抽屉侧补齐
  it('#275：WU 有 channelId → 显示「#频道名」回频道链接，点击页面级跳频道页', async () => {
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    const link = await screen.findByRole('button', { name: '#研发' });
    expect(mockChannelGet).toHaveBeenCalledWith('ch-1');
    fireEvent.click(link);
    await screen.findByText('频道页');
  });

  it('#275：频道名拉取失败 → 退回 channelId 截短显示（链接仍可跳）', async () => {
    mockChannelGet.mockRejectedValue(new Error('404'));
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    const link = await screen.findByRole('button', { name: /#ch-1/ });
    fireEvent.click(link);
    await screen.findByText('频道页');
  });

  it('#275：WU 无 channelId → 不渲染频道链接', async () => {
    mockWuGet.mockResolvedValue({ ...WU, channelId: null });
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    await waitFor(() => expect(screen.getByText('方向稿 A/B 原型页搭建')).toBeTruthy());
    expect(screen.queryByText('所属频道')).toBeNull();
    expect(mockChannelGet).not.toHaveBeenCalled();
  });

  it('close button invokes onClose', async () => {
    const onClose = vi.fn();
    renderDrawer({ kind: 'wu', id: 'WU-1017' }, { onClose });
    fireEvent.click(screen.getByLabelText('关闭抽屉'));
    expect(onClose).toHaveBeenCalled();
  });

  // ── D-2（批次 ui-interaction-polish 第一轮）：抽屉内「↗ 详情页」深链 + 「下一个待办」串办导航 ──

  it('D-2 项2：WU 详情有「↗ 详情页」深链入口，点击页面级跳 /workunits/:id', async () => {
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    const link = await screen.findByRole('button', { name: '打开完整详情页' });
    fireEvent.click(link);
    await screen.findByText('WU 详情页');
  });

  it('D-2 项3：todoNav.next 存在 → 导航条「下一个 → 标题」，点击回调 onOpenNext(wuId)', async () => {
    const onOpenNext = vi.fn();
    renderDrawer(
      { kind: 'wu', id: 'WU-1017' },
      { todoNav: { next: { wuId: 'WU-1015', label: '下一个待办单' }, onOpenNext } },
    );
    const btn = await screen.findByRole('button', { name: /下一个 → 下一个待办单/ });
    fireEvent.click(btn);
    expect(onOpenNext).toHaveBeenCalledWith('WU-1015');
  });

  it('D-2 项3：todoNav.next=null → 收口文案「待办都处理完了」；不传 todoNav → 无导航条', async () => {
    renderDrawer(
      { kind: 'wu', id: 'WU-1017' },
      { todoNav: { next: null, onOpenNext: vi.fn() } },
    );
    expect(await screen.findByText(/待办都处理完了/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /下一个 →/ })).toBeNull();
  });

  it('D-2 项3：REQ 链路视图不渲染串办导航条（仅 WU 详情态）', async () => {
    renderDrawer(
      { kind: 'req', id: 'REQ-0042' },
      { todoNav: { next: { wuId: 'WU-1015', label: 'x' }, onOpenNext: vi.fn() } },
    );
    await screen.findByText('主界面视觉方向稿');
    expect(screen.queryByRole('button', { name: /下一个 →/ })).toBeNull();
  });

  it('执行过程区块：渲染步事件（思考/工具/skill/用量），按步号升序', async () => {
    mockListExecSteps.mockResolvedValue({
      data: {
        events: [
          // 乱序 + 一条其他 WU + 一条坏行：解析应过滤并排序
          { payload: JSON.stringify({ workUnitId: 'WU-1017', executionId: 'e1', step: 2, action: 'complete', thinking: [], toolCalls: [{ tool: 'Bash', summary: 'pnpm test' }], skills: [], usage: { inputTokens: 100, outputTokens: 50 }, at: '2026-07-19T10:05:00Z' }), createdAt: '2026-07-19T10:05:00Z' },
          { payload: JSON.stringify({ workUnitId: 'WU-9999', executionId: 'e9', step: 1, thinking: ['别的 WU'], toolCalls: [], skills: [], at: '2026-07-19T09:05:00Z' }), createdAt: '2026-07-19T09:05:00Z' },
          { payload: '{broken', createdAt: '2026-07-19T09:06:00Z' },
          { payload: JSON.stringify({ workUnitId: 'WU-1017', executionId: 'e1', step: 1, action: 'progress', thinking: ['先看现有实现'], toolCalls: [{ tool: 'Read', summary: '/a/workunit.service.ts' }], skills: ['tdd-implement'], usage: { inputTokens: 2000, outputTokens: 500 }, at: '2026-07-19T09:35:00Z' }), createdAt: '2026-07-19T09:35:00Z' },
        ],
        total: 4,
      },
    });
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    await waitFor(() => expect(screen.getByText('思考：先看现有实现')).toBeTruthy());
    expect(screen.getByText(/Read\s+\/a\/workunit\.service\.ts/)).toBeTruthy();
    expect(screen.getByText(/Bash\s+pnpm test/)).toBeTruthy();
    expect(screen.getByText('skills：tdd-implement')).toBeTruthy();
    expect(screen.getByText(/2\.5k tok/)).toBeTruthy();
    expect(screen.queryByText(/别的 WU/)).toBeNull();
    // 步号升序：#1 在 #2 前
    const step1 = screen.getByText('#1 · progress');
    const step2 = screen.getByText('#2 · complete');
    expect(step1.compareDocumentPosition(step2) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('执行过程区块：无事件时显示诚实空态', async () => {
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    await waitFor(() => expect(screen.getByText(/暂无执行过程记录/)).toBeTruthy());
  });

  it('证据台账：legacy WU（无 attestations）显示未介入说明，无确认按钮', async () => {
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    await waitFor(() => expect(screen.getByText('证据台账')).toBeTruthy());
    expect(screen.getByText(/证据模型未介入/)).toBeTruthy();
    expect(screen.queryByText(/人工验收确认/)).toBeNull();
  });

  it('交付子状态与 merge receipt 进入抽屉主状态旁徽标和证据台账', async () => {
    mockWuGet.mockResolvedValue({
      ...WU,
      status: 'in_review',
      metadata: JSON.stringify({
        stepCount: 7,
        mergeReceipt: {
          id: 'merge-1', merged: true, mergeCommit: 'abc123def', targetBranch: 'main',
          verification: { status: 'unavailable', ran: [] },
        },
      }),
    });
    renderDrawer({ kind: 'wu', id: 'WU-1017' });

    expect(await screen.findByText('无目标验证命令，待人工确认')).toBeTruthy();
    expect(screen.getAllByText('待验收').length).toBeGreaterThan(0);
    expect(screen.getByText('Merge commit')).toBeTruthy();
    expect(screen.getByText('abc123def')).toBeTruthy();
    expect(screen.getByText('目标分支')).toBeTruthy();
    expect(screen.getByText('main')).toBeTruthy();
    expect(screen.getByText('目标验证')).toBeTruthy();
    expect(screen.getByText('unavailable')).toBeTruthy();
  });

  it('证据台账：done 缺 l3 → 三层留痕 + 人工确认按钮（点击调 reviewPassed）', async () => {
    mockWuGet.mockResolvedValue({
      ...WU,
      status: 'done',
      completedAt: '2026-07-19T11:00:00Z',
      metadata: JSON.stringify({
      attestations: {
      l1: { verdict: 'approved', by: 'verify', at: '2026-07-19T10:50:00Z', kind: 'verify' },
      l2: { verdict: 'approved', by: '76d96d35-c35e', at: '2026-07-19T10:55:00Z', kind: 'agent-review', summary: '实现正确' },
      },
      }),
    });
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    await waitFor(() => expect(screen.getByText(/评审结论：实现正确/)).toBeTruthy());
    expect(screen.getByText(/agent-review · 76d96d3/)).toBeTruthy();
    const btn = screen.getByText('人工验收确认');
    fireEvent.click(btn);
    await waitFor(() => expect(mockReviewPassed).toHaveBeenCalledWith('WU-1017', undefined, undefined, undefined));
  });

  it('证据台账：in_review → 审查闸门「通过」按钮（硬门语义）', async () => {
    mockWuGet.mockResolvedValue({ ...WU, status: 'in_review' });
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    await waitFor(() => expect(screen.getByText('通过验收')).toBeTruthy());
    fireEvent.click(screen.getByText('通过验收'));
    await waitFor(() => expect(mockReviewPassed).toHaveBeenCalledWith('WU-1017', undefined, undefined, undefined));
  });

  it('analysis 单（#106 M7；#463 结构化表单）：通过走共享确认弹窗——预填清单人改后 confirm 载荷随 reviewPassed 回传', async () => {
    mockWuGet.mockResolvedValue({
      ...WU,
      type: 'analysis',
      status: 'in_review',
      metadata: JSON.stringify({
      analysisDestination: '三仓特性联动上线',
      analysisFog: ['存储选型用哪个？'],
      }),
    });
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    await waitFor(() => expect(screen.getByText('通过验收')).toBeTruthy());
    fireEvent.click(screen.getByText('通过验收'));

    expect((await screen.findByLabelText('目标') as HTMLInputElement).value).toBe('三仓特性联动上线');
    expect((screen.getByLabelText('待决问题 1') as HTMLInputElement).value).toBe('存储选型用哪个？');
    expect(mockReviewPassed).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('待决问题 1'), { target: { value: '存储选型（改）？' } });
    fireEvent.click(screen.getByText('确认开图'));
    await waitFor(() => expect(mockReviewPassed).toHaveBeenCalledWith('WU-1017', undefined, undefined, {
      kind: 'analysis',
      destination: '三仓特性联动上线',
      fog: ['存储选型（改）？'],
      tasks: [],
    }));
  });

  it('#284：in_review → 拒绝入口（带原因弹窗，调 reviewRejected），与列表行行为一致', async () => {
    mockWuGet.mockResolvedValue({ ...WU, status: 'in_review' });
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    fireEvent.click(await screen.findByText('拒绝'));
    fireEvent.change(screen.getByPlaceholderText(/拒绝原因/), { target: { value: '结论不完整，返工' } });
    fireEvent.click(screen.getByText('确认拒绝'));
    await waitFor(() => expect(mockReviewRejected).toHaveBeenCalledWith('WU-1017', '结论不完整，返工'));
  });

  it('#284（决策 #250 D6）：autoApprove「打开即弹」——analysis in_review 抽屉自动弹确认弹窗，无需点通过', async () => {
    mockWuGet.mockResolvedValue({
      ...WU,
      type: 'analysis',
      status: 'in_review',
      metadata: JSON.stringify({ analysisDestination: '三仓特性联动上线', analysisFog: ['存储选型用哪个？'] }),
    });
    renderDrawer({ kind: 'wu', id: 'WU-1017', autoApprove: true });
    // #463 起结构化预填（buildAnalysisConfirmPrefill 吸收原 buildMapOpeningPrefill）
    expect((await screen.findByLabelText('目标') as HTMLInputElement).value).toBe('三仓特性联动上线');
    expect((screen.getByLabelText('待决问题 1') as HTMLInputElement).value).toBe('存储选型用哪个？');
    expect(mockReviewPassed).not.toHaveBeenCalled();
  });

  it('#284：autoApprove 但 WU 非 analysis/非 in_review → 不自动弹窗（仅打开抽屉）', async () => {
    mockWuGet.mockResolvedValue({ ...WU, status: 'in_review' }); // type=dev
    renderDrawer({ kind: 'wu', id: 'WU-1017', autoApprove: true });
    await waitFor(() => expect(screen.getByText('通过验收')).toBeTruthy());
    expect(screen.queryByLabelText('目标')).toBeNull();
  });

  it('Layer B 实时区块：渲染执行中 chunk（思考/工具/result），step-start 不渲染', async () => {
    mockStreamChunks.mockReturnValue([
      { workUnitId: 'WU-1017', executionId: 'e1', step: 8, kind: 'step-start', at: 't0' },
      { workUnitId: 'WU-1017', executionId: 'e1', step: 8, kind: 'thinking', text: '先看现有实现', at: 't1' },
      { workUnitId: 'WU-1017', executionId: 'e1', step: 8, kind: 'tool', tool: 'Read', summary: '/a/workunit.service.ts', at: 't2' },
      { workUnitId: 'WU-1017', executionId: 'e1', step: 8, kind: 'result', text: '', at: 't3' },
    ]);
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    await waitFor(() => expect(screen.getByText('第 8 步进行中')).toBeTruthy());
    expect(screen.getByText('实时')).toBeTruthy();
    expect(screen.getByText('思考：先看现有实现')).toBeTruthy();
    expect(screen.getByText(/Read\s+\/a\/workunit\.service\.ts/)).toBeTruthy();
    expect(screen.getByText(/✓ 回合结束/)).toBeTruthy();
    // 实时区存在时不显示「暂无执行过程记录」空态
    expect(screen.queryByText(/暂无执行过程记录/)).toBeNull();
  });

  it('实时区块让位：REST 步级卡片覆盖同 step 后该 step 的实时 chunk 不再展示', async () => {
    mockStreamChunks.mockReturnValue([
      { workUnitId: 'WU-1017', executionId: 'e1', step: 1, kind: 'thinking', text: '已归档的思考', at: 't1' },
      { workUnitId: 'WU-1017', executionId: 'e2', step: 2, kind: 'thinking', text: '进行中的思考', at: 't2' },
    ]);
    mockListExecSteps.mockResolvedValue({
      data: {
        events: [
          { payload: JSON.stringify({ workUnitId: 'WU-1017', executionId: 'e1', step: 1, action: 'progress', thinking: ['已归档的思考'], toolCalls: [], skills: [], at: '2026-07-19T09:35:00Z' }), createdAt: '2026-07-19T09:35:00Z' },
        ],
        total: 1,
      },
    });
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    await waitFor(() => expect(screen.getByText('#1 · progress')).toBeTruthy());
    // step 1 已被 REST 卡片覆盖 → 实时区只剩 step 2
    expect(screen.getByText('第 2 步进行中')).toBeTruthy();
    const archived = screen.getAllByText('思考：已归档的思考');
    expect(archived).toHaveLength(1); // 只有步级卡片里那一份（实时区不重复展示）
    expect(screen.getByText('思考：进行中的思考')).toBeTruthy();
  });

  it('#185（决策 #87 D4）：blocked 卡住型 WU 显示处置组件（继续执行/关闭任务），点继续执行调 resume', async () => {
    mockWuGet.mockResolvedValue({ ...WU, status: 'blocked', metadata: JSON.stringify({ title: '方向稿 A/B 原型页搭建', blockReason: 'stuck: 连续 3 步无进展' }) });
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    const resumeBtn = await screen.findByRole('button', { name: '继续执行' });
    expect(screen.getByRole('button', { name: '关闭任务' })).toBeTruthy();
    fireEvent.click(resumeBtn);
    await waitFor(() => expect(mockResume).toHaveBeenCalledWith('WU-1017'));
  });

  it('#185（决策 #87 D3）：blocked NEED_INPUT 型不显示「继续执行」（维持引导回复），仅「关闭任务」', async () => {
    mockWuGet.mockResolvedValue({
      ...WU,
      status: 'blocked',
      metadata: JSON.stringify({ title: '方向稿', waitingForInput: true, waitingQuestion: '用 OAuth 吗？' }),
      waiting: { waitingForInput: true, waitingQuestion: '用 OAuth 吗？' },
    });
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    await screen.findByRole('button', { name: '关闭任务' });
    expect(screen.queryByRole('button', { name: '继续执行' })).toBeNull();
  });

  // #241：悬空 WU 引用容错——历史清理后消息 footer 可能指向已不存在的 WU
  const axiosError = (status: number) =>
    Object.assign(new Error(`Request failed with status code ${status}`), { isAxiosError: true, response: { status } });

  it('#241：WU 详情 404 → 友好文案 + 原始 id，无裸 404 错误', async () => {
    mockWuGet.mockRejectedValue(axiosError(404));
    renderDrawer({ kind: 'wu', id: '160eeee8-aaaa-bbbb-cccc-dddddddddddd' });
    const note = await screen.findByText(/该任务不存在或已被清理/);
    expect(note.textContent).toContain('160eeee8-aaaa-bbbb-cccc-dddddddddddd');
    expect(screen.queryByText(/加载失败/)).toBeNull();
    expect(screen.queryByText(/status code 404/)).toBeNull();
  });

  it('#241：非 404 错误 → 维持原「加载失败」文案（回归）', async () => {
    mockWuGet.mockRejectedValue(axiosError(500));
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    await waitFor(() => expect(screen.getByText(/加载失败/)).toBeTruthy());
    expect(screen.queryByText(/该任务不存在或已被清理/)).toBeNull();
  });

  // ── 决策 8（2026-08 SSE 负载加深）：抽屉事件化——status_changed/tokens 负载直更，无 eventTick 重拉 ──

  it('决策8：workunit.status_changed 同 id → 负载直接更新详情，不再 REST 重拉', async () => {
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    await waitFor(() => expect(screen.getByText('方向稿 A/B 原型页搭建')).toBeTruthy());
    expect(mockWuGet).toHaveBeenCalledTimes(1); // 仅开抽屉打底一次
    act(() => sseHandler!({
      event_type: 'workunit.status_changed',
      data: { workunit: { ...WU, status: 'done', completedAt: '2026-07-19T11:00:00Z' } },
    }));
    await waitFor(() => expect(screen.getAllByText('完成').length).toBeGreaterThan(0));
    expect(mockWuGet).toHaveBeenCalledTimes(1); // 事件不触发重拉
    expect(mockGetOverhead).toHaveBeenCalledTimes(1); // 全局聚合不随事件重拉
  });

  it('决策8：workunit.status_changed 他 id → 详情不更新', async () => {
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    await waitFor(() => expect(screen.getAllByText('进行中').length).toBeGreaterThan(0));
    act(() => sseHandler!({
      event_type: 'workunit.status_changed',
      data: { workunit: { ...WU, id: 'WU-9999', status: 'done' } },
    }));
    // 仍为 active 展示（「完成」不出现；进行中 chip 保留）
    expect(screen.queryByText('完成')).toBeNull();
    expect(screen.getAllByText('进行中').length).toBeGreaterThan(0);
  });

  it('决策8：workunit.tokens 同 id → 三条 bar 聚合即时累加', async () => {
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    await waitFor(() => expect(screen.getByText('2 次执行', { exact: false })).toBeTruthy());
    act(() => sseHandler!({
      event_type: 'workunit.tokens',
      data: { workUnitId: 'WU-1017', injectedTokens: 1000, executionTokens: 2000, billedTokens: 2000, totalTokens: 3000 },
    }));
    await waitFor(() => expect(screen.getByText('3 次执行', { exact: false })).toBeTruthy());
    expect(screen.getByText('4.0k')).toBeTruthy(); // 注入 3000+1000
    expect(screen.getByText('14.0k')).toBeTruthy(); // 合计 11000+3000
    expect(mockListTokenEvents).toHaveBeenCalledTimes(1); // 历史打底仍只一次
  });

  it('决策8：workunit.tokens 他 id / 缺字段负载 → 聚合保持现有值（防御）', async () => {
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    await waitFor(() => expect(screen.getByText('2 次执行', { exact: false })).toBeTruthy());
    act(() => sseHandler!({
      event_type: 'workunit.tokens',
      data: { workUnitId: 'WU-9999', injectedTokens: 5000, executionTokens: 5000, totalTokens: 10000 },
    }));
    act(() => sseHandler!({
      event_type: 'workunit.tokens',
      data: { workUnitId: 'WU-1017' }, // 缺 injected/execution/total → 不计入
    }));
    expect(screen.getByText('2 次执行', { exact: false })).toBeTruthy();
    expect(screen.getByText('3.0k')).toBeTruthy();
    expect(screen.getByText('11.0k')).toBeTruthy();
  });

  // 批次A 项5：闸门动作失败内联错误行（BlockedActions run() 同模式），不再静默
  it('批次A 项5：审查闸门「通过」失败 → 错误行内联进抽屉（服务端 error.message 优先）', async () => {
    mockWuGet.mockResolvedValue({ ...WU, status: 'in_review' });
    mockReviewPassed.mockRejectedValue(Object.assign(new Error('Request failed with status code 409'), {
      isAxiosError: true,
      response: { status: 409, data: { error: { message: '状态机不允许该迁移' } } },
    }));
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    fireEvent.click(await screen.findByText('通过验收'));
    expect(await screen.findByText('状态机不允许该迁移')).toBeTruthy();
    // 按钮恢复可点（可重试）
    await waitFor(() => expect(screen.getByText('通过验收').closest('button')!.disabled).toBe(false));
  });

  it('批次A 项5：拒绝失败 → 弹窗保持打开 + 错误行进弹窗', async () => {
    mockWuGet.mockResolvedValue({ ...WU, status: 'in_review' });
    mockReviewRejected.mockRejectedValue(new Error('服务端挂了'));
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    fireEvent.click(await screen.findByText('拒绝'));
    fireEvent.click(screen.getByText('确认拒绝'));
    // 错误行同时进闸门区与弹窗（两处同源 gateError）
    expect((await screen.findAllByText('服务端挂了')).length).toBeGreaterThan(0);
    // 弹窗未关（成功才关）
    expect(screen.getByText('拒绝原因')).toBeTruthy();
  });

  // ── E2（2026-09 页面重设计）：抽屉补「会话原文」折叠节 + ReviewHint 挪入闸门动作区上方 ──

  it('E2-2：ExecutionSteps 后挂「会话原文」折叠节——默认折叠不请求，展开拉取并渲染条目', async () => {
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    const toggle = await screen.findByRole('button', { name: /会话原文/ });
    expect(mockTranscriptGet).not.toHaveBeenCalled(); // 默认折叠不请求
    // 位置：在执行过程区块之后
    const exec = await screen.findByText(/暂无执行过程记录/);
    expect(exec.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(toggle);
    await waitFor(() => expect(mockTranscriptGet).toHaveBeenCalledWith('WU-1017', { offset: 0, limit: 20 }));
    expect(await screen.findByText('raw 输出内容')).toBeTruthy();
  });

  it('E2-1：ReviewHint 挪入抽屉——in_review 且频道无成员时出现在闸门按钮上方，「去设置」跳 /agents', async () => {
    mockWuGet.mockResolvedValue({ ...WU, status: 'in_review' });
    mockListAgents.mockResolvedValue({ data: { data: [] } });
    renderDrawer({ kind: 'wu', id: 'WU-1017' });

    const hint = await screen.findByTestId('review-hint');
    expect(mockListAgents).toHaveBeenCalledWith('ch-1');
    // 位置：闸门动作区（通过按钮）上方
    const gate = await screen.findByText('通过验收');
    expect(hint.compareDocumentPosition(gate) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(screen.getByTestId('review-hint-setup'));
    await screen.findByText('Agent 页'); // /agents 路由落点
  });

  it('E2-1：频道有成员 → ReviewHint 不渲染（回归既有 in_review 语义）', async () => {
    mockWuGet.mockResolvedValue({ ...WU, status: 'in_review' });
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    await screen.findByText('通过验收');
    await waitFor(() => expect(mockListAgents).toHaveBeenCalledWith('ch-1'));
    expect(screen.queryByTestId('review-hint')).toBeNull();
  });

  it('E2-1：成员拉取失败 → ReviewHint 不渲染（防「无人可认领」误报）', async () => {
    mockWuGet.mockResolvedValue({ ...WU, status: 'in_review' });
    mockListAgents.mockRejectedValue(new Error('403'));
    renderDrawer({ kind: 'wu', id: 'WU-1017' });
    await screen.findByText('通过验收');
    await waitFor(() => expect(mockListAgents).toHaveBeenCalledWith('ch-1'));
    expect(screen.queryByTestId('review-hint')).toBeNull();
  });
});
