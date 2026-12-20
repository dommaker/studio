// AC-5: ProjectDetailPage 驾驶舱测试 — 头部增强 / 进度管道 / 项目动态 / 跳转
// #149（2026-08-15）：文档阅读器相关测试随 document-store 退役移除
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

const {
  mockApiGet,
  mockApiPost,
  mockGetProject,
  mockGetDelivery,
  mockDeliver,
  mockGetChain,
  mockVerify,
  mockDispatchReview,
  mockReviewPassed,
  mockGetAgentSummary,
} = vi.hoisted(() => ({
  mockApiGet: vi.fn(),
  mockApiPost: vi.fn(),
  mockGetProject: vi.fn(),
  mockGetDelivery: vi.fn(),
  mockDeliver: vi.fn(),
  mockGetChain: vi.fn(),
  mockVerify: vi.fn(),
  mockDispatchReview: vi.fn(),
  mockReviewPassed: vi.fn(),
  mockGetAgentSummary: vi.fn(),
}));

vi.mock('../../api', () => ({
  api: { get: mockApiGet, post: mockApiPost },
  projectApi: { get: mockGetProject, getDelivery: mockGetDelivery, deliver: mockDeliver },
}));
vi.mock('../../api/workunit', () => ({
  workunitApi: {
    verify: mockVerify,
    dispatchReview: mockDispatchReview,
    reviewPassed: mockReviewPassed,
    // #114：下一个该干什么 / 决策单状态（默认空，地图测试单独覆写）
    list: vi.fn().mockResolvedValue({ data: { data: [], total: 0 } }),
    get: vi.fn().mockRejectedValue(new Error('not found')),
  },
}));
vi.mock('../../api/requirements', () => ({
  requirementApi: { getChain: mockGetChain },
}));
vi.mock('../../api/monitoring', () => ({
  monitoringApi: { getAgentSummary: mockGetAgentSummary },
}));

import { ProjectDetailPage } from '../ProjectDetailPage';
import { useRequirementChainStore } from '../../stores/requirementChainStore';

// M2：chain 条目带 typed approval 读模型（REST/SSE 统一投影同形），不再解析 metadata
const attestApproval = {
  attestations: {
    l1: { verdict: 'approved' as const, by: 'dev', at: '2026-07-10T10:00:00Z', kind: 'verify' },
    l2: { verdict: 'approved' as const, by: 'qa', at: '2026-07-10T11:00:00Z', kind: 'agent-review' },
    l3: { verdict: 'approved' as const, by: 'human', at: '2026-07-11T09:00:00Z', kind: 'human-confirm' },
  },
};

const mockProject = {
  id: 'p1',
  pmoNumber: 'PMO-11',
  title: '驾驶舱项目',
  description: '项目描述',
  requirement: '做一个驾驶舱页面，展示进度管道与文档',
  status: 'active',
  priority: 'high',
  progress: 40,
  reqAlias: 'REQ-0011',
  channelId: 'ch-1',
  deliveryPolicy: 'branch-only',
  createdAt: '2026-07-01',
};

// §10：chain 条目自带 type/createdAt/claimedAt/completedAt（原 wuDetails N+1 补全已移除）
const chainWorkunits = [
  {
    id: 'wu-1', title: '设计管道 UI', status: 'done', assigneeId: 'inst-1', approval: attestApproval,
    type: 'task', createdAt: '2026-07-09T08:00:00Z', claimedAt: '2026-07-10T09:00:00Z', completedAt: '2026-07-11T10:00:00Z',
  },
  {
    id: 'wu-2', title: '实现分组逻辑', status: 'active', assigneeId: 'inst-2',
    type: 'feature', createdAt: '2026-07-10T08:00:00Z', claimedAt: '2026-07-10T10:00:00Z', completedAt: null,
  },
  {
    id: 'wu-3', title: '写测试', status: 'unassigned', assigneeId: null,
    type: 'task', createdAt: '2026-07-11T08:00:00Z', claimedAt: null, completedAt: null,
  },
];

const mockAgents = [
  { id: 'inst-1', roleId: 'role-dev', name: 'dev', status: 'idle', currentWorkUnitId: null, startedAt: '2026-07-01' },
  { id: 'inst-2', roleId: 'role-qa', name: 'qa', status: 'active', currentWorkUnitId: 'wu-2', startedAt: '2026-07-01' },
];

const renderDetail = () =>
  render(
    <MemoryRouter initialEntries={['/pmo/project/p1']}>
      <Routes>
        <Route path="/pmo/project/:projectId" element={<ProjectDetailPage />} />
        <Route path="/workunits/:id" element={<div>WU 详情页</div>} />
        <Route path="/channels/:id" element={<div>频道页</div>} />
        <Route path="/agents/:profileId" element={<div>Agent 详情页</div>} />
      </Routes>
    </MemoryRouter>,
  );

