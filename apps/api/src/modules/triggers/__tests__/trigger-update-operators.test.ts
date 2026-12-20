// P0 修复（WU 超时机制 b/c）：UPDATE action 查询匹配支持 { lt, gt, lte, gte } 操作符
// （ISO 时间字符串/数值），'$now' 占位符在执行时刻求值（不再冻结在注册时）
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { executeUpdateAction, matchesQueryValue, NOW_PLACEHOLDER, setTriggerActionFileStore } from '../trigger-action';
import type { TriggerAction } from '../trigger.types';
import { getWorkUnitStore, initStore } from '../../../core/store.js';
import { workUnitSnapshotReader } from '../../workunit/index.js';

// Mock FileStore so trigger-action module uses a controlled instance
const mockFileStore = vi.hoisted(() => ({
  getIndex: vi.fn(),
  upsertSnapshot: vi.fn(),
  appendEvent: vi.fn(),
  removeSnapshot: vi.fn(),
  claimWorkUnit: vi.fn(),
  // #170：写路径改走锁内成对原语
  commitSnapshot: vi.fn(),
}));

vi.mock('@dommaker/studio-shared/node', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dommaker/studio-shared/node')>();
  return { ...actual, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } };
});

vi.mock('@dommaker/studio-shared', async (importOriginal) => {
  const orig = await importOriginal() as Record<string, unknown>;
  return {
    ...orig,
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
    FileStore: vi.fn(function () { return mockFileStore; }),
  };
});

const NOW = '2026-07-27T12:00:00.000Z';

describe('matchesQueryValue（P0：操作符比较）', () => {
  it('浅层全等保持原行为', () => {
    expect(matchesQueryValue('active', 'active', NOW)).toBe(true);
    expect(matchesQueryValue('active', 'blocked', NOW)).toBe(false);
    expect(matchesQueryValue(null, null, NOW)).toBe(true);
  });

  it('ISO 时间字符串 lt/gt/lte/gte', () => {
    const past = '2026-07-27T11:00:00.000Z';
    const future = '2026-07-27T13:00:00.000Z';
    expect(matchesQueryValue(past, { lt: NOW }, NOW)).toBe(true);
    expect(matchesQueryValue(future, { lt: NOW }, NOW)).toBe(false);
    expect(matchesQueryValue(future, { gt: NOW }, NOW)).toBe(true);
    expect(matchesQueryValue(NOW, { lte: NOW }, NOW)).toBe(true);
    expect(matchesQueryValue(NOW, { gte: NOW }, NOW)).toBe(true);
    expect(matchesQueryValue(past, { gt: NOW }, NOW)).toBe(false);
  });

  it('数值比较（任一侧为数值 → 数值口径）', () => {
    expect(matchesQueryValue(3, { lt: 5 }, NOW)).toBe(true);
    expect(matchesQueryValue(5, { lt: 5 }, NOW)).toBe(false);
    expect(matchesQueryValue('7', { gt: 5 }, NOW)).toBe(true);
    expect(matchesQueryValue(5, { gte: 5 }, NOW)).toBe(true);
  });

  it('多操作符须全部满足（区间）', () => {
    expect(matchesQueryValue(5, { gte: 1, lt: 10 }, NOW)).toBe(true);
    expect(matchesQueryValue(15, { gte: 1, lt: 10 }, NOW)).toBe(false);
  });

  it('actual 为 null/undefined → 操作符比较恒 false（不超时字段不命中）', () => {
    expect(matchesQueryValue(null, { lt: NOW }, NOW)).toBe(false);
    expect(matchesQueryValue(undefined, { lt: NOW }, NOW)).toBe(false);
  });

  it('非操作符对象回落全等（引用不等 → false）', () => {
    expect(matchesQueryValue('x', { foo: 1 } as unknown, NOW)).toBe(false);
  });

  it("'$now' 占位符在执行时刻求值", () => {
    expect(matchesQueryValue('2026-07-27T11:00:00.000Z', { lt: NOW_PLACEHOLDER }, NOW)).toBe(true);
    expect(matchesQueryValue('2026-07-27T13:00:00.000Z', { lt: NOW_PLACEHOLDER }, NOW)).toBe(false);
  });
});

describe('executeUpdateAction（P0：操作符查询集成）', () => {
  let tmpDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trigger-update-operators-'));
    setTriggerActionFileStore(initStore(tmpDir));
    const store = getWorkUnitStore();
    mockFileStore.commitSnapshot.mockImplementation((...args: any[]) => (store.commitSnapshot as any)(...args));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function wuSnapshot(id: string, timeoutAt: string | null) {
    return {
      id,
      parentId: null,
      type: 'task',
      scope: `scope-${id}`,
      assigneeId: 'agent-1',
      status: 'active',
      failureType: null,
      retryCount: 0,
      timeoutAt,
      channelId: null,
      projectPath: null,
      metadata: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      claimedAt: new Date().toISOString(),
      completedAt: null,
    };
  }

  it("timeoutAt { lt: '$now' } 只命中已超时的 active WU", async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    const future = new Date(Date.now() + 3_600_000).toISOString();
    await getWorkUnitStore().upsertSnapshot(wuSnapshot('wu-expired', past));
    await getWorkUnitStore().upsertSnapshot(wuSnapshot('wu-fresh', future));
    await getWorkUnitStore().upsertSnapshot(wuSnapshot('wu-no-timeout', null));

    // #538（ADR 决策 6）：UPDATE 禁改 status——本用例聚焦操作符匹配，update 载荷
    // 改用白名单字段（assigneeId 释放）；status 写拒绝由 trigger-update.test.ts 锁定
    const action: TriggerAction = {
      type: 'UPDATE',
      target: 'workunit',
      config: {
        query: { status: 'active', timeoutAt: { lt: NOW_PLACEHOLDER } },
        update: { assigneeId: null },
      },
    };

    await executeUpdateAction(action, {});

    const updated = (await (await workUnitSnapshotReader()).list({ id: 'wu-expired' }))[0];
    expect(updated.id).toBe('wu-expired');
    expect(updated.status).toBe('active'); // status 不可经 UPDATE 改写
    expect(updated.assigneeId).toBeNull();
  });
});
