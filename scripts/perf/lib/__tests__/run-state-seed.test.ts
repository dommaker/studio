import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RunStateStore } from '../../../../packages/studio-shared/src/run-state/run-state-store.js';
import { RUN_STATE_SCHEMA_VERSION } from '../../../../packages/studio-shared/src/run-state/types.js';
import {
  buildRunSeedFixtures,
  createRunSeedRandom,
  fixtureRunIds,
  readFixtureState,
  seedRunStateDataDir,
  statePathFor,
  summarizeSeedFixtures,
  writeRunSeedFixtures,
} from '../run-state-seed.js';
import { createFileStoreCore } from '../../../../packages/studio-shared/src/file-io.js';

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function tmpHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'perf-run-state-seed-test-'));
  homes.push(home);
  return home;
}

describe('createRunSeedRandom', () => {
  it('同种子序列完全一致，换种子则不同，输出落在 [0,1)', () => {
    const draw = (rand: () => number) => Array.from({ length: 16 }, rand);
    const a = draw(createRunSeedRandom(42));
    expect(draw(createRunSeedRandom(42))).toEqual(a);
    expect(draw(createRunSeedRandom(43))).not.toEqual(a);
    expect(a.every(v => v >= 0 && v < 1)).toBe(true);
  });

  it('种子 0 与默认种子都是合法起点', () => {
    const first = createRunSeedRandom(0)();
    expect(first).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThan(1);
  });
});

describe('buildRunSeedFixtures', () => {
  it('runs 参数精确决定条数，小规模即可，不与 1k/10k 档绑定', () => {
    for (const n of [1, 3, 7]) {
      const fixtures = buildRunSeedFixtures({ runs: n, seed: 5 });
      expect(fixtures).toHaveLength(n);
      expect(fixtureRunIds(fixtures)).toEqual(Array.from({ length: n }, (_, i) => `wu-perf-${i}`));
    }
  });

  it('同种子同参数字节级可复现；换种子/换 now 则不同', () => {
    const opts = { runs: 10, seed: 7, now: new Date('2026-12-12T00:00:00.000Z') };
    const a = buildRunSeedFixtures(opts);
    expect(buildRunSeedFixtures(opts).map(f => f.stateJson)).toEqual(a.map(f => f.stateJson));
    expect(buildRunSeedFixtures({ ...opts, seed: 8 }).map(f => f.stateJson)).not.toEqual(a.map(f => f.stateJson));
    expect(buildRunSeedFixtures({ ...opts, now: new Date('2026-12-13T00:00:00.000Z') }).map(f => f.stateJson))
      .not.toEqual(a.map(f => f.stateJson));
  });

  it('不传 seed/now 时用固定缺省，两次调用完全一致', () => {
    const a = buildRunSeedFixtures({ runs: 5 });
    expect(buildRunSeedFixtures({ runs: 5 }).map(f => f.stateJson)).toEqual(a.map(f => f.stateJson));
  });

  it('bytes 字段与 stateJson 实际字节数一致', () => {
    for (const f of buildRunSeedFixtures({ runs: 6, seed: 9 })) {
      expect(f.bytes).toBe(Buffer.byteLength(f.stateJson));
    }
  });

  it('每条语料持有协议骨架：schemaVersion/Mandate 归属/outbox created 头/Effect 与 Receipt 对应', () => {
    for (const f of buildRunSeedFixtures({ runs: 8, seed: 20261212 })) {
      const state = JSON.parse(f.stateJson);
      expect(state.schemaVersion).toBe(RUN_STATE_SCHEMA_VERSION);
      expect(state.runId).toBe(f.runId);
      expect(state.snapshot.mandate.workUnitId).toBe(f.runId);
      expect(state.revision).toBeGreaterThanOrEqual(1);
      expect(state.outbox[0].kind).toBe('workunit.created');
      const effectIds = new Set((state.snapshot.effects ?? []).map((e: { id: string }) => e.id));
      for (const receipt of (state.snapshot.effectReceipts ?? []) as Array<{ effectId: string }>) {
        expect(effectIds.has(receipt.effectId)).toBe(true);
      }
      if (state.snapshot.status === 'done' || state.snapshot.status === 'closed') {
        expect(state.snapshot.delivery?.mergeReceipt?.merged).toBe(true);
      }
    }
  });

  it('非正整数/NaN 的 runs 不生成语料也不抛错', () => {
    for (const runs of [0, -3, NaN]) {
      expect(buildRunSeedFixtures({ runs, seed: 1 })).toEqual([]);
    }
  });
});

describe('summarizeSeedFixtures', () => {
  it('空输入给出零值摘要', () => {
    expect(summarizeSeedFixtures([])).toEqual({
      runs: 0, totalBytes: 0, perRun: { mean: 0, p50: 0, p95: 0, max: 0, min: 0 },
    });
  });

  it('统计与 fixtures 自洽，分位数有序', () => {
    const fixtures = buildRunSeedFixtures({ runs: 30, seed: 11 });
    const summary = summarizeSeedFixtures(fixtures);
    expect(summary.runs).toBe(30);
    expect(summary.totalBytes).toBe(fixtures.reduce((sum, f) => sum + f.bytes, 0));
    expect(summary.perRun.mean).toBe(Math.round(summary.totalBytes / 30));
    const { min, p50, p95, max } = summary.perRun;
    expect(min).toBeLessThanOrEqual(p50);
    expect(p50).toBeLessThanOrEqual(p95);
    expect(p95).toBeLessThanOrEqual(max);
  });
});

describe('writeRunSeedFixtures / readFixtureState / statePathFor', () => {
  it('落盘位置为 dataDir/workunits/runs/<id>/state.json，读回内容与语料一致', async () => {
    const dataDir = join(tmpHome(), 'data');
    const fixtures = buildRunSeedFixtures({ runs: 4, seed: 3 });
    const core = createFileStoreCore(dataDir);
    await writeRunSeedFixtures(core, fixtures);

    for (const f of fixtures) {
      expect(statePathFor(dataDir, f.runId)).toBe(join(dataDir, 'workunits', 'runs', f.runId, 'state.json'));
      expect(readFixtureState(dataDir, f.runId)).toEqual(JSON.parse(f.stateJson));
    }
  });

  it('seedRunStateDataDir 的语料经 RunStateStore.scan 全量通过 fail-closed 校验', async () => {
    const dataDir = join(tmpHome(), 'data');
    const { core, fixtures, summary } = await seedRunStateDataDir(dataDir, { runs: 12, seed: 21 });
    expect(summary.runs).toBe(12);
    expect(fixtureRunIds(fixtures)).toHaveLength(12);
    const scanned = await new RunStateStore({ core }).scan();
    expect(scanned.map(s => s.runId).sort()).toEqual(fixtureRunIds(fixtures).sort());
  });
});
