import { beforeEach, describe, expect, it, vi } from 'vitest';

const { registerKnowledgeReviewAdapter, registerRetrievalEvalReviewAdapter } = vi.hoisted(() => ({
  registerKnowledgeReviewAdapter: vi.fn(),
  registerRetrievalEvalReviewAdapter: vi.fn(),
}));

vi.mock('../../modules/knowledge/review-adapter.js', () => ({ registerKnowledgeReviewAdapter }));
vi.mock('../../modules/knowledge/retrieval-eval/review-adapter.js', () => ({ registerRetrievalEvalReviewAdapter }));

import { registerKnowledgeAdapters } from '../knowledge.js';

describe('bootstrap Knowledge 装配（ARCH-06）', () => {
  beforeEach(() => {
    registerKnowledgeReviewAdapter.mockClear();
    registerRetrievalEvalReviewAdapter.mockClear();
  });

  it('启动组合根显式注册；重复调用仍交给既有后者生效语义', () => {
    registerKnowledgeAdapters();
    registerKnowledgeAdapters();

    expect(registerKnowledgeReviewAdapter).toHaveBeenCalledTimes(2);
    expect(registerRetrievalEvalReviewAdapter).toHaveBeenCalledTimes(2);
  });
});
