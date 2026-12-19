// Contract test: WorkUnitDetailPage — /workunits/:id（#396 重构：四站 stepper + 左右分栏 + ExecutionFlow + Token 图表化）
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import React from 'react';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return { ...actual, default: actual };
});

vi.mock('react-router-dom', () => ({
  Link: ({ children, to, ...rest }: { children: React.ReactNode; to: string; [k: string]: unknown }) =>
    React.createElement('a', { href: to, ...rest }, children),
  useParams: () => ({ id: 'wu-1' }),
  useNavigate: () => vi.fn(),
}));

const { mockWuGet, mockReqGet, mockReqGetChain, mockProjectGet, mockChannelList, mockAgentSummary, mockGetAgentInstance, mockListAllAgents, mockResume, mockClose, mockTransitionStatus, mockReviewPassed, mockReviewRejected, mockGetTreeTokens } = vi.hoisted(() => ({
  mockWuGet: vi.fn(),
  mockReqGet: vi.fn(),
  mockReqGetChain: vi.fn(),
  mockProjectGet: vi.fn(),
  mockChannelList: vi.fn(),
  mockAgentSummary: vi.fn(),
  mockGetAgentInstance: vi.fn(),
  mockListAllAgents: vi.fn(),
  mockResume: vi.fn(),
  mockClose: vi.fn(),
  mockTransitionStatus: vi.fn(),
  mockReviewPassed: vi.fn(),
  mockReviewRejected: vi.fn(),
  mockGetTreeTokens: vi.fn(),
}));

vi.mock('../../api/workunit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/workunit')>();
  return {
    ...actual,
    workunitApi: {
      ...actual.workunitApi,
      // envelope 在 mock 边界构造（{ data: { data: 负载 } }，与真实 wire 同形）；各 mock 只提供负载
      get: (id: string) => mockWuGet(id).then((wu: unknown) => ({ data: { data: wu } })),
      listExecutionStepEvents: vi.fn().mockResolvedValue({ data: { events: [], total: 0 } }),
      getMessages: vi.fn().mockResolvedValue({ data: { data: { messages: [] } } }),
      resume: (id: string) => mockResume(id).then((wu: unknown) => ({ data: { data: wu } })),
      close: (id: string) => mockClose(id).then((wu: unknown) => ({ data: { data: wu } })),
      transitionStatus: (id: string, ...rest: unknown[]) => mockTransitionStatus(id, ...rest).then((wu: unknown) => ({ data: { data: wu } })),
      reviewPassed: (id: string, ...rest: unknown[]) => mockReviewPassed(id, ...rest).then((wu: unknown) => ({ data: { data: wu } })),
      reviewRejected: (id: string, ...rest: unknown[]) => mockReviewRejected(id, ...rest).then((wu: unknown) => ({ data: { data: wu } })),
      getTreeTokens: (id: string) => mockGetTreeTokens(id).then((r: unknown) => ({ data: { data: r } })),
    },
  };
});

vi.mock('../../api/requirements', () => ({
  requirementApi: { get: mockReqGet, getChain: mockReqGetChain },
}));

vi.mock('../../api/index', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/index')>();
  return { ...actual, projectApi: { ...actual.projectApi, get: mockProjectGet } };
});

vi.mock('../../api/channel', () => ({
  channelApi: {
    list: mockChannelList,
    // #284：in_review analysis「通过」弹 AnalysisApproveDialog（channelId 非空时拉成员候选）
    get: vi.fn().mockResolvedValue({ data: { data: { id: 'ch-1', members: '[]' } } }),
    listAllAgents: mockListAllAgents,
  },
}));

vi.mock('../../api/monitoring', () => ({
  monitoringApi: { getAgentSummary: mockAgentSummary, getAgentInstance: mockGetAgentInstance },
}));

// SSE context — 测试无 SseProvider，置空（ExecutionFlow 经此订阅步事件/重连）
vi.mock('../../api/sseHooks', () => ({
  useSseContext: () => ({ onEvent: () => () => {}, onReconnect: () => () => {} }),
}));

// #545：gateWriter 的 store 双写落点在模块级测试单点覆盖；本文件 stub 掉 channelWorkStore，
// 防真实 markSuggestionsDirty 防抖定时器跨测悬挂（M4 起 workunitStore 用真实实例——整页详情
// 与抽屉同消费 detailById，页面行为依赖真实 store 的 REST 打底 + SSE 快照语义）；
// workunitStore 的 API 面经上方 workunitApi mock 收口
vi.mock('../../stores/channelWorkStore', () => ({
  useChannelWorkStore: { getState: () => ({ applyWorkunitSnapshot: vi.fn(), markSuggestionsDirty: vi.fn() }) },
}));

