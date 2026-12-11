import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { beginSpy, emitSpy } = vi.hoisted(() => ({
  beginSpy: vi.fn((): null => null),
  emitSpy: vi.fn(),
}));

vi.mock('@dommaker/studio-shared/read-metrics', () => ({
  readMetricsBegin: beginSpy,
  emitReadMetric: emitSpy,
  setReadMetricsSink: vi.fn(),
  runWithLoopLabel: (_label: string, fn: () => unknown) => fn(),
}));

import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import { LegacyV11WorkUnitStore as WorkUnitStore } from '../persistence/legacy-v11-store.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-metrics-off-wu-'));
  beginSpy.mockClear();
  emitSpy.mockClear();
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('WorkUnit sink 关闭时零测量路径调用', () => {
  it('readIndexForQuery 只做 begin 检查，不 emit', async () => {
    const store = new WorkUnitStore(createFileStoreCore(tmpDir));
    fs.mkdirSync(path.join(tmpDir, 'workunits'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'workunits', 'index.json'), '[]');

    await store.getIndex();
    await store.getIndex();

    expect(beginSpy).toHaveBeenCalledTimes(2);
    expect(emitSpy).not.toHaveBeenCalled();
  });
});