describe('AC-5: PMO 驾驶舱', { testTimeout: 15000 }, () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // #412：chain 走 requirementChainStore（模块级 TTL 簿记）——同 reqAlias 跨测缓存会污染用例，每测重置
    useRequirementChainStore.getState().__resetForTests();
    mockGetProject.mockResolvedValue({ data: { data: mockProject } });
    mockApiGet.mockImplementation((url: string) => {
      if (url.includes('/tasks')) return Promise.resolve({ data: [] });
      return Promise.resolve({ data: [] });
    });
    mockApiPost.mockResolvedValue({ data: {} });
    mockGetDelivery.mockRejectedValue(new Error('no delivery'));
    mockGetChain.mockResolvedValue({
      data: { data: { requirement: { id: 'REQ-0011', title: '驾驶舱' }, workunits: chainWorkunits } },
    });
    mockGetAgentSummary.mockResolvedValue({
      data: { data: { agents: mockAgents, summary: { total: 2, idle: 1, active: 1, error: 0, terminated: 0 } } },
    });
  });

  it('头部：原始需求块 + 阶段步条（当前阶段高亮）+ 去频道', async () => {
    renderDetail();

    await waitFor(() => {
      expect(screen.getByText('进度管道')).toBeTruthy();
    });

    // 原始需求可折叠块（短文本全量显示，无展开按钮）——E3 起自页头移入收起层，行为不变
    expect(screen.getByText('原始需求')).toBeTruthy();
    expect(screen.getByText('做一个驾驶舱页面，展示进度管道与文档')).toBeTruthy();

    // E3：阶段步条复用 wu-bstep/StationStepper 视觉语言（pill 步条废弃）；
    // 四阶段（#399 §8.3 项目阶段专用词：讨论→开发→验收→交付）；active 为当前阶段（wu-st-current 高亮）
    expect(screen.getByText('讨论')).toBeTruthy();
    expect(screen.getByText('验收')).toBeTruthy();
    expect(screen.getByText('交付')).toBeTruthy();
    const current = screen.getByText('开发', { selector: '.wu-st-label' });
    expect(current.closest('.wu-bstep')!.className).toContain('wu-st-current');
    // 已过阶段 = wu-st-done
    const done = screen.getByText('讨论', { selector: '.wu-st-label' });
    expect(done.closest('.wu-bstep')!.className).toContain('wu-st-done');

    // 去频道按钮（channelId 存在时；E3 降级为 btn-secondary 次按钮，去 💬）
    expect(screen.getByRole('button', { name: '去频道' })).toBeTruthy();
  });

  it('进度管道：总进度 x/y + 五泳道分组 + WU 小卡（类型/状态/证据徽章/认领人/耗时）', async () => {
    renderDetail();

    await waitFor(() => {
      expect(screen.getByText('1/3 任务完成 · 33%')).toBeTruthy();
    });

    // 五泳道计数（#399 §8.3 词表：待领取/进行中/待验收/完成）
    expect(screen.getByText('待领取 (1)')).toBeTruthy();
    expect(screen.getByText('进行中 (1)')).toBeTruthy();
    expect(screen.getByText('待验收 (0)')).toBeTruthy();
    expect(screen.getByText('阻塞 (0)')).toBeTruthy();
    expect(screen.getByText('完成 (1)')).toBeTruthy();

    // wu-1 小卡：类型 chip / 状态 / 证据徽章白话词表（自动验证/Agent 评审/人工确认；批次 I-6 ✓ → IconCheck SVG，
    // 多卡同文案徽章并存，按 u-ok 亮绿档 + svg 锁定 wu-1 的已批徽章）/ 名册解析的认领人 / 耗时（25h → 1d1h）
    expect(screen.getByText('设计管道 UI')).toBeTruthy();
    for (const label of ['自动验证', 'Agent 评审', '人工确认']) {
      const approved = screen.getAllByText(label).find(el => el.className.includes('u-ok') && el.querySelector('svg'));
      expect(approved).toBeTruthy();
    }
    expect(screen.getByRole('button', { name: 'dev' })).toBeTruthy();
    expect(screen.getByText('⏱ 1d1h')).toBeTruthy();

    // wu-3 未领取
    expect(screen.getByText('写测试')).toBeTruthy();
    expect(screen.getByText('未领取')).toBeTruthy();
  });

  it('WU 小卡点击 → /workunits/:id；认领人点击 → /agents/:roleId；去频道 → /channels/:id', async () => {
    renderDetail();
    await waitFor(() => expect(screen.getByText('设计管道 UI')).toBeTruthy());

    fireEvent.click(screen.getByText('设计管道 UI'));
    await screen.findByText('WU 详情页');
  });

  it('认领人名点击跳 agent 详情（不触发卡片跳转）', async () => {
    renderDetail();
    await waitFor(() => expect(screen.getByRole('button', { name: 'dev' })).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'dev' }));
    await screen.findByText('Agent 详情页');
  });

  it('去频道按钮跳频道页', async () => {
    renderDetail();
    await waitFor(() => expect(screen.getByRole('button', { name: /去频道/ })).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: /去频道/ }));
    await screen.findByText('频道页');
  });

  it('#273：未绑定频道（channelId 缺失）时不渲染去频道按钮', async () => {
    mockGetProject.mockResolvedValue({ data: { data: { ...mockProject, channelId: null } } });
    renderDetail();

    await waitFor(() => expect(screen.getByText('进度管道')).toBeTruthy());
    expect(screen.queryByRole('button', { name: '去频道' })).toBeNull();
  });

  it('E3：项目动态默认折叠（「最近 N 条动态」），点击展开后可见条目', async () => {
    renderDetail();
    await waitFor(() => expect(screen.getByText(/项目动态 · 最近 \d+ 条/)).toBeTruthy());

    // 折叠态：条目不在 DOM（WU 标题在管道区也有，按动态专属文案「领取了」断言）
    expect(screen.queryByText((_, el) =>
      el?.tagName === 'LI' && (el.textContent ?? '').includes('领取了'))).toBeNull();

    // 展开后可见（#474：进展卡也有「展开」，按项目动态卡作用域）
    const activityCard = screen.getByText(/项目动态 · 最近 \d+ 条/).closest('.card') as HTMLElement;
    fireEvent.click(within(activityCard).getByRole('button', { name: '展开' }));
    await waitFor(() => {
      expect(screen.getByText((_, el) =>
        el?.tagName === 'LI' && (el.textContent ?? '').includes('dev 领取了 「设计管道 UI」'))).toBeTruthy();
    });
    // 再点收起
    fireEvent.click(within(activityCard).getByRole('button', { name: '收起' }));
    expect(screen.queryByText((_, el) =>
      el?.tagName === 'LI' && (el.textContent ?? '').includes('领取了'))).toBeNull();
  });

  it('项目动态：领取/完成/新增条目拼装，标题可点跳 WU 详情', async () => {
    renderDetail();
    await waitFor(() => expect(screen.getByText(/项目动态/)).toBeTruthy());
    // E3：动态默认折叠，先展开（#474：进展卡也有「展开」，按项目动态卡作用域）
    // 计数文本在动态数据异步到达后才渲染，getByText 直取会在负载下 flake（pre-push 全量实测两次）
    const activityCard2 = (await screen.findByText(/项目动态 · 最近 \d+ 条/)).closest('.card') as HTMLElement;
    fireEvent.click(within(activityCard2).getByRole('button', { name: '展开' }));

    // 「dev 领取了「设计管道 UI」」（文本跨节点，按 li textContent 断言）
    await waitFor(() => {
      const li = screen.getByText((_, el) =>
        el?.tagName === 'LI' && (el.textContent ?? '').includes('dev 领取了 「设计管道 UI」'));
      expect(li).toBeTruthy();
    });
    // 完成条目（done 正词即「完成」，不再赘述（已完成）后缀）
    expect(screen.getByText((_, el) =>
      el?.tagName === 'LI' && (el.textContent ?? '').includes('「设计管道 UI」 完成'))).toBeTruthy();
    // 新增条目
    expect(screen.getByText((_, el) =>
      el?.tagName === 'LI' && (el.textContent ?? '').includes('新增 「写测试」'))).toBeTruthy();

    // 动态里的标题可点击 → WU 详情
    fireEvent.click(screen.getAllByRole('button', { name: '「设计管道 UI」' })[0]);
    await screen.findByText('WU 详情页');
  });

  it('契约外历史字段不渲染，复制路径只使用 gitBranch fallback', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    mockGetProject.mockResolvedValue({ data: { data: {
      ...mockProject,
      gitBranch: 'PMO-11',
      worktreePath: '/tmp/legacy-worktree',
      OKR: { id: 'okr-1', title: '历史 OKR', quarter: '2026-Q4' },
    } } });
    renderDetail();

    fireEvent.click(await screen.findByRole('button', { name: '复制路径' }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith('~/.studio/worktrees/PMO-11'));
    expect(screen.queryByText(/历史 OKR/)).toBeNull();
  });

  it('空态：无 WU → 管道空态；无动态 → 暂无动态', async () => {
    mockGetChain.mockResolvedValue({
      data: { data: { requirement: { id: 'REQ-0011', title: '驾驶舱' }, workunits: [] } },
    });
    renderDetail();

    await waitFor(() => {
      expect(screen.getByText('暂无任务产出')).toBeTruthy();
    });
    expect(screen.getByText('暂无动态')).toBeTruthy();
  });

  it('chain 拉取失败：管道空态，页面其余部分照常', async () => {
    mockGetChain.mockRejectedValue(new Error('boom'));
    renderDetail();

    await waitFor(() => {
      expect(screen.getByText('暂无任务产出')).toBeTruthy();
    });
    expect(screen.getByText('驾驶舱项目')).toBeTruthy();
  });
});