// #174: TranscriptViewer 桩（组件自身契约在 __tests__/TranscriptViewer.test.tsx 覆盖）
vi.mock('../../components/workunit/TranscriptViewer', () => ({
  TranscriptViewer: ({ workUnitId }: { workUnitId: string }) =>
    React.createElement('div', { 'data-testid': 'transcript-viewer' }, workUnitId),
}));

import { WorkUnitDetailPage } from '../WorkUnitDetailPage';
import { formatShortTime } from '../../utils/datetime';
import { useRosterStore } from '../../stores/rosterStore';
import { useWorkUnitStore } from '../../stores/workunitStore';

// M2：fixtures 提供 typed 公开读模型分区（task/approval/delivery/analysis/waiting），
// 与 REST/SSE snapshotToData 投影同形；metadata 字段不再承载展示数据。
const baseWu = {
  id: 'wu-1',
  parentId: null,
  type: 'task',
  scope: '实现登录功能',
  assigneeId: 'inst-abcdefgh1234',
  status: 'done',
  failureType: null,
  retryCount: 0,
  timeoutAt: null,
  channelId: 'ch-1',
  reqId: 'REQ-0042',
  metadata: null,
  task: { title: '登录功能开发', pmoId: 'proj-1', fogId: null },
  approval: {
    attestations: {
      l1: { verdict: 'approved', by: 'profile-aaa', at: '2026-07-30T10:00:00Z', kind: 'verify' },
      l2: { verdict: 'approved', by: 'profile-bbb', at: '2026-07-30T11:00:00Z', kind: 'agent-review', summary: 'LGTM' },
      l3: { verdict: 'approved', by: 'human-ccc', at: '2026-07-30T12:00:00Z', kind: 'human-confirm' },
    },
  },
  createdAt: '2026-07-30T09:00:00Z',
  updatedAt: '2026-07-30T12:00:00Z',
  claimedAt: '2026-07-30T09:30:00Z',
  completedAt: '2026-07-30T12:00:00Z',
};

const titledTask = (title: string, over: Record<string, unknown> = {}) => ({ title, pmoId: 'proj-1', fogId: null, ...over });

const treeTokenReport = {
  rootId: 'wu-1',
  rootTotal: 12000,
  budgetRemaining: 8000,
  nodes: [
    { workUnitId: 'wu-1', profileName: 'coder-01', status: 'done', injectedTokens: 5000, executionTokens: 7000, totalTokens: 12000 },
  ],
};

