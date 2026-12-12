// M2（2026-12 公共契约计划）：TriggerExtensionsLedger 行为契约——
// Trigger UPDATE metadata 唯一语义写口：受校验 triggerExtensions 扩展命名空间 + 溯源键，
// fail-closed 拒绝非法形状/领域键/未确认业务键，锁内原子增量合并不丢既有键。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getWorkUnitStore, initStore, resetStoreForTesting } from '../../../core/store.js';
import { WorkUnitService } from '../workunit-review.js';
import {
  assertValidTriggerMetadataPatch,
  toTriggerMetadataPatch,
  TRIGGER_EXTENSIONS_METADATA_KEY,
  TriggerExtensionsLedger,
  TriggerMetadataPatchError,
} from '../trigger-extensions.js';

let tmpDir: string;
let service: WorkUnitService;
let ledger: TriggerExtensionsLedger;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trigger-extensions-'));
  initStore(tmpDir);
  service = new WorkUnitService();
  ledger = new TriggerExtensionsLedger();
});

afterEach(() => {
  resetStoreForTesting();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function createWu(metadata?: Record<string, unknown>) {
  return service.create({
    type: 'task', scope: 'trigger-ext', status: 'unassigned',
    ...(metadata ? { metadata } : {}),
  });
}

const readMetadata = async (id: string) => JSON.parse((await service.getById(id))!.metadata!);

describe('TriggerExtensionsLedger 合法写入', () => {
  it('扩展并入 triggerExtensions 命名空间，既有 metadata 键与既有扩展键保留（锁内增量合并）', async () => {
    const wu = await createWu({ a: 1, [TRIGGER_EXTENSIONS_METADATA_KEY]: { keep: true } });
    await ledger.apply(wu.id, { extensions: { b: 2 } });
    await ledger.apply(wu.id, { extensions: { c: 3 } });

    const meta = await readMetadata(wu.id);
    expect(meta.a).toBe(1);
    expect(meta[TRIGGER_EXTENSIONS_METADATA_KEY]).toEqual({ keep: true, b: 2, c: 3 });
  });

  it('溯源键 triggerId/triggeredAt/triggerSource 并入 metadata 顶层（保留既有行为）', async () => {
    const wu = await createWu();
    await ledger.apply(wu.id, { triggerId: 't-1', triggeredAt: '2026-12-12T00:00:00.000Z', triggerSource: 'trigger-registry' });

    const meta = await readMetadata(wu.id);
    expect(meta.triggerId).toBe('t-1');
    expect(meta.triggeredAt).toBe('2026-12-12T00:00:00.000Z');
    expect(meta.triggerSource).toBe('trigger-registry');
    expect(meta[TRIGGER_EXTENSIONS_METADATA_KEY]).toBeUndefined();
  });

  it('溯源与扩展同一次锁内提交（单命令单提交）', async () => {
    const wu = await createWu();
    const spy = vi.spyOn(getWorkUnitStore(), 'updateMetadata');

    await ledger.apply(wu.id, { triggerId: 't-1', extensions: { b: 2 } });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('WU 不存在返回 null 不抛出', async () => {
    await expect(ledger.apply('wu-missing', { extensions: { b: 2 } })).resolves.toBeNull();
  });
});

describe('assertValidTriggerMetadataPatch fail-closed 校验', () => {
  it.each([
    ['非对象（null）', null],
    ['非对象（字符串）', 'x'],
    ['数组', [{ b: 2 }]],
  ])('%s 拒绝', (_label, patch) => {
    expect(() => assertValidTriggerMetadataPatch(patch)).toThrow(TriggerMetadataPatchError);
  });

  it.each([
    ['未确认业务键', { priority: 'high' }],
    ['任务静态键', { description: 'updated' }],
    ['traceId（经 TraceLink 命名命令）', { traceId: 't-1' }],
  ])('命名空间外键 %s 拒绝（不静默丢弃）', (_label, patch) => {
    expect(() => assertValidTriggerMetadataPatch(patch)).toThrow(/outside the validated namespace/);
  });

  it.each([
    ['waitingForInput', { triggerExtensions: { waitingForInput: false } }],
    ['mergeReceipt', { triggerExtensions: { mergeReceipt: { merged: true } } }],
    ['嵌套对象内领域键', { triggerExtensions: { nested: { stepCount: 9 } } }],
  ])('扩展命名空间内领域键 %s 拒绝', (_label, patch) => {
    expect(() => assertValidTriggerMetadataPatch(patch)).toThrow(/domain state keys/);
  });

  it.each([
    ['undefined 值', { triggerExtensions: { b: undefined } }],
    ['函数值', { triggerExtensions: { fn: () => 1 } }],
    ['bigint 值', { triggerExtensions: { big: BigInt(1) } }],
    ['NaN 值', { triggerExtensions: { nan: NaN } }],
    ['Date 实例', { triggerExtensions: { at: new Date() } }],
    ['循环引用', (() => { const cyc: Record<string, unknown> = {}; cyc.self = cyc; return { triggerExtensions: cyc }; })()],
  ])('非 JSON 安全值：%s 拒绝', (_label, patch) => {
    expect(() => assertValidTriggerMetadataPatch(patch)).toThrow(TriggerMetadataPatchError);
  });

  it.each([
    ['triggerId', { triggerId: 1 }],
    ['triggeredAt', { triggeredAt: {} }],
    ['triggerSource', { triggerSource: null }],
  ])('溯源键 %s 非字符串拒绝', (_label, patch) => {
    expect(() => assertValidTriggerMetadataPatch(patch)).toThrow(/must be a string/);
  });

  it('合法载荷通过：溯源键 + 扩展命名空间 + JSON 安全任意嵌套', () => {
    expect(() => assertValidTriggerMetadataPatch({
      triggerId: 't-1',
      triggeredAt: '2026-12-12T00:00:00.000Z',
      triggerExtensions: { flag: true, list: [1, 'x', null], nested: { deep: { n: 1 } } },
    })).not.toThrow();
  });

  it('toTriggerMetadataPatch 只搬运受校验键', () => {
    const patch = toTriggerMetadataPatch({
      triggerId: 't-1',
      triggerExtensions: { b: 2 },
    });
    expect(patch).toEqual({ triggerId: 't-1', extensions: { b: 2 } });
  });
});
