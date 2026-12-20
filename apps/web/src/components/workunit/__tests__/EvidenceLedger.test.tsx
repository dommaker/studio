/**
 * EvidenceLedger tests — drawer/card 两变体的共享口径与差异呈现
 * 共享：层标签 / 行格式 `{kind} · {by 前 8 位} · {时间}` / 存量空态文案 / l2.summary 评审结论行
 * 差异：drawer = mc-kv + 图标前缀（批次 I-5a ✓/✗ → IconCheck/IconX）；card = card 容器 + 通过/拒绝徽章
 * M2：输入 = typed 公开读模型 approval/delivery 分区，不再解析原始 metadata。
 */
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { EvidenceLedger } from '../EvidenceLedger';

// l3 缺失（done 缺 l3 场景）；l2 带 summary
const baseApproval = {
  attestations: {
    l1: { verdict: 'approved' as const, by: 'profile-dev-1', at: '2026-07-19T10:50:00Z', kind: 'verify' },
    l2: { verdict: 'approved' as const, by: '76d96d35-c35e', at: '2026-07-19T10:55:00Z', kind: 'agent-review', summary: '实现正确' },
  },
};

describe('EvidenceLedger drawer 变体', () => {
  it('三层标签 + 图标前缀行 + 评审结论；缺失层显示 —', () => {
    const { container } = render(<EvidenceLedger approval={baseApproval} variant="drawer" />);
    expect(screen.getByText('证据台账')).toBeTruthy();
    expect(screen.getByText('自动验证')).toBeTruthy();
    expect(screen.getByText('Agent 评审')).toBeTruthy();
    expect(screen.getByText('人工确认')).toBeTruthy();
    expect(screen.getByText(/verify · profile-/)).toBeTruthy();
    expect(screen.getByText(/agent-review · 76d96d35/)).toBeTruthy();
    // 两条已批准证据行各挂一枚 verdict 图标（批次 I-5a ✓/✗ → SVG）
    expect(container.querySelectorAll('svg').length).toBe(2);
    expect(screen.getByText('评审结论：实现正确')).toBeTruthy();
    expect(screen.getByText('—')).toBeTruthy();
  });

  it('rejected verdict 显示拒绝图标前缀', () => {
    const { container } = render(
      <EvidenceLedger
        approval={{ attestations: { l1: { verdict: 'rejected', by: 'profile-dev-1', at: '2026-07-19T10:50:00Z', kind: 'verify' } } }}
        variant="drawer"
      />,
    );
    expect(screen.getByText(/verify · profile-/)).toBeTruthy();
    expect(container.querySelectorAll('svg').length).toBe(1);
  });

  it('存量 WU（approval 无 attestations）显示未介入说明', () => {
    render(<EvidenceLedger approval={undefined} variant="drawer" />);
    expect(screen.getByText('存量任务，证据模型未介入（按存储状态展示）')).toBeTruthy();
    expect(screen.queryByText('自动验证')).toBeNull();
  });

  it.each(['passed', 'failed', 'unavailable'] as const)('可选 delivery 展示 merge commit、目标分支与目标验证 %s', status => {
    render(
      <EvidenceLedger
        approval={baseApproval}
        delivery={{
          mergeReceipt: {
            id: 'merge-1', merged: true, mergeCommit: 'abc123def', targetBranch: 'main',
            verification: { status, ran: [] },
          },
        }}
        variant="drawer"
      />,
    );

    expect(screen.getByText('Merge commit')).toBeTruthy();
    expect(screen.getByText('abc123def')).toBeTruthy();
    expect(screen.getByText('目标分支')).toBeTruthy();
    expect(screen.getByText('main')).toBeTruthy();
    expect(screen.getByText('目标验证')).toBeTruthy();
    expect(screen.getByText(status)).toBeTruthy();
    expect(screen.getByText(/verify · profile-/)).toBeTruthy();
  });
});

describe('EvidenceLedger card 变体', () => {
  it('三层标签 + 通过/拒绝徽章 + 评审结论；缺失层显示 —', () => {
    render(
      <EvidenceLedger
        approval={{
          attestations: {
            ...baseApproval.attestations,
            l3: { verdict: 'rejected', by: 'human-admin', at: '2026-07-19T11:00:00Z', kind: 'human-confirm' },
          },
        }}
        variant="card"
      />,
    );
    expect(screen.getByText('证据台账')).toBeTruthy();
    expect(screen.getByText('自动验证')).toBeTruthy();
    expect(screen.getByText('Agent 评审')).toBeTruthy();
    expect(screen.getByText('人工确认')).toBeTruthy();
    expect(screen.getAllByText('通过').length).toBe(2);
    expect(screen.getByText('拒绝')).toBeTruthy();
    expect(screen.getByText(/agent-review · 76d96d35/)).toBeTruthy();
    expect(screen.getByText(/human-confirm · human-ad/)).toBeTruthy();
    expect(screen.getByText('评审结论：实现正确')).toBeTruthy();
  });

  it('存量 WU（approval 无 attestations）显示未介入说明', () => {
    render(<EvidenceLedger approval={undefined} variant="card" />);
    expect(screen.getByText('存量任务，证据模型未介入（按存储状态展示）')).toBeTruthy();
    expect(screen.queryByText('自动验证')).toBeNull();
  });
});
