// #116: BlockedByList — 依赖（task.blockedBy）清单共享组件契约测试
// 消费方：WorkUnitListPage 行内展开（被阻塞行）/ WorkUnitDetailPage「依赖与验收」卡
// M2：入参 = typed 公开读模型 blockedBy 清单；依赖标题取 task.title（服务端缺省回退 scope），不再解析 metadata。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import React from 'react';

vi.mock('react-router-dom', () => ({
  Link: ({ children, to, ...rest }: { children: React.ReactNode; to: string; [k: string]: unknown }) =>
    React.createElement('a', { href: to, ...rest }, children),
}));

const { mockGet } = vi.hoisted(() => ({ mockGet: vi.fn() }));

vi.mock('../../../api/workunit', () => ({
  workunitApi: { get: mockGet },
}));

import { BlockedByList } from '../BlockedByList';

function depWu(id: string, status: string, title?: string) {
  // envelope 壳：{ data: { data: 负载 } }（与真实 wire 同形）
  return {
    data: {
      data: {
        id,
        status,
        scope: `scope-of-${id}`,
        // typed 读模型：task.title 缺省时服务端已回退 scope，此处模拟无 task 分区旧形状
        ...(title ? { task: { title, pmoId: null, fogId: null } } : {}),
      },
    },
  };
}

describe('BlockedByList', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('空依赖清单 → 不渲染任何内容', () => {
    const { container } = render(<BlockedByList blockedBy={[]} />);
    expect(container.innerHTML).toBe('');
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('渲染依赖行：标题 + 状态 chip + 跳详情页链接', async () => {
    mockGet.mockResolvedValue(depWu('wu-dep-1', 'active', '依赖任务一'));
    render(<BlockedByList blockedBy={['wu-dep-1']} />);
    await waitFor(() => expect(screen.getByText('依赖任务一')).toBeDefined());
    const link = screen.getByText('依赖任务一').closest('a');
    expect(link?.getAttribute('href')).toBe('/workunits/wu-dep-1');
    expect(screen.getByText('进行中')).toBeDefined();
  });

  it('依赖无 task.title → 回退 scope', async () => {
    mockGet.mockResolvedValue(depWu('wu-dep-1', 'done'));
    render(<BlockedByList blockedBy={['wu-dep-1']} />);
    await waitFor(() => expect(screen.getByText('scope-of-wu-dep-1')).toBeDefined());
  });

  it('了结（done/closed）用 u-ok 样式，未了结用 u-warn 样式', async () => {
    mockGet.mockImplementation((id: string) =>
      Promise.resolve(depWu(id, id === 'wu-done' ? 'done' : 'unassigned')),
    );
    render(<BlockedByList blockedBy={['wu-done', 'wu-open']} />);
    await waitFor(() => expect(screen.getByText('已完成')).toBeDefined());
    expect(screen.getByText('已完成').className).toContain('u-ok');
    expect(screen.getByText('待认领').className).toContain('u-warn');
  });

  it('依赖拉取失败（已删/笔误）→ 「找不到这张单」按未了结展示（保守阻塞 #109 口径）', async () => {
    mockGet.mockRejectedValue(new Error('404'));
    render(<BlockedByList blockedBy={['wu-gone']} />);
    await waitFor(() => expect(screen.getByText('找不到这张单')).toBeDefined());
    expect(screen.getByText('找不到这张单').className).toContain('u-warn');
    // 缺失 id 仍给跳转链接（人工修正依赖用）
    const link = screen.getByText('wu-gone', { exact: false }).closest('a');
    expect(link?.getAttribute('href')).toBe('/workunits/wu-gone');
  });

  it('依赖清单切换 → 清空旧行并按新清单重拉', async () => {
    mockGet.mockImplementation((id: string) => Promise.resolve(depWu(id, 'active', `标题-${id}`)));
    const { rerender } = render(<BlockedByList blockedBy={['wu-a']} />);
    await waitFor(() => expect(screen.getByText('标题-wu-a')).toBeDefined());
    expect(mockGet).toHaveBeenCalledTimes(1);

    rerender(<BlockedByList blockedBy={['wu-b']} />);
    // 新清单触发重拉（错接/漏接 effect 时调用次数与参数会撞在这里）
    await waitFor(() => expect(screen.getByText('标题-wu-b')).toBeDefined());
    expect(mockGet).toHaveBeenCalledTimes(2);
    expect(mockGet).toHaveBeenNthCalledWith(2, 'wu-b');
    // 渲染期同步清空旧行，不残留至新拉取落定
    expect(screen.queryByText('标题-wu-a')).toBeNull();
  });
});
