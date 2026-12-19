// StaleSleepBadge — #464「已沉睡」徽标
// 契约：unassigned ∧ execution.staleSleeping（服务端已处理 staleGuardBlockedAt===updatedAt 协议，
// 内部时间戳不公开）→ 显示「已沉睡」；
// 其余（复活/其他状态/无标记）→ 不渲染。M2：typed execution 读模型输入，不再解析 metadata。
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { StaleSleepBadge } from '../StaleSleepBadge';

function wu(overrides: Partial<{ status: string; execution: { staleSleeping?: boolean } }> = {}) {
  return {
    status: 'unassigned',
    execution: { staleSleeping: true },
    ...overrides,
  };
}

describe('StaleSleepBadge（#464）', () => {
  it('沉睡中（unassigned + staleSleeping=true）→ 显示「已沉睡」', () => {
    render(<StaleSleepBadge wu={wu()} />);
    expect(screen.getByText('已沉睡')).toBeTruthy();
  });

  it('复活（staleSleeping=false，服务端协议已判定 updatedAt 前进）→ 不渲染', () => {
    const { container } = render(<StaleSleepBadge wu={wu({ execution: { staleSleeping: false } })} />);
    expect(container.firstChild).toBeNull();
  });

  it('非 unassigned 状态 → 不渲染', () => {
    const { container } = render(<StaleSleepBadge wu={wu({ status: 'active' })} />);
    expect(container.firstChild).toBeNull();
  });

  it('无 execution 分区 / 无标记 → 不渲染', () => {
    expect(render(<StaleSleepBadge wu={wu({ execution: {} })} />).container.firstChild).toBeNull();
    expect(render(<StaleSleepBadge wu={wu({ execution: undefined })} />).container.firstChild).toBeNull();
  });
});
