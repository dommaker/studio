/**
 * M4 T3：agent-knowledge→knowledge 出口缝（knowledge-store-port.ts）行为测试
 *
 * 覆盖（docs/plans/2026-12-public-contract-and-module-dependency-refactor.md）：
 * - 注册后 curatorMaintenanceStore 窄口（list/get/update）与 curatorColdStartStore
 *   整库口都原样委托注入的 knowledge sharedStore
 * - 未注册：维护口空库空转（list=[] / get=undefined / update=noop）、冷启动口返回 null
 * - warn-once：两路入口共享同一次未注册告警
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  registerKnowledgeCuratorStorePort,
  curatorMaintenanceStore,
  curatorColdStartStore,
} from '../knowledge-store-port';
import { logger } from '@dommaker/studio-shared/node';

describe('knowledge-store-port（M4 T3 出口缝）', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    registerKnowledgeCuratorStorePort(null);
    warn.mockRestore();
  });

  it('注册后维护窄口 list/get/update 原样委托注入 store', () => {
    const store = {
      list: vi.fn().mockReturnValue([{ id: 'K-1' }]),
      get: vi.fn().mockReturnValue({ id: 'K-1' }),
      update: vi.fn(),
    };
    registerKnowledgeCuratorStorePort(store as never);

    const port = curatorMaintenanceStore();
    expect(port.list()).toEqual([{ id: 'K-1' }]);
    expect(store.list).toHaveBeenCalledWith();
    expect(port.get('K-1')).toEqual({ id: 'K-1' });
    expect(store.get).toHaveBeenCalledWith('K-1');
    port.update('K-1', { title: 'T' });
    expect(store.update).toHaveBeenCalledWith('K-1', { title: 'T' });
  });

  it('注册后冷启动整库口返回同一注入 store（整库交 ColdStartImporter）', () => {
    const store = { list: vi.fn(), get: vi.fn(), update: vi.fn() };
    registerKnowledgeCuratorStorePort(store as never);

    expect(curatorColdStartStore()).toBe(store);
    expect(curatorMaintenanceStore()).toBe(store);
  });

  it('未注册：维护口空库空转（list=[]/get=undefined/update=noop），冷启动口返回 null', () => {
    const maintenance = curatorMaintenanceStore();
    expect(maintenance.list()).toEqual([]);
    expect(maintenance.get('K-9')).toBeUndefined();
    expect(maintenance.update('K-9', { title: 'T' })).toBeUndefined();
    expect(curatorColdStartStore()).toBeNull();
  });

  it('warn-once：两路入口合计只告警一次（warned 在注册口复位）', () => {
    curatorMaintenanceStore();
    curatorColdStartStore();
    curatorMaintenanceStore();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('KnowledgeCuratorStorePort 未注册'));

    // 注册（含传 null 复位）后 warn 状态清零
    registerKnowledgeCuratorStorePort(null);
    curatorMaintenanceStore();
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
