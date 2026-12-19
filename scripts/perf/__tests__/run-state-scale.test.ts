import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RunStateStore } from '../../../packages/studio-shared/src/run-state/run-state-store.js';
import { createFileStoreCore } from '../../../packages/studio-shared/src/file-io.js';
import {
  buildRunSeedFixtures,
  seedRunStateDataDir,
  summarizeSeedFixtures,
} from '../lib/run-state-seed.js';
import { createSpies, DEFAULT_RUN_STATE_SCALE, evaluateRunStateScaleReport, parseRunStateScaleArgs, type RunStateScaleReport } from '../run-state-scale.js';

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function tmpHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'perf-run-state-test-'));
  homes.push(home);
  return home;
}

describe('buildRunSeedFixtures', () => {
  it('固定种子字节级确定性；换种子则不同', () => {
    const a = buildRunSeedFixtures({ runs: 50, seed: 7 });
    const b = buildRunSeedFixtures({ runs: 50, seed: 7 });
    const c = buildRunSeedFixtures({ runs: 50, seed: 8 });
    expect(a.map(f => f.stateJson)).toEqual(b.map(f => f.stateJson));
    expect(a.map(f => f.stateJson)).not.toEqual(c.map(f => f.stateJson));
    expect(a).toHaveLength(50);
  });

  it('真实形态：多 Attempt / 长 StepRecord / Wait / Effect+Receipt / outbox / Mandate / done 带 mergeReceipt', () => {
    const fixtures = buildRunSeedFixtures({ runs: 400, seed: 20261212 });
    const parsed = fixtures.map(f => JSON.parse(f.stateJson));
    const snapshots = parsed.map((state: any) => state.snapshot);

    const multiAttempt = snapshots.filter((s: any) => (s.assignments ?? []).length >= 2);
    expect(multiAttempt.length).toBeGreaterThan(0);
    const withSteps = snapshots.filter((s: any) => (s.stepRecords ?? []).some((r: any) => r.commands.length >= 2 && r.result.length > 100));
    expect(withSteps.length).toBeGreaterThan(0);
    const withWait = snapshots.filter((s: any) => s.wait?.waitingForInput === true);
    expect(withWait.length).toBeGreaterThan(0);
    const withEffects = snapshots.filter((s: any) => (s.effects ?? []).length > 0);
    expect(withEffects.length).toBeGreaterThan(0);
    for (const s of withEffects) {
      const effectIds = new Set((s.effects as any[]).map(e => e.id));
      for (const receipt of (s.effectReceipts ?? []) as any[]) {
        expect(effectIds.has(receipt.effectId)).toBe(true);
      }
    }
    for (const state of parsed) {
      expect(state.outbox.some((e: any) => e.kind === 'workunit.created')).toBe(true);
      expect(state.snapshot.mandate?.workUnitId).toBe(state.runId);
      expect(state.revision).toBeGreaterThanOrEqual(1);
    }
    const done = snapshots.filter((s: any) => s.status === 'done' || s.status === 'closed');
    expect(done.length).toBeGreaterThan(0);
    for (const s of done) expect(s.delivery?.mergeReceipt?.merged).toBe(true);
  });

  it('种子字节统计与 fixture 一致', () => {
    const fixtures = buildRunSeedFixtures({ runs: 100, seed: 1 });
    const summary = summarizeSeedFixtures(fixtures);
    expect(summary.runs).toBe(100);
    expect(summary.totalBytes).toBe(fixtures.reduce((sum, f) => sum + f.bytes, 0));
    expect(summary.perRun.mean).toBeGreaterThan(500);
  });
});

describe('seedRunStateDataDir', () => {
  it('落盘后经 RunStateStore.scan 全量可读且 fail-closed 校验通过', async () => {
    const home = tmpHome();
    const dataDir = join(home, 'data');
    const { fixtures, summary } = await seedRunStateDataDir(dataDir, { runs: 120, seed: 42 });
    const store = new RunStateStore({ core: createFileStoreCore(dataDir) });
    const scanned = await store.scan();
    expect(scanned).toHaveLength(120);
    expect(summary.runs).toBe(fixtures.length);
    const listed = await store.list();
    expect(listed).toHaveLength(120);
  });
});

