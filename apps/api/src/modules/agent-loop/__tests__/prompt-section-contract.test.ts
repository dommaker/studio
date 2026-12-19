import { describe, it, expect } from 'vitest';
import { buildContractSection } from '../prompt-sections/prompt-section-contract.js';
import type { WorkUnitData, WorkUnitMetadata } from '../../workunit/index.js';

function wu(type: string): WorkUnitData {
  return {
    id: 'wu-doc', parentId: null, type, scope: '文档任务', assigneeId: null,
    status: 'active', failureType: null, retryCount: 0, timeoutAt: null,
    channelId: 'ch-docs', projectPath: null, metadata: null,
    createdAt: new Date(), updatedAt: new Date(), claimedAt: null, completedAt: null,
  };
}

describe('#767 文档申请与执行契约', () => {
  it('语义审查要求输出有证据的 DOC_ISSUE，而不是直接修改文档', () => {
    const out = buildContractSection(wu('analysis'), {
      triggerId: 'doc-semantic-review',
    } as WorkUnitMetadata, 5000);

    expect(out.section).toContain('DOC_ISSUE:');
    expect(out.section).toContain('文档当前说法');
    expect(out.section).toContain('不得直接修改被审查文档');
  });

  it('文档执行单只允许批准清单，扩范围必须重新申请并暂停', () => {
    const out = buildContractSection(wu('task'), {
      docUpdateRequest: {
        key: 'key', fingerprint: 'fp', repository: '/repo', directory: 'docs',
        problem: '文档漂移', mode: 'update',
        documents: [{ path: 'docs/a.md', currentClaim: '旧', codeActual: '新', evidence: ['src/a.ts'] }],
        exclusions: ['不修改 src/'],
      },
    } as WorkUnitMetadata, 5000);

    expect(out.section).toContain('docs/a.md');
    expect(out.section).toContain('不修改 src/');
    expect(out.section).toContain('requestDocUpdate');
    expect(out.section).toContain('ACTION: NEED_INPUT');
  });
});
