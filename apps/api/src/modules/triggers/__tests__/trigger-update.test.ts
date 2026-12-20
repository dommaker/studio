// AC-2: UPDATE action tests
// #538（ADR 2026-09-15 决策 6）：禁改 status（执行守卫）；其余字段走 patchSnapshot 白名单，
// metadata 走 TriggerExtensionsLedger 命名命令（M2 起替代 deprecated updateMetadata）——
// 原「可写 status」「任意 metadata 增量合并」断言随语义变更反转（非删测试）
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { executeUpdateAction, setTriggerActionFileStore } from '../trigger-action';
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
  // M2：物理 updateMetadata 原语 spy 仅用于零副作用断言（metadata 写已走 TriggerExtensionsLedger 命名命令）
  updateMetadata: vi.fn(),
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

function seedSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    id: 'test-wu-1',
    parentId: null,
    type: 'task',
    scope: 'update-test',
    assigneeId: 'agent-1',
    status: 'active',
    failureType: null,
    retryCount: 0,
    timeoutAt: null,
    channelId: null,
    projectPath: null,
    metadata: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    claimedAt: new Date().toISOString(),
    completedAt: null,
    ...overrides,
  };
}

describe('Trigger UPDATE action', () => {
  let tmpDir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trigger-update-'));
    setTriggerActionFileStore(initStore(tmpDir));
    const store = getWorkUnitStore();
    mockFileStore.commitSnapshot.mockImplementation((...args: any[]) => (store.commitSnapshot as any)(...args));
    mockFileStore.updateMetadata.mockImplementation((...args: any[]) => (store.updateMetadata as any)(...args));
    await store.upsertSnapshot(seedSnapshot());
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('禁改 status：执行守卫拒绝且零写入（ADR 决策 6，原「可写 status」断言反转）', async () => {

    const action: TriggerAction = {
      type: 'UPDATE',
      target: 'workunit',
      config: {
        query: { id: 'test-wu-1' },
        update: { status: 'unassigned', assigneeId: null },
      },
    };

    await expect(executeUpdateAction(action, {})).rejects.toThrow(/status/);
    expect(mockFileStore.commitSnapshot).not.toHaveBeenCalled();
    expect(mockFileStore.updateMetadata).not.toHaveBeenCalled();
  });

  it('白名单字段经 service.update 落盘；白名单外字段丢弃不进快照', async () => {

    const action: TriggerAction = {
      type: 'UPDATE',
      target: 'workunit',
      config: {
        query: { id: 'test-wu-1' },
        update: { scope: '改后标题', assigneeId: null, hack: 'not-a-field' },
      },
    };

    await executeUpdateAction(action, {});

    const updatedSnapshot = (await (await workUnitSnapshotReader()).list({ id: 'test-wu-1' }))[0];
    expect(updatedSnapshot.scope).toBe('改后标题');
    expect(updatedSnapshot.assigneeId).toBeNull();
    expect(updatedSnapshot.status).toBe('active'); // 未被触碰
    expect((updatedSnapshot as Record<string, unknown>).hack).toBeUndefined();
  });

  it('#760：workspaceId 不在 UPDATE 白名单，旧键配置零写入', async () => {

    const action: TriggerAction = {
      type: 'UPDATE',
      target: 'workunit',
      config: {
        query: { id: 'test-wu-1' },
        update: { workspaceId: 'ws-legacy' },
      },
    };

    await executeUpdateAction(action, {});

    expect(mockFileStore.commitSnapshot).not.toHaveBeenCalled();
    expect(mockFileStore.updateMetadata).not.toHaveBeenCalled();
  });

  it('扩展并入 triggerExtensions 受校验命名空间，既有 metadata 键保留（锁内增量合并，不整写覆盖）', async () => {
    await getWorkUnitStore().upsertSnapshot(seedSnapshot({ metadata: '{"a":1,"triggerExtensions":{"keep":true}}' }));

    const action: TriggerAction = {
      type: 'UPDATE',
      target: 'workunit',
      config: {
        query: { id: 'test-wu-1' },
        update: { metadata: { triggerExtensions: { b: 2 } } },
      },
    };

    await executeUpdateAction(action, {});

    const updated = (await (await workUnitSnapshotReader()).list({ id: 'test-wu-1' }))[0];
    // metadata 基于锁内最新值合并：既有键保留，扩展进独立命名空间
    expect(JSON.parse(updated.metadata!)).toEqual({ a: 1, triggerExtensions: { keep: true, b: 2 } });
    expect(updated.scope).toBe('update-test');
  });

  it('溯源键 triggerId/triggeredAt/triggerSource 保留可写（M2 既有行为不回归）', async () => {
    const action: TriggerAction = {
      type: 'UPDATE',
      target: 'workunit',
      config: {
        query: { id: 'test-wu-1' },
        update: { metadata: { triggerId: 't-9', triggeredAt: '2026-12-12T00:00:00.000Z', triggerSource: 'trigger-registry' } },
      },
    };

    await executeUpdateAction(action, {});

    const updated = (await (await workUnitSnapshotReader()).list({ id: 'test-wu-1' }))[0];
    expect(JSON.parse(updated.metadata!)).toEqual({
      triggerId: 't-9', triggeredAt: '2026-12-12T00:00:00.000Z', triggerSource: 'trigger-registry',
    });
  });

  it('白名单字段 + 扩展命名空间同一 UPDATE 双双落盘', async () => {
    const action: TriggerAction = {
      type: 'UPDATE',
      target: 'workunit',
      config: {
        query: { id: 'test-wu-1' },
        update: { scope: '改后标题', metadata: { triggerExtensions: { note: 'x' } } },
      },
    };

    await executeUpdateAction(action, {});

    const updated = (await (await workUnitSnapshotReader()).list({ id: 'test-wu-1' }))[0];
    expect(updated.scope).toBe('改后标题');
    expect(JSON.parse(updated.metadata!)).toEqual({ triggerExtensions: { note: 'x' } });
  });

  it.each([
    ['waitingForInput', { waitingForInput: false, waitingReason: 'forged' }],
    ['mergeReceipt', { mergeReceipt: { id: 'forged', merged: true } }],
    ['attestations', { attestations: { l3: { verdict: 'approved' } } }],
    ['stepCount', { stepCount: 99 }],
  ])('变量形式领域 metadata 键（%s）fail-closed：fields + metadata 混合更新零副作用', async (_label, domainPatch) => {
    await getWorkUnitStore().upsertSnapshot(seedSnapshot({ metadata: '{"a":1}' }));
    const domainMetadata: Record<string, unknown> = { priority: 'high', ...domainPatch };

    const action: TriggerAction = {
      type: 'UPDATE',
      target: 'workunit',
      config: {
        query: { id: 'test-wu-1' },
        update: { scope: '不应落盘', metadata: domainMetadata as never },
      },
    };

    await expect(executeUpdateAction(action, {})).rejects.toThrow(/outside the validated namespace/);
    expect(mockFileStore.commitSnapshot).not.toHaveBeenCalled();
    expect(mockFileStore.updateMetadata).not.toHaveBeenCalled();
    const after = (await (await workUnitSnapshotReader()).list({ id: 'test-wu-1' }))[0];
    expect(after.scope).toBe('update-test');
    expect(JSON.parse(after.metadata!)).toEqual({ a: 1 });
  });

  it.each([
    ['扩展命名空间内领域键', { triggerExtensions: { waitingForInput: false } }, /domain state keys/],
    ['扩展命名空间内嵌套领域键', { triggerExtensions: { nested: { mergeReceipt: {} } } }, /domain state keys/],
    ['未确认业务键（fail-closed，不静默丢弃）', { priority: 'high' }, /outside the validated namespace/],
    ['任务静态键 description', { description: 'updated' }, /outside the validated namespace/],
    ['metadata 非对象（数组）', [{ b: 2 }], /must be a plain object/],
    ['溯源键非字符串', { triggerId: 1 }, /must be a string/],
  ])('metadata %s 拒绝且零副作用', async (_label, metadata, message) => {
    await getWorkUnitStore().upsertSnapshot(seedSnapshot({ metadata: '{"a":1}' }));

    const action: TriggerAction = {
      type: 'UPDATE',
      target: 'workunit',
      config: { query: { id: 'test-wu-1' }, update: { metadata: metadata as never } },
    };

    await expect(executeUpdateAction(action, {})).rejects.toThrow(message);
    expect(mockFileStore.commitSnapshot).not.toHaveBeenCalled();
    expect(mockFileStore.updateMetadata).not.toHaveBeenCalled();
    const after = (await (await workUnitSnapshotReader()).list({ id: 'test-wu-1' }))[0];
    expect(JSON.parse(after.metadata!)).toEqual({ a: 1 });
  });
});