describe('parseRunStateScaleArgs', () => {
  it('默认 1k 档；保留 10k 规模档可显式指定', () => {
    expect(parseRunStateScaleArgs([])).toMatchObject({ runs: 1000, seed: DEFAULT_RUN_STATE_SCALE.seed });
    expect(parseRunStateScaleArgs(['--runs', '10000'])).toMatchObject({ runs: 10000 });
    expect(parseRunStateScaleArgs(['--runs', '1000', '--skip-server', '--repeats', '3'])).toMatchObject({
      runs: 1000, skipServer: true, repeats: 3,
    });
  });

  it('非法参数 fail-closed', () => {
    expect(() => parseRunStateScaleArgs(['--runs', '0'])).toThrow(/正整数/);
    expect(() => parseRunStateScaleArgs(['--bogus'])).toThrow(/未知参数/);
  });
});

describe('evaluateRunStateScaleReport', () => {
  function report(ok: boolean): RunStateScaleReport {
    return {
      version: 1, dataDisclaimer: '真实形态合成数据，非实测真实历史。',
      scale: { runs: 1000, seed: 1 },
      seedSummary: { runs: 1000, totalBytes: 1, perRun: { mean: 1, p50: 1, p95: 1, max: 1, min: 1 } },
      environment: { node: 'v22', platform: 'linux', arch: 'x64', cpus: 4, totalMemMb: 3723, loadAvg: [1, 2, 3] },
      phases: {
        coldScan: { wallMs: 1, rssBeforeMb: 1, rssAfterMb: 1, runCount: 1000, stateReads: 1000, stateReadBytes: 1 },
        list: { coldMs: 1, warm: { p50: 1e6, p95: 1e6, max: 1e6 }, rssPeakMb: 1 },
        directoryStampProbe: { p50: 1, p95: 1, max: 1, note: '' },
        serialUpdates: { ops: { p50: 1e6, p95: 1e6, max: 1e6 }, lockWaitMs: { p50: 1, p95: 1, max: 1 }, stateBytesWritten: 1, logicalDeltaBytes: 1, writeAmplification: 1, indexBytesWritten: 1 },
        concurrentReadWrite: { reads: { p50: 1e6, p95: 1e6, max: 1e6 }, writes: { p50: 1e6, p95: 1e6, max: 1e6 }, lockWaitMs: { p50: 1, p95: 1, max: 1 }, readCount: 1, writeCount: 1 },
        restartRecovery: { scanMs: 1, firstListMs: 1, runCount: 1000, rssBeforeMb: 1, rssAfterMb: 1, stateReads: 0, stateReadBytes: 0 },
        zeroChangeScan: { scanMs: 1, stateReads: 0, stateReadBytes: 0, rssAfterMb: 1 },
        server: null,
      },
      referenceBudgets: { readP50Ms: 50, readP95Ms: 100, writeP50Ms: 150, writeP95Ms: 300, sseP50Ms: 50, sseP95Ms: 100, coldStartBudgetMs: 10_000 },
      correctness: [{ name: 'list count', ok }],
      observations: [],
    };
  }

  it('指标再离谱也不判红（只诊断）；correctness 失败才 fail', () => {
    expect(evaluateRunStateScaleReport(report(true))).toEqual([]);
    expect(evaluateRunStateScaleReport(report(false))).toEqual(['list count']);
  });
});

describe('createSpies', () => {
  it('采 lockWait 与 runs/ 写入字节；字节口径与落盘序列化（缩进 JSON）一致，非 runs 路径不计', async () => {
    const dataDir = join(tmpHome(), 'data');
    const core = createFileStoreCore(dataDir);
    const spies = createSpies(`${sep}runs${sep}`);
    spies.install(core);

    await core.base.withLock(join(dataDir, 'workunits', 'lock'), async () => {});
    expect(spies.lockWaitMs).toHaveLength(1);
    expect(spies.lockWaitMs[0]).toBeGreaterThanOrEqual(0);

    const value = { a: 1, b: { c: [2, 3] } };
    await core.base.writeJsonAtomic(join(dataDir, 'workunits', 'runs', 'wu-perf-0', 'state.json'), value);
    expect(spies.runStateBytesWritten).toBe(Buffer.byteLength(JSON.stringify(value, null, 2)));

    await core.base.writeJsonAtomic(join(dataDir, 'workunits', 'other', 'index.json'), value);
    expect(spies.runStateBytesWritten).toBe(Buffer.byteLength(JSON.stringify(value, null, 2)));

    await core.base.writeJsonAtomic(join(dataDir, 'workunits', 'runs', 'wu-perf-0', 'raw.txt'), 'plain');
    expect(spies.runStateBytesWritten).toBe(Buffer.byteLength(JSON.stringify(value, null, 2)) + 5);
  });
});
