import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import {
  setReadMetricsSink,
  type ReadMetricEvent,
} from '@dommaker/studio-shared/read-metrics';
import { LegacyV11WorkUnitStore as WorkUnitStore } from '../persistence/legacy-v11-store.js';

let tmpDir: string;
let store: WorkUnitStore;
let events: ReadMetricEvent[];

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-metrics-wu-'));
  store = new WorkUnitStore(createFileStoreCore(tmpDir));
  events = [];
  setReadMetricsSink(event => events.push(event));
});

afterEach(() => {
  setReadMetricsSink(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('readIndexForQuery 埋点', () => {
  it('getIndex 走读穿缓存：miss → hit，file 指向 workunits/index.json', async () => {
    const file = path.join(tmpDir, 'workunits', 'index.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify([]));

    await store.getIndex();
    await store.getIndex();

    const idxEvents = events.filter(event => event.op === 'readIndexForQuery');
    expect(idxEvents.length).toBeGreaterThanOrEqual(2);
    expect(idxEvents[0].file).toBe(file);
    expect(idxEvents[0].cacheHit).toBe(false);
    expect(idxEvents[0].readParseMs).toBeGreaterThanOrEqual(0);
    expect(idxEvents[1].cacheHit).toBe(true);
  });

  it('sink 关闭时 getIndex 行为不变且不记录事件', async () => {
    setReadMetricsSink(null);

    expect(await store.getIndex()).toEqual([]);
    expect(events).toHaveLength(0);
  });
});