describe('WorkUnitDetailPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // M4：整页详情消费真实 workunitStore detailById（REST 打底 + SSE 快照同一份）——
    // 每测重置 detail/fresh 切片与失效防抖簿记（模块级单例），防跨用例串味
    useWorkUnitStore.getState().__resetForTests();
    // #346：AssigneeLabel 解析面读 rosterStore（模块级单例），每测重置避免 TTL 缓存跨测串味
    useRosterStore.setState({
      profiles: [], agents: [], channels: [],
      loading: false, error: null, forbidden: false,
      loadedAt: null, channelsLoadedOnce: false, agentsLoadedOnce: false,
      inflight: null, lastToken: null,
    });
    mockWuGet.mockResolvedValue(baseWu);
    mockProjectGet.mockResolvedValue({ data: { data: { id: 'proj-1', pmoNumber: 'PM-0007', title: '登录项目' } } });
    mockReqGet.mockResolvedValue({ data: { success: true, data: { id: 'REQ-0042', projectId: 'proj-2' } } });
    mockChannelList.mockResolvedValue({ data: { success: true, data: [{ id: 'ch-1', name: '主频道' }] } });
    mockAgentSummary.mockResolvedValue({
      data: { data: {
        agents: [{ id: 'inst-abcdefgh1234', roleId: 'role-1', name: 'coder-01', status: 'idle', currentWorkUnitId: null, startedAt: '2026-07-30T08:00:00Z' }],
        summary: { total: 1, idle: 1, active: 0, error: 0, terminated: 0 },
      } },
    });
    mockReqGetChain.mockResolvedValue({
      data: { success: true, data: { requirement: { id: 'REQ-0042', seq: 42, title: '登录需求', status: 'in-progress', createdAt: '2026-07-29T09:00:00Z', createdBy: 'manual' }, workunits: [] } },
    });
    mockResume.mockResolvedValue({ ...baseWu, status: 'active' });
    mockClose.mockResolvedValue({ ...baseWu, status: 'closed' });
    mockTransitionStatus.mockResolvedValue({ ...baseWu, status: 'unassigned' });
    mockReviewPassed.mockResolvedValue({ ...baseWu, status: 'done' });
    mockReviewRejected.mockResolvedValue({ ...baseWu, status: 'active' });
    mockGetTreeTokens.mockResolvedValue(treeTokenReport);
    // #290（清单 #24）：负责人解析回退级默认「查无」——实例档案 404、profile 列表空
    mockGetAgentInstance.mockRejectedValue(new Error('404'));
    mockListAllAgents.mockResolvedValue({ data: { data: [] } });
  });

  it('加载态：WU 未返回时显示静态骨架（批次 E-2，替代纯文字「加载中」）', () => {
    mockWuGet.mockReturnValue(new Promise(() => {}));
    const { container } = render(<WorkUnitDetailPage />);
    expect(container.querySelectorAll('.skeleton').length).toBeGreaterThan(0);
    expect(screen.queryByText('加载中...')).toBeNull();
  });

  it('错误态：加载失败显示错误信息 + 重试按钮（批次 E-2）', async () => {
    mockWuGet.mockRejectedValue(new Error('Not Found'));
    render(<WorkUnitDetailPage />);
    expect(await screen.findByText(/加载失败: Not Found/)).toBeDefined();
    expect(screen.getByRole('button', { name: '重试' })).toBeDefined();
  });

  it('M4：整页详情直接应用全量 SSE detailById 快照——status_changed 就地 upsert，不重新 GET', async () => {
    render(<WorkUnitDetailPage />);
    await screen.findByText('登录功能开发');
    expect(mockWuGet).toHaveBeenCalledTimes(1);

    // SSE 全量快照落地 detailById（路由在 App 级 useWorkUnitStoreSync，此处直驱 store 模拟）
    act(() => {
      useWorkUnitStore.getState().applyWorkunitEvent(
        { ...baseWu, status: 'blocked', completedAt: null, waiting: { waitingForInput: true, waitingQuestion: '用 OAuth 吗？' } },
        { insertIfMissing: false },
      );
    });
    // 快照直替：挂起 chip 即时出现，且不发新的 GET
    expect(await screen.findByText('挂起等待输入')).toBeDefined();
    expect(screen.getAllByText('阻塞').length).toBeGreaterThan(0);
    expect(mockWuGet).toHaveBeenCalledTimes(1);
  });

  it('M4：workunit:removed 经 store 置 notFound——整页详情即时出清理友好态（不等 REST 404）', async () => {
    render(<WorkUnitDetailPage />);
    await screen.findByText('登录功能开发');
    act(() => {
      useWorkUnitStore.getState().removeWorkunit('wu-1');
    });
    expect(await screen.findByText(/该任务不存在或已被清理/)).toBeDefined();
    expect(mockWuGet).toHaveBeenCalledTimes(1); // 无重拉
  });

  it('Header：标题取 task.title，含类型 chip / 状态 pill；头栏不再有「Token 开销」按钮（入口挪左栏事实行）', async () => {
    render(<WorkUnitDetailPage />);
    expect(await screen.findByText('登录功能开发')).toBeDefined();
    expect(screen.getByText('任务')).toBeDefined();
    expect(screen.getAllByText('完成').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Token 开销' })).toBeNull();
  });

  it('四站 stepper：待领取→进行中→待验收→完成全渲染；done WU 各站时间戳正确（待验收口径 = l2.at）', async () => {
    render(<WorkUnitDetailPage />);
    await screen.findByText('登录功能开发');
    expect(screen.getByText('待领取')).toBeDefined();
    expect(screen.getByText('进行中')).toBeDefined();
    expect(screen.getByText('待验收')).toBeDefined();
    // 站标签「完成」与关键事实卡「完成」行同名，按站 class 甄别
    expect(screen.getAllByText('完成').some(el => el.className.includes('wu-st-label'))).toBe(true);
    // 待领取=创建 09:00 / 进行中=认领 09:30 / 待验收=l2.at 11:00 / 完成=completedAt 12:00（断言经 formatShortTime 派生，TZ 无关）
    expect(screen.getAllByText(formatShortTime('2026-07-30T09:00:00Z')).length).toBeGreaterThan(0);
    expect(screen.getAllByText(formatShortTime('2026-07-30T09:30:00Z')).length).toBeGreaterThan(0);
    expect(screen.getAllByText(formatShortTime('2026-07-30T11:00:00Z')).length).toBeGreaterThan(0);
    expect(screen.getAllByText(formatShortTime('2026-07-30T12:00:00Z')).length).toBeGreaterThan(0);
  });

  it('生命周期关键事件 = stepper 下横排 chip（证据 L1/L2/L3 事件）', async () => {
    render(<WorkUnitDetailPage />);
    await screen.findByText('登录功能开发');
    expect(screen.getByText('自动验证通过')).toBeDefined();
    expect(screen.getByText('Agent 评审通过')).toBeDefined();
    expect(screen.getByText('人工确认通过')).toBeDefined();
  });

  it('分栏骨架：左栏 关键事实→证据台账，右栏 执行过程→会话原文→讨论区（节标题有序；会话原文/讨论区组件自带功能头）', async () => {
    const { container } = render(<WorkUnitDetailPage />);
    await screen.findByText('登录功能开发');
    const titles = [...container.querySelectorAll('.wu-detail-sec-title')].map(el => el.textContent);
    expect(titles).toEqual(['关键事实', '证据台账', '执行过程']);
    expect(container.querySelector('.wu-detail-rail')).not.toBeNull();
    expect(container.querySelector('.wu-detail-content')).not.toBeNull();
    // 右栏序：执行过程（stat 行）→ 会话原文（#174 桩）→ 讨论区
    expect(screen.getByText('累计 token')).toBeDefined();
    expect(screen.getByTestId('transcript-viewer')).toBeDefined();
    expect(screen.getByText('讨论空间')).toBeDefined();
  });

  it('关键事实卡：PMO/REQ/频道/认领人/时间/Token 行齐备且链接正确', async () => {
    render(<WorkUnitDetailPage />);
    // PMO 行（创建期戳 task.pmoId 直查）→ /pmo/project/:id
    const pmoLink = await screen.findByText('PM-0007');
    expect(pmoLink.closest('a')?.getAttribute('href')).toBe('/pmo/project/proj-1');
    // REQ 行 → 打开 RequirementChainPanel（非链接）
    expect(screen.getByText('REQ-0042')).toBeDefined();
    // 频道行 → /channels/:channelId
    const channelLink = await screen.findByText('#主频道');
    expect(channelLink.closest('a')?.getAttribute('href')).toBe('/channels/ch-1');
    // 认领人行 → /agents/:roleId（#440 meta strip 也渲染同名链接，取其一断 href）
    const [agentLink] = await screen.findAllByText('@coder-01');
    expect(agentLink.closest('a')?.getAttribute('href')).toBe('/agents/role-1');
    // 时间行 + Token 行（mono 总耗，整行可点开图表面板）
    expect(screen.getByText('创建')).toBeDefined();
    expect(screen.getByText('认领')).toBeDefined();
    expect(screen.getByText('Token')).toBeDefined();
    expect(await screen.findByRole('button', { name: /12\.0k/ })).toBeDefined();
  });

  it('Token 事实行点击打开图表面板（双 stat + 堆叠条）', async () => {
    render(<WorkUnitDetailPage />);
    fireEvent.click(await screen.findByRole('button', { name: /12\.0k/ }));
    expect(await screen.findByText('协作树 Token 开销')).toBeDefined();
    expect(screen.getByText('树总耗')).toBeDefined();
    expect(screen.getByText('预算剩余')).toBeDefined();
  });

  it('PMO 解析回落：task.pmoId 为 null 时经 reqId → requirement.projectId 解析', async () => {
    mockWuGet.mockResolvedValue({ ...baseWu, task: { title: '登录功能开发', pmoId: null, fogId: null } });
    mockProjectGet.mockImplementation((pid: string) =>
      Promise.resolve({ data: { data: { id: pid, pmoNumber: 'PM-0009', title: '回落项目' } } }),
    );
    render(<WorkUnitDetailPage />);
    const pmoLink = await screen.findByText('PM-0009');
    expect(pmoLink.closest('a')?.getAttribute('href')).toBe('/pmo/project/proj-2');
    expect(mockReqGet).toHaveBeenCalledWith('REQ-0042');
    expect(mockProjectGet).toHaveBeenCalledWith('proj-2');
  });

  it('#455：频道名解析走 rosterStore channels 切片——TTL 内重挂载不重复 GET /channels', async () => {
    const first = render(<WorkUnitDetailPage />);
    await screen.findByText('#主频道');
    expect(mockChannelList).toHaveBeenCalledTimes(1);
    first.unmount();

    render(<WorkUnitDetailPage />);
    await screen.findByText('#主频道');
    // 第二次挂载 TTL 内：ensureFresh 门禁短路，不再重拉频道列表
    expect(mockChannelList).toHaveBeenCalledTimes(1);
  });

  it('关键事实卡：无 reqId/channelId/assigneeId/PMO 时归属行不渲染（创建/Token 行仍在）', async () => {
    mockWuGet.mockResolvedValue({ ...baseWu, reqId: null, channelId: null, assigneeId: null, task: { title: '', pmoId: null, fogId: null } });
    render(<WorkUnitDetailPage />);
    await screen.findByText('实现登录功能'); // scope 兜底标题（task.title 空串）
    await waitFor(() => expect(mockAgentSummary).not.toHaveBeenCalled());
    expect(screen.queryByText('PMO')).toBeNull();
    expect(screen.queryByText('认领人')).toBeNull();
    expect(screen.queryByText('频道')).toBeNull();
    expect(screen.getByText('创建')).toBeDefined();
  });

  it('认领 agent 匹配不到：显示 instance id 前 8 位且不可点', async () => {
    mockAgentSummary.mockResolvedValue({
      data: { data: { agents: [], summary: { total: 0, idle: 0, active: 0, error: 0, terminated: 0 } } },
    });
    render(<WorkUnitDetailPage />);
    // #440：meta strip 与事实卡各渲染一份短 id，取其一断不可点
    const [chip] = await screen.findAllByText('@inst-abc');
    expect(chip.closest('a')).toBeNull();
  });

  // #290（清单 #24）：负责人解析口径——认领快照 → 运行实例 → profile 直配 → 短 UUID
  it('#290 认领 agent 为离线实例：经 assigneeRoleId 认领快照解析角色名，不发实例档案点查', async () => {
    // 2026-09-10：离线实例档案点查段已删除（被回收实例点查必 404）；认领快照接管该场景
    mockWuGet.mockResolvedValue({ ...baseWu, assigneeRoleId: 'role-9' });
    mockAgentSummary.mockResolvedValue({
      data: { data: { agents: [], summary: { total: 0, idle: 0, active: 0, error: 0, terminated: 0 } } },
    });
    mockListAllAgents.mockResolvedValue({ data: { data: [{ id: 'role-9', name: 'Analyst' }] } });
    render(<WorkUnitDetailPage />);
    // #440：meta strip 与事实卡各渲染一份，取其一断链接
    const [chip] = await screen.findAllByText('@Analyst');
    expect(chip.closest('a')?.getAttribute('href')).toBe('/agents/role-9');
    expect(mockGetAgentInstance).not.toHaveBeenCalled();
  });

  it('证据台账：L1/L2/L3 三层紧凑行（drawer 变体）与评审结论', async () => {
    render(<WorkUnitDetailPage />);
    expect((await screen.findAllByText('证据台账')).length).toBeGreaterThan(0);
    expect(screen.getByText('自动验证')).toBeDefined();
    expect(screen.getByText('Agent 评审')).toBeDefined();
    expect(screen.getByText('人工确认')).toBeDefined();
    expect(screen.getByText(/verify · /)).toBeDefined();
    expect(screen.getByText(/agent-review · /)).toBeDefined();
    expect(screen.getByText(/human-confirm · /)).toBeDefined();
    expect(screen.getByText('评审结论：LGTM')).toBeDefined();
  });

  it('证据台账：存量 WU（无 attestations）显示未介入说明', async () => {
    mockWuGet.mockResolvedValue({ ...baseWu, approval: undefined });
    render(<WorkUnitDetailPage />);
    expect(await screen.findByText('存量任务，证据模型未介入（按存储状态展示）')).toBeDefined();
  });

  it('交付子状态与 merge receipt 进入主状态旁徽标和证据台账', async () => {
    mockWuGet.mockResolvedValue({
      ...baseWu,
      status: 'blocked',
      completedAt: null,
      delivery: {
        mergeReceipt: {
          id: 'merge-1', merged: true, mergeCommit: 'abc123def', targetBranch: 'main',
          verification: { status: 'failed', ran: ['pnpm test'] },
        },
      },
    });
    render(<WorkUnitDetailPage />);

    expect(await screen.findByText('已合并，目标验证失败')).toBeDefined();
    expect(screen.getAllByText('阻塞').length).toBeGreaterThan(0);
    expect(screen.getByText('Merge commit')).toBeDefined();
    expect(screen.getByText('abc123def')).toBeDefined();
    expect(screen.getByText('目标分支')).toBeDefined();
    expect(screen.getByText('main')).toBeDefined();
    expect(screen.getByText('目标验证')).toBeDefined();
    expect(screen.getByText('failed')).toBeDefined();
  });

  it('#174: 执行过程 section 之后挂 TranscriptViewer（传 WU id）', async () => {
    render(<WorkUnitDetailPage />);
    await screen.findByText('登录功能开发');
    expect(await screen.findByTestId('transcript-viewer')).toHaveTextContent('wu-1');
  });

  it('REQ chip 点击打开 REQ 全链路弹窗', async () => {
    render(<WorkUnitDetailPage />);
    fireEvent.click(await screen.findByText('REQ-0042'));
    expect(await screen.findByText(/需求全链路 · REQ-0042/)).toBeDefined();
    expect(await screen.findByText('登录需求')).toBeDefined();
  });

  it('#185（决策 #87 D4）：blocked 卡住型 WU 显示处置组件（继续执行/关闭任务），点继续执行调 resume 并重拉；stepper 下出阻塞 chip', async () => {
    mockWuGet.mockResolvedValue({
      ...baseWu,
      status: 'blocked',
      completedAt: null,
      task: titledTask('登录功能开发'),
    });
    render(<WorkUnitDetailPage />);
    // 关键事件 chip：阻塞（与状态 pill 同名，按 chip class 甄别）
    const blockedTexts = await screen.findAllByText('阻塞');
    expect(blockedTexts.some(el => el.closest('.wu-ev-chip'))).toBe(true);
    const resumeBtn = await screen.findByRole('button', { name: '继续执行' });
    expect(screen.getByRole('button', { name: '关闭任务' })).toBeDefined();
    fireEvent.click(resumeBtn);
    await waitFor(() => expect(mockResume).toHaveBeenCalledWith('wu-1'));
    // 动作成功后 onChanged 触发重拉详情
    await waitFor(() => expect(mockWuGet.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it('#185（决策 #87 D3）：blocked NEED_INPUT 型不显示「继续执行」，仅「关闭任务」；挂起 chip 带问题 detail', async () => {
    mockWuGet.mockResolvedValue({
      ...baseWu,
      status: 'blocked',
      completedAt: null,
      task: titledTask('登录功能开发'),
      waiting: { waitingForInput: true, waitingQuestion: '用 OAuth 吗？' },
    });
    render(<WorkUnitDetailPage />);
    await screen.findByRole('button', { name: '关闭任务' });
    expect(screen.queryByRole('button', { name: '继续执行' })).toBeNull();
    expect(screen.getByText('挂起等待输入')).toBeDefined();
  });

  it('#116：task.blockedBy/ac 非空 → 依赖清单（含各自状态与「找不到这张单」）+ 验收标准', async () => {
    mockWuGet.mockImplementation((id: string) => {
      if (id === 'wu-1') {
        return Promise.resolve({
          ...baseWu,
          task: titledTask('登录功能开发', { blockedBy: ['wu-dep-1', 'wu-gone'], ac: ['AC1 单测通过', 'AC2 类型检查零错误'] }),
        });
      }
      if (id === 'wu-dep-1') {
        // 依赖标题走 typed task.title（缺省回退 scope）
        return Promise.resolve({ id, status: 'done', scope: '依赖任务一', task: { title: '依赖任务一', pmoId: null, fogId: null } });
      }
      return Promise.reject(new Error('404'));
    });
    render(<WorkUnitDetailPage />);

    // 依赖行：标题 + 跳详情页链接；done 依赖状态 chip（Header pill 为正词「完成」，依赖 chip 走 DEP_STATUS_LABEL 方言「已完成」）
    const depLink = await screen.findByText('依赖任务一');
    expect(depLink.closest('a')?.getAttribute('href')).toBe('/workunits/wu-dep-1');
    expect(screen.getAllByText('完成').length).toBeGreaterThanOrEqual(1); // Header 状态 pill
    expect(screen.getAllByText('已完成').length).toBeGreaterThanOrEqual(1); // 依赖 chip（DEP_STATUS_LABEL 方言，不在 #429 范围）
    // 缺失 id 保守按未了结展示
    expect(screen.getByText('找不到这张单')).toBeDefined();
    // ac 验收标准逐条展示
    expect(screen.getByText('AC1 单测通过')).toBeDefined();
    expect(screen.getByText('AC2 类型检查零错误')).toBeDefined();
  });

  it('#116：无 blockedBy / ac → 不渲染「依赖与验收」节', async () => {
    render(<WorkUnitDetailPage />);
    await screen.findByText('登录功能开发');
    expect(screen.queryByText('依赖与验收')).toBeNull();
  });

  it('#163 T8-E2：analysis.opportunities 非空 → 左栏「巡检机会」节渲染', async () => {
    mockWuGet.mockResolvedValue({
      ...baseWu,
      analysis: {
        opportunities: [{ id: 'opp-1', problem: '重复拷贝', suggestion: '收口为工具函数', status: 'pending' }],
      },
    });
    render(<WorkUnitDetailPage />);
    expect(await screen.findByText('巡检机会')).toBeDefined();
  });

  it('闸门动作节按状态条件渲染：done WU 不渲染', async () => {
    render(<WorkUnitDetailPage />);
    await screen.findByText('登录功能开发');
    expect(screen.queryByText('闸门动作')).toBeNull();
  });

  // #284（决策 #250 D1/F7-F9）：详情页（「新页面打开」落点）补齐闸门入口，与列表行/抽屉一致
  it('#284：pending → 闸门动作节出「确认并开放领取」调 transitionStatus(unassigned)，响应体快照直替本地 wu（#545 不再重拉）；人闸 chip 上 stepper 下', async () => {
    mockWuGet.mockResolvedValue({ ...baseWu, status: 'pending', completedAt: null, task: titledTask('登录功能开发') });
    render(<WorkUnitDetailPage />);
    expect(await screen.findByText('闸门动作')).toBeDefined();
    expect(screen.getByText(/待确认人闸/)).toBeDefined();
    fireEvent.click(screen.getByText('确认并开放领取'));
    await waitFor(() => expect(mockTransitionStatus).toHaveBeenCalledWith('wu-1', 'unassigned'));
    // 快照直替：unassigned 无闸门 → 动作节消失；整页不重拉（get 仍只首屏一次）
    await waitFor(() => expect(screen.queryByText('闸门动作')).toBeNull());
    expect(mockWuGet).toHaveBeenCalledTimes(1);
  });

  it('#284：in_review task → 通过直调 reviewPassed，响应体快照直替（done → 闸门节消失，不重拉）', async () => {
    mockWuGet.mockResolvedValue({ ...baseWu, status: 'in_review', completedAt: null, task: titledTask('登录功能开发') });
    render(<WorkUnitDetailPage />);

    fireEvent.click(await screen.findByText('通过验收'));
    await waitFor(() => expect(mockReviewPassed).toHaveBeenCalledWith('wu-1', undefined, undefined, undefined));
    await waitFor(() => expect(screen.queryByText('闸门动作')).toBeNull());
    expect(mockWuGet).toHaveBeenCalledTimes(1);
  });

  it('#284：in_review task → 拒绝带原因调 reviewRejected（与列表行一致）', async () => {
    mockWuGet.mockResolvedValue({ ...baseWu, status: 'in_review', completedAt: null, task: titledTask('登录功能开发') });
    render(<WorkUnitDetailPage />);

    fireEvent.click(await screen.findByText('拒绝'));
    fireEvent.change(screen.getByPlaceholderText(/拒绝原因/), { target: { value: '实现不符合预期' } });
    fireEvent.click(screen.getByText('确认拒绝'));
    await waitFor(() => expect(mockReviewRejected).toHaveBeenCalledWith('wu-1', '实现不符合预期'));
  });

  it('#284：in_review analysis → 通过弹确认弹窗（#463 结构化表单），确认开图后 confirm 载荷随 reviewPassed 回传', async () => {
    mockWuGet.mockResolvedValue({
      ...baseWu,
      type: 'analysis',
      status: 'in_review',
      completedAt: null,
      task: titledTask('分析单'),
      analysis: { analysisDestination: '目标', analysisFog: ['问题1'] },
    });
    render(<WorkUnitDetailPage />);

    fireEvent.click(await screen.findByText('通过验收'));
    expect((await screen.findByLabelText('目标') as HTMLInputElement).value).toBe('目标');
    expect((screen.getByLabelText('待决问题 1') as HTMLInputElement).value).toBe('问题1');
    expect(mockReviewPassed).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('确认开图'));
    await waitFor(() => expect(mockReviewPassed).toHaveBeenCalledWith('wu-1', undefined, undefined, {
      kind: 'analysis', destination: '目标', fog: ['问题1'], tasks: [],
    }));
  });

  // 批次A 项5：闸门动作失败内联错误行（BlockedActions run() 同模式），不再静默
  it('批次A 项5：审查闸门「通过」失败 → 错误行内联进闸门动作区（服务端 error.message 优先）', async () => {
    mockWuGet.mockResolvedValue({ ...baseWu, status: 'in_review', completedAt: null, task: titledTask('登录功能开发') });
    mockReviewPassed.mockRejectedValue(Object.assign(new Error('Request failed with status code 409'), {
      isAxiosError: true,
      response: { status: 409, data: { error: { message: '状态机不允许该迁移' } } },
    }));
    render(<WorkUnitDetailPage />);

    fireEvent.click(await screen.findByText('通过验收'));
    expect(await screen.findByText('状态机不允许该迁移')).toBeTruthy();
    // 失败不重拉详情（actionTick 不前进）
    expect(mockWuGet).toHaveBeenCalledTimes(1);
  });

  it('批次A 项5：拒绝失败 → 弹窗保持打开 + 错误行进弹窗，不静默关窗', async () => {
    mockWuGet.mockResolvedValue({ ...baseWu, status: 'in_review', completedAt: null, task: titledTask('登录功能开发') });
    mockReviewRejected.mockRejectedValue(new Error('服务端挂了'));
    render(<WorkUnitDetailPage />);

    fireEvent.click(await screen.findByText('拒绝'));
    fireEvent.click(screen.getByText('确认拒绝'));
    // 错误行同时进闸门动作区与弹窗（两处同源 gateError）
    expect((await screen.findAllByText('服务端挂了')).length).toBeGreaterThan(0);
    expect(screen.getByText('拒绝原因')).toBeTruthy(); // 弹窗仍在
  });
});

// #440 Phase 3：WU 详情页标题下 meta strip（涉及角色 / AC 数 / 当前阶段；缺项不占位）
describe('WorkUnitDetailPage — #440 meta strip', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useWorkUnitStore.getState().__resetForTests();
    useRosterStore.setState({
      profiles: [], agents: [], channels: [],
      loading: false, error: null, forbidden: false,
      loadedAt: null, channelsLoadedOnce: false, agentsLoadedOnce: false,
      inflight: null, lastToken: null,
    });
    mockWuGet.mockResolvedValue(baseWu);
    mockProjectGet.mockResolvedValue({ data: { data: { id: 'proj-1', pmoNumber: 'PM-0007', title: '登录项目' } } });
    mockReqGet.mockResolvedValue({ data: { success: true, data: { id: 'REQ-0042', projectId: 'proj-2' } } });
    mockChannelList.mockResolvedValue({ data: { success: true, data: [{ id: 'ch-1', name: '主频道' }] } });
    mockAgentSummary.mockResolvedValue({
      data: { data: {
        agents: [{ id: 'inst-abcdefgh1234', roleId: 'role-1', name: 'coder-01', status: 'idle', currentWorkUnitId: null, startedAt: '2026-07-30T08:00:00Z' }],
        summary: { total: 1, idle: 1, active: 0, error: 0, terminated: 0 },
      } },
    });
    mockReqGetChain.mockResolvedValue({
      data: { success: true, data: { requirement: { id: 'REQ-0042', seq: 42, title: '登录需求', status: 'in-progress', createdAt: '2026-07-29T09:00:00Z', createdBy: 'manual' }, workunits: [] } },
    });
    mockGetTreeTokens.mockResolvedValue(treeTokenReport);
    mockGetAgentInstance.mockRejectedValue(new Error('404'));
    mockListAllAgents.mockResolvedValue({ data: { data: [] } });
  });

  const stripOf = async () => {
    render(<WorkUnitDetailPage />);
    await screen.findByText('登录功能开发');
    return document.querySelector('.wu-detail-meta');
  };

  it('渲染涉及角色（解析到角色名）与当前阶段；baseWu task 无 ac → AC 数不占位', async () => {
    render(<WorkUnitDetailPage />);
    // 认领人解析是异步三级口径（#290），等它落到角色名
    await screen.findAllByText('@coder-01');
    const strip = document.querySelector('.wu-detail-meta');
    expect(strip).toBeTruthy();
    expect(strip!.textContent).toContain('涉及角色');
    expect(strip!.textContent).toContain('@coder-01');
    expect(strip!.textContent).toContain('当前阶段');
    expect(strip!.textContent).toContain('完成');
    expect(strip!.textContent).not.toContain('AC 数');
  });

  it('有 task.ac → AC 数渲染聚合计数', async () => {
    mockWuGet.mockResolvedValue({
      ...baseWu,
      task: titledTask('登录功能开发', { ac: ['AC1', 'AC2', 'AC3'] }),
    });
    const strip = await stripOf();
    expect(strip!.textContent).toContain('AC 数');
    expect(strip!.textContent).toContain('3');
  });

  it('无认领人 → 涉及角色不占位（其余项仍在）', async () => {
    mockWuGet.mockResolvedValue({ ...baseWu, assigneeId: null });
    const strip = await stripOf();
    expect(strip).toBeTruthy();
    expect(strip!.textContent).not.toContain('涉及角色');
    expect(strip!.textContent).toContain('当前阶段');
  });
});
