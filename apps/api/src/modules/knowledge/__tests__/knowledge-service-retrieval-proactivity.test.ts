/**
 * E2 检索主动性（断点 G）tests
 *
 * injectContext：有知识注入时附「何时查知识库」指引（KNOWLEDGE_QUERY_GUIDANCE），
 * 无注入时不附；指引使用运行时知识目录下的 Grep/Read，不依赖外部检索进程。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

import { createKnowledgeService, KNOWLEDGE_QUERY_GUIDANCE } from '../knowledge-service.js';

// ── Mock factories（与 knowledge-service.test.ts 同款约定）──

function createMockStore(initialEntries: any[] = []) {
  const entries = [...initialEntries];
  return {
    list: vi.fn(() => entries),
    get: vi.fn((id: string) => entries.find(e => e.id === id) || null),
    save: vi.fn((entry: any) => { entries.push(entry); return entry; }),
    update: vi.fn(),
    delete: vi.fn(),
    _entries: entries,
  };
}

function createMockLifecycle() {
  return {
    recordReference: vi.fn(),
  };
}

function createMockIngest() {
  return {
    ingestEntry: vi.fn((entry: any, opts: any) => ({
      status: 'accepted',
      entry: {
        id: `ingested-${Date.now()}`,
        ...entry,
        ...opts,
      },
    })),
  };
}

function createMockQuery() {
  return {
    queryEntries: vi.fn().mockResolvedValue([]),
    listEntries: vi.fn().mockResolvedValue([]),
    getIndexes: vi.fn().mockReturnValue([]),
    count: vi.fn().mockResolvedValue(0),
  };
}

function createMockEventEmitter() {
  return { emit: vi.fn() };
}

function createKS(opts?: { entries?: any[] }) {
  const store = createMockStore(opts?.entries);
  const lifecycle = createMockLifecycle();
  const ingest = createMockIngest();
  const query = createMockQuery();
  const eventEmitter = createMockEventEmitter();

  const ks = createKnowledgeService({
    store: store as any,
    lifecycle: lifecycle as any,
    ingest: ingest as any,
    query: query as any,
    eventEmitter: eventEmitter as any,
  });

  return { ks, store, lifecycle, query };
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ── 指引块注入 ──

describe('E2: injectContext 附「何时查知识库」指引', () => {
  it('signal 档注入时附运行时知识目录与本地 Grep/Read 检索策略', async () => {
    const { UNIFIED_KNOWLEDGE_DIR } = await import('../knowledge-singletons.js');
    const { ks, query } = createKS();
    query.getIndexes.mockReturnValue([
      { id: 's1', summary: '近期信号：deploy 超时频发', status: 'fresh', maturity: 'active' },
    ]);

    const result = await ks.injectContext('executor');

    expect(result.prompt).toContain('## 近期信号');
    expect(result.prompt).toContain(KNOWLEDGE_QUERY_GUIDANCE);
    expect(result.prompt).toContain('## 何时查知识库');
    expect(result.prompt).toContain(`知识目录：\`${UNIFIED_KNOWLEDGE_DIR}\``);
    expect(result.prompt).toContain('Grep');
    expect(result.prompt).toContain('Read');
    expect(result.prompt).toContain('*.md');
    expect(result.prompt).toContain('精确技术符号');
    expect(result.prompt).toContain('中文关键词');
    expect(result.prompt).toContain('多关键词');
    expect(result.prompt).toContain('无结果');
    expect(result.prompt).toContain('缩短');
    expect(result.prompt).toContain('换词');
    expect(result.prompt).toContain('无需后台索引');
    expect(result.prompt).toContain('立即可查');
    expect(result.prompt).not.toContain('mcp__local-rag');
  });

  it('rule 档注入时同样附带指引块', async () => {
    const { ks, query } = createKS();
    query.queryEntries.mockResolvedValueOnce([
      { id: 'r1', content: '禁止直接操作生产库', type: 'guideline', sourceReferences: [{ timestamp: '2026-07-20T00:00:00Z' }], status: 'published' },
    ]);

    const result = await ks.injectContext('executor');

    expect(result.prompt).toContain('## 系统约束');
    expect(result.prompt).toContain(KNOWLEDGE_QUERY_GUIDANCE);
  });

  it('reference 提示也指向本地 Grep/Read，而不是 Agent 不存在的 search() 工具', async () => {
    const { ks, query } = createKS();
    query.count.mockResolvedValue(3);

    const result = await ks.injectContext('executor');

    expect(result.prompt).toContain('[知识库: 3 条参考，遇到问题时用 Grep/Read 查本地知识目录]');
    expect(result.prompt).toContain(KNOWLEDGE_QUERY_GUIDANCE);
    expect(result.prompt).not.toContain('search()');
  });

  it('无任何知识注入时不附指引（prompt 为空）', async () => {
    const { ks } = createKS();
    const result = await ks.injectContext('executor');
    expect(result.prompt).toBe('');
    expect(result.prompt).not.toContain(KNOWLEDGE_QUERY_GUIDANCE);
    expect(result.injectedIds).toEqual([]);
  });
});
