/**
 * M7 性能测量：v12 RunStateStore 规模基线（2026-12-12，计划 2026-12-public-contract-and-module-dependency-refactor.md M7）。
 *
 * 数据 = 「真实形态合成数据」（lib/run-state-seed.ts）：形状按 v12 协议合成、固定种子可复现，
 * 不是实测真实历史。测量口径全部沿用 scripts/perf 隔离纪律（临时 STUDIO_HOME、回环空闲端口、
 * node 直跑 tsx、不读真实数据/凭证）。
 *
 * 覆盖 M7 要求的测量项：
 *   directoryStamp/list（冷/热）· 整份快照写入字节与写放大 · 串行队列 lockWait ·
 *   连续更新 · 并发读写 · 冷启动 scan/恢复（进程内新实例 + 真实 API 进程）· RSS · SSE。
 *
 * 判定口径：本报告所有时延/字节/RSS 指标只诊断不判红；gate-thresholds.json 的既有预算
 * 仅作参照列印在 Markdown 对照区，不据此 fail。correctness（种子可见、scan/list 计数、
 * SSE 全收）仍硬校验。本脚本不产生任何存储/调度优化动作，超预算项只记录观察值。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { summarize, type Summary } from './lib/stats.js';
import { scenarioBudgets } from './lib/thresholds.js';
import { seedRunStateDataDir, buildRunSeedFixtures, writeRunSeedFixtures, summarizeSeedFixtures, type SeedSummary } from './lib/run-state-seed.js';
import { startServer, stopServer, waitReady, readServerTelemetry, removeTempHome, type ServerHandle } from './lib/server.js';

export interface RunStateScaleOptions {
  runs: number;
  seed: number;
  repeats: number;
  hotRuns: number;
  updateOps: number;
  readers: number;
  writers: number;
  mixedRounds: number;
  sseClients: number;
  sseRounds: number;
  skipServer: boolean;
  out?: string;
  quiet?: boolean;
}

export const DEFAULT_RUN_STATE_SCALE = {
  runs: 1000, seed: 20261212, repeats: 5, hotRuns: 32, updateOps: 64,
  readers: 4, writers: 4, mixedRounds: 8, sseClients: 2, sseRounds: 10, skipServer: false,
} as const;

export interface Distribution { p50: number; p95: number; max: number }

export interface RunStateScaleReport {
  version: 1;
  /** 合成数据声明：真实形态合成，非实测真实历史。 */
  dataDisclaimer: string;
  scale: { runs: number; seed: number };
  seedSummary: SeedSummary;
  environment: {
    node: string; platform: string; arch: string; cpus: number; totalMemMb: number; loadAvg: number[];
  };
  /** 全部诊断指标：只记录观察值，不判红。 */
  phases: {
    coldScan: { wallMs: number; rssBeforeMb: number; rssAfterMb: number; runCount: number; stateReads: number; stateReadBytes: number };
    list: { coldMs: number; warm: Distribution; rssPeakMb: number };
    directoryStampProbe: Distribution & { note: string };
    serialUpdates: {
      ops: Distribution; lockWaitMs: Distribution;
      stateBytesWritten: number; logicalDeltaBytes: number; writeAmplification: number;
      indexBytesWritten: number;
    };
    concurrentReadWrite: {
      reads: Distribution; writes: Distribution; lockWaitMs: Distribution;
      readCount: number; writeCount: number;
    };
    restartRecovery: {
      scanMs: number; firstListMs: number; runCount: number;
      rssBeforeMb: number; rssAfterMb: number;
      stateReads: number; stateReadBytes: number;
    };
    zeroChangeScan: { scanMs: number; stateReads: number; stateReadBytes: number; rssAfterMb: number };
    m3Index: {
      indexesBytes: number;
      warmSummaryList: Distribution;
      warmRunDirStats: number;
      pagedList: { limit: number; total: number; hydratedRuns: number };
    };
    server: null | {
      coldStartMs: number; readyMs: number;
      workUnitsVisible: number;
      sse: { rounds: Distribution; allReceived: boolean; samples: number };
      telemetry: { readBytes: number; parsedLines: number; cacheMisses: number; rssPeakMb: number; eventLoopMaxMs: number };
    };
  };
  /** gate-thresholds 既有预算，仅参照。 */
  referenceBudgets: { readP50Ms: number; readP95Ms: number; writeP50Ms: number; writeP95Ms: number; sseP50Ms: number; sseP95Ms: number; coldStartBudgetMs: number };
  correctness: Array<{ name: string; ok: boolean; detail?: string }>;
  observations: string[];
}

function dist(samples: number[]): Distribution {
  const s: Summary = summarize(samples);
  return { p50: s.p50, p95: s.p95, max: s.max };
}

function rssMb(): number {
  return Math.round(process.memoryUsage().rss / 1024 / 1024 * 10) / 10;
}

function positive(raw: string | undefined, flag: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${flag} 须为正整数`);
  return value;
}

export function parseRunStateScaleArgs(argv: string[]): RunStateScaleOptions {
  const opts: RunStateScaleOptions = { ...DEFAULT_RUN_STATE_SCALE };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--runs') opts.runs = positive(argv[++i], flag);
    else if (flag === '--seed') opts.seed = positive(argv[++i], flag);
    else if (flag === '--repeats') opts.repeats = positive(argv[++i], flag);
    else if (flag === '--hot-runs') opts.hotRuns = positive(argv[++i], flag);
    else if (flag === '--update-ops') opts.updateOps = positive(argv[++i], flag);
    else if (flag === '--readers') opts.readers = positive(argv[++i], flag);
    else if (flag === '--writers') opts.writers = positive(argv[++i], flag);
    else if (flag === '--mixed-rounds') opts.mixedRounds = positive(argv[++i], flag);
    else if (flag === '--sse-clients') opts.sseClients = positive(argv[++i], flag);
    else if (flag === '--sse-rounds') opts.sseRounds = positive(argv[++i], flag);
    else if (flag === '--skip-server') opts.skipServer = true;
    else if (flag === '--out') opts.out = argv[++i];
    else if (flag === '--quiet') opts.quiet = true;
    else throw new Error(`未知参数：${flag}`);
  }
  return opts;
}

export function evaluateRunStateScaleReport(report: RunStateScaleReport): string[] {
  const failures: string[] = [];
  for (const item of report.correctness) if (!item.ok) failures.push(item.name);
  return failures;
}

/** 与 RunStateStore.directoryStamp 同形状的手写探针：只作 directoryStamp 成本的诊断参考，不测产品私有方法。 */
async function directoryStampProbe(runsDir: string): Promise<number> {
  const start = performance.now();
  const entries = await fs.promises.readdir(runsDir, { withFileTypes: true });
  const names = entries.filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => e.name).sort();
  await Promise.all(names.map(name => fs.promises.stat(path.join(runsDir, name), { bigint: true })));
  await fs.promises.stat(runsDir, { bigint: true });
  return performance.now() - start;
}

interface Spies {
  lockWaitMs: number[];
  runStateBytesWritten: number;
  indexBytesWritten: number;
  install(core: { base: { withLock: Function; writeJsonAtomic: Function } }): void;
}

/** 包装 core.base 的 withLock / writeJsonAtomic，采集锁等待与 runs/ 目录、indexes/ 目录写入字节（诊断用 spy）。 */
export function createSpies(runsDirMarker: string, indexDirMarker = `${path.sep}indexes${path.sep}`): Spies {
  const lockWaitMs: number[] = [];
  const spies: Spies = { lockWaitMs, runStateBytesWritten: 0, indexBytesWritten: 0, install: () => {} };
  spies.install = (core: any) => {
    const withLock = core.base.withLock.bind(core.base);
    core.base.withLock = (lockDir: string, fn: () => Promise<unknown>, timeoutMs?: number, options?: unknown) => {
      const started = performance.now();
      return withLock(lockDir, async () => { lockWaitMs.push(performance.now() - started); return fn(); }, timeoutMs, options);
    };
    const writeJsonAtomic = core.base.writeJsonAtomic.bind(core.base);
    core.base.writeJsonAtomic = (filePath: string, value: unknown, opts?: unknown) => {
      // 与 writeJsonAtomic 落盘序列化同口径（JSON.stringify(value, null, 2)），否则写入字节被低估。
      const bytes = Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value, null, 2));
      if (String(filePath).includes(runsDirMarker)) spies.runStateBytesWritten += bytes;
      if (String(filePath).includes(indexDirMarker)) spies.indexBytesWritten += bytes;
      return writeJsonAtomic(filePath, value, opts);
    };
  };
  return spies;
}

async function timed(samples: number[], fn: () => Promise<unknown>): Promise<void> {
  const start = performance.now();
  await fn();
  samples.push(performance.now() - start);
}

/** 包装 fs.promises.readFile，统计 runs/<runId>/state.json 的读取个数与字节数（M2 增量启动读量诊断）。 */
async function spyStateReads<T>(runsDir: string, fn: () => Promise<T>): Promise<{ result: T; stateReads: number; stateReadBytes: number }> {
  const realRead = fs.promises.readFile.bind(fs.promises);
  let stateReads = 0;
  let stateReadBytes = 0;
  fs.promises.readFile = (async (target: fs.PathLike, options?: unknown) => {
    const p = String(target);
    const isState = path.dirname(path.dirname(p)) === runsDir && path.basename(p) === 'state.json';
    const result = await realRead(target, options as never);
    if (isState) {
      stateReads++;
      stateReadBytes += typeof result === 'string' ? Buffer.byteLength(result) : result.byteLength;
    }
    return result;
  }) as typeof fs.promises.readFile;
  try {
    return { result: await fn(), stateReads, stateReadBytes };
  } finally {
    fs.promises.readFile = realRead;
  }
}

async function httpJson(baseUrl: string, route: string, init?: RequestInit): Promise<any> {
  const res = await fetch(`${baseUrl}${route}`, init);
  const body = await res.json();
  if (!res.ok) throw new Error(`${init?.method ?? 'GET'} ${route} → ${res.status}: ${JSON.stringify(body)}`);
  return body;
}

async function measureSse(baseUrl: string, clientCount: number, rounds: number): Promise<{ samples: number[]; allReceived: boolean }> {
  const clients = await Promise.all(Array.from({ length: clientCount }, async () => {
    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/api/v1/events/stream?topics=workunits`, { signal: controller.signal });
    if (!res.ok || !res.body) throw new Error(`SSE 连接失败 ${res.status}`);
    const seen = new Set<string>();
    const pump = (async () => {
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index: number;
        while ((index = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const data = frame.split('\n').find(line => line.startsWith('data: '));
          if (!data) continue;
          try {
            const event = JSON.parse(data.slice(6));
            const id = event.data?.workunit?.id ?? event.data?.id;
            if (event.event_type === 'workunit.created' && id) seen.add(id);
          } catch { /* heartbeat */ }
        }
      }
    })();
    return { controller, seen, pump };
  }));
  await new Promise(r => setTimeout(r, 300));
  const samples: number[] = [];
  let allReceived = true;
  try {
    for (let i = 0; i < rounds; i++) {
      const started = performance.now();
      const body = await httpJson(baseUrl, '/api/v1/workunits', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scope: `perf-run-state-sse-${Date.now()}-${i}`, type: 'task', channelId: 'perf-channel' }),
      });
      const id = body.data.id;
      const deadline = Date.now() + 15_000;
      while (!clients.every(client => client.seen.has(id)) && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
      const received = clients.every(client => client.seen.has(id));
      allReceived &&= received;
      samples.push(performance.now() - started);
    }
  } finally {
    for (const client of clients) {
      client.controller.abort();
      await client.pump.catch(() => {});
    }
  }
  return { samples, allReceived };
}

export async function runRunStateScale(opts: RunStateScaleOptions): Promise<RunStateScaleReport> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-perf-run-state-'));
  const log = (message: string) => { if (!opts.quiet) console.error(`[perf-run-state] ${message}`); };
  const dataDir = path.join(home, 'data');
  fs.mkdirSync(path.join(home, 'logs'), { recursive: true });
  const report: RunStateScaleReport = {
    version: 1,
    dataDisclaimer: '真实形态合成数据（固定种子可复现），非实测真实历史。',
    scale: { runs: opts.runs, seed: opts.seed },
    seedSummary: { runs: 0, totalBytes: 0, perRun: { mean: 0, p50: 0, p95: 0, max: 0, min: 0 } },
    environment: {
      node: process.version, platform: process.platform, arch: process.arch,
      cpus: os.cpus().length, totalMemMb: Math.round(os.totalmem() / 1024 / 1024),
      loadAvg: os.loadavg().map(v => Math.round(v * 100) / 100),
    },
    phases: {
      coldScan: { wallMs: 0, rssBeforeMb: 0, rssAfterMb: 0, runCount: 0, stateReads: 0, stateReadBytes: 0 },
      list: { coldMs: 0, warm: { p50: 0, p95: 0, max: 0 }, rssPeakMb: 0 },
      directoryStampProbe: { p50: 0, p95: 0, max: 0, note: '同形状手写探针（readdir+stat 每 Run 目录），仅诊断参考' },
      serialUpdates: { ops: { p50: 0, p95: 0, max: 0 }, lockWaitMs: { p50: 0, p95: 0, max: 0 }, stateBytesWritten: 0, logicalDeltaBytes: 0, writeAmplification: 0, indexBytesWritten: 0 },
      concurrentReadWrite: {
        reads: { p50: 0, p95: 0, max: 0 }, writes: { p50: 0, p95: 0, max: 0 },
        lockWaitMs: { p50: 0, p95: 0, max: 0 }, readCount: 0, writeCount: 0,
      },
      restartRecovery: {
        scanMs: 0, firstListMs: 0, runCount: 0,
        rssBeforeMb: 0, rssAfterMb: 0, stateReads: 0, stateReadBytes: 0,
      },
      zeroChangeScan: { scanMs: 0, stateReads: 0, stateReadBytes: 0, rssAfterMb: 0 },
      m3Index: {
        indexesBytes: 0,
        warmSummaryList: { p50: 0, p95: 0, max: 0 },
        warmRunDirStats: 0,
        pagedList: { limit: 10, total: 0, hydratedRuns: 0 },
      },
      server: null,
    },
    referenceBudgets: {
      readP50Ms: scenarioBudgets.readP50Ms, readP95Ms: scenarioBudgets.readP95Ms,
      writeP50Ms: scenarioBudgets.writeP50Ms, writeP95Ms: scenarioBudgets.writeP95Ms,
      sseP50Ms: scenarioBudgets.sseP50Ms, sseP95Ms: scenarioBudgets.sseP95Ms,
      coldStartBudgetMs: 10_000,
    },
    correctness: [],
    observations: [],
  };
  let server: ServerHandle | null = null;
  let completed = false;
  try {
    process.env.STUDIO_HOME = home;
    process.env.STUDIO_DATA_DIR = dataDir;
    process.env.STUDIO_EVENTS_FILE = path.join(home, 'logs', 'studio-events.jsonl');
    const { runMigrations, applyV13BoundedRunStateMigration } = await import('../../packages/studio-shared/src/migrations/index.js');
    const { createFileStoreCore } = await import('../../packages/studio-shared/src/file-io.js');
    const { WorkUnitStore } = await import('../../apps/api/src/modules/workunit/persistence.js');
    const { WorkUnitQueryService } = await import('../../apps/api/src/modules/workunit/workunit-query.js');
    const { ChannelConfigStore } = await import('../../apps/api/src/modules/channels/persistence.js');

    log(`合成 ${opts.runs} 条 v12 Run（真实形态合成数据，seed=${opts.seed}）`);
    await runMigrations(home);
    const fixtures = buildRunSeedFixtures({ runs: opts.runs, seed: opts.seed });
    const seed = summarizeSeedFixtures(fixtures);
    report.seedSummary = seed;
    const core = createFileStoreCore(dataDir);
    await writeRunSeedFixtures(core, fixtures);
    // M3：种子经 v13 迁移拆为有界 state.json + attempts/steps/receipts JSONL
    await applyV13BoundedRunStateMigration(home);
    const now = Date.now();
    await new ChannelConfigStore(core).create({
      id: 'perf-channel', name: '#perf', type: 'rnd', defaultPath: null,
      discordChannelId: null, discordWebhookUrl: null, members: '["role-loop"]',
      createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(),
    });
    log(`种子落盘：${seed.runs} runs / ${(seed.totalBytes / 1024 / 1024).toFixed(1)} MiB，均值 ${seed.perRun.mean} B/run`);

    // ── 进程内冷启动 scan（全新 store 实例 = 无内存索引）──
    const store = new WorkUnitStore(core, { leaseFlushIntervalMs: 0 });
    const spies = createSpies(`${path.sep}runs${path.sep}`);
    spies.install(core);
    report.phases.coldScan.rssBeforeMb = rssMb();
    const scanStart = performance.now();
    const coldScan = await spyStateReads(store.runStates.runsDir, () => store.runStates.scan());
    const scanned = coldScan.result;
    report.phases.coldScan = {
      wallMs: Math.round(performance.now() - scanStart),
      rssBeforeMb: report.phases.coldScan.rssBeforeMb,
      rssAfterMb: rssMb(),
      runCount: scanned.length,
      stateReads: coldScan.stateReads,
      stateReadBytes: coldScan.stateReadBytes,
    };
    report.correctness.push({ name: 'cold scan count', ok: scanned.length === opts.runs, detail: `${scanned.length}/${opts.runs}` });

    // ── list：冷（scan 后首读）/ 热（每轮含 directoryStamp + 全量克隆）──
    const coldListStart = performance.now();
    const listed = await store.getIndex();
    report.phases.list.coldMs = Math.round((performance.now() - coldListStart) * 10) / 10;
    report.correctness.push({ name: 'list count', ok: listed.length === opts.runs, detail: `${listed.length}/${opts.runs}` });
    let rssPeak = rssMb();
    const warmSamples: number[] = [];
    for (let r = 0; r < opts.repeats; r++) {
      await timed(warmSamples, () => store.getIndex());
      rssPeak = Math.max(rssPeak, rssMb());
    }
    report.phases.list.warm = dist(warmSamples);
    report.phases.list.rssPeakMb = rssPeak;

    // ── directoryStamp 同形状探针 ──
    const stampSamples: number[] = [];
    for (let r = 0; r < opts.repeats; r++) await timed(stampSamples, () => directoryStampProbe(store.runStates.runsDir));
    report.phases.directoryStampProbe = { ...dist(stampSamples), note: report.phases.directoryStampProbe.note };

    // ── 连续更新：串行队列 + lockWait + 整份快照写放大 ──
    const hotIds = fixtures.slice(0, Math.min(opts.hotRuns, fixtures.length)).map(f => f.runId);
    const serialSamples: number[] = [];
    const lockStart = spies.lockWaitMs.length;
    const indexWriteStart = spies.indexBytesWritten;
    const changesPath = path.join(dataDir, 'workunits', 'indexes', 'changes.jsonl');
    const changesSizeStart = fs.existsSync(changesPath) ? fs.statSync(changesPath).size : 0;
    const logicalDelta = Buffer.byteLength(JSON.stringify({ count: 1 }));
    let op = 0;
    for (const id of hotIds) {
      for (let u = 0; u < Math.ceil(opts.updateOps / hotIds.length); u++) {
        await timed(serialSamples, () => store.updateMetadata(id, current => ({ ...current, count: (current.count as number) ?? 0, countTick: op++ })));
      }
    }
    const serialLock = spies.lockWaitMs.slice(lockStart);
    const written = spies.runStateBytesWritten;
    const changesSizeEnd = fs.existsSync(changesPath) ? fs.statSync(changesPath).size : 0;
    const indexBytesWritten = spies.indexBytesWritten - indexWriteStart + Math.max(0, changesSizeEnd - changesSizeStart);
    report.phases.serialUpdates = {
      ops: dist(serialSamples),
      lockWaitMs: dist(serialLock),
      stateBytesWritten: written,
      logicalDeltaBytes: logicalDelta * serialSamples.length,
      writeAmplification: Math.round((written / (logicalDelta * serialSamples.length)) * 100) / 100,
      indexBytesWritten,
    };
    const verify = (await store.getIndex({ id: hotIds[0] }))[0];
    report.correctness.push({ name: 'serial updates persisted', ok: JSON.parse(verify.metadata ?? '{}').countTick !== undefined });

    // ── M3 可重建摘要索引：索引体积、热摘要查询零逐 Run stat、分页只重组页内 Run ──
    const indexesDir = path.join(dataDir, 'workunits', 'indexes');
    report.phases.m3Index.indexesBytes = fs.readdirSync(indexesDir)
      .reduce((sum, f) => sum + fs.statSync(path.join(indexesDir, f)).size, 0);
    const statSpy = async <T>(fn: () => Promise<T>): Promise<{ result: T; runDirStats: number; historyReads: Set<string> }> => {
      const realStat = fs.promises.stat.bind(fs.promises);
      const realRead = fs.promises.readFile.bind(fs.promises);
      let runDirStats = 0;
      const historyReads = new Set<string>();
      fs.promises.stat = (async (target: fs.PathLike, options?: object) => {
        if (path.dirname(String(target)) === store.runStates.runsDir) runDirStats++;
        return realStat(target, options as never);
      }) as typeof fs.promises.stat;
      fs.promises.readFile = (async (target: fs.PathLike, options?: unknown) => {
        const p = String(target);
        if (p.includes(`${path.sep}runs${path.sep}`) && p.endsWith('.jsonl')) historyReads.add(path.basename(path.dirname(p)));
        return realRead(target, options as never);
      }) as typeof fs.promises.readFile;
      try {
        return { result: await fn(), runDirStats, historyReads };
      } finally {
        fs.promises.stat = realStat;
        fs.promises.readFile = realRead;
      }
    };
    const summarySamples: number[] = [];
    for (let r = 0; r < opts.repeats; r++) {
      const { result, runDirStats } = await statSpy(async () => {
        const start = performance.now();
        const res = await store.querySummaries({}, { page: 1, limit: 20 });
        summarySamples.push(performance.now() - start);
        return res;
      });
      report.phases.m3Index.warmRunDirStats += runDirStats;
      if (r === 0) report.correctness.push({ name: 'm3 summary query count', ok: result.total === opts.runs, detail: `${result.total}/${opts.runs}` });
    }
    report.phases.m3Index.warmSummaryList = dist(summarySamples);
    const { result: pagedResult, historyReads: pagedHistoryReads } = await statSpy(() =>
      new WorkUnitQueryService(null as never, store).list({ limit: 10 }));
    report.phases.m3Index.pagedList = {
      limit: 10, total: pagedResult.total, hydratedRuns: pagedHistoryReads.size,
    };
    report.correctness.push({
      name: 'm3 paged list hydrates only page runs',
      ok: pagedResult.total === opts.runs && pagedHistoryReads.size <= 10,
      detail: `total=${pagedResult.total} hydrated=${pagedHistoryReads.size}`,
    });

    // ── 并发读写：readers 全量 list / 点查，writers 更新不同 hot run ──
    const readSamples: number[] = [];
    const writeSamples: number[] = [];
    const mixedLockStart = spies.lockWaitMs.length;
    const writerIds = hotIds.slice(0, Math.min(opts.writers, hotIds.length));
    const readerIds = fixtures.slice(-Math.min(opts.readers, fixtures.length)).map(f => f.runId);
    let stampInstabilityEvents = 0;
    // 并发写会改目录代际，list() 因此触发重扫；代际持续不稳时 RunStateStore fail-closed 抛错。
    // 读侧按「后续请求」语义重试（至多 2 次），事件数进 observations 诊断。
    const readOnce = (worker: number, round: number) => round % 2 === 0
      ? store.getIndex()
      : store.getIndex({ id: readerIds[worker % readerIds.length] });
    const readWorker = async (worker: number) => {
      for (let round = 0; round < opts.mixedRounds; round++) {
        const started = performance.now();
        for (let attempt = 0; ; attempt++) {
          try {
            await readOnce(worker, round);
            break;
          } catch (error) {
            if (attempt >= 2 || !(error instanceof Error) || !error.message.includes('consistent snapshot')) throw error;
            stampInstabilityEvents++;
          }
        }
        readSamples.push(performance.now() - started);
      }
    };
    const writeWorker = async (worker: number) => {
      for (let round = 0; round < opts.mixedRounds; round++) {
        await timed(writeSamples, () => store.updateMetadata(writerIds[worker % writerIds.length], current => ({ ...current, mixed: round })));
      }
    };
    await Promise.all([
      ...Array.from({ length: opts.readers }, (_, w) => readWorker(w)),
      ...Array.from({ length: opts.writers }, (_, w) => writeWorker(w)),
    ]);
    report.phases.concurrentReadWrite = {
      reads: dist(readSamples), writes: dist(writeSamples),
      lockWaitMs: dist(spies.lockWaitMs.slice(mixedLockStart)),
      readCount: readSamples.length, writeCount: writeSamples.length,
    };
    if (stampInstabilityEvents > 0) {
      report.observations.push(`并发读遇目录代际不稳触发重扫 ${stampInstabilityEvents} 次（RunStateStore fail-closed 口径，读侧重试后成功）。`);
    }

    // ── 重启恢复：再建全新 store 实例（同进程，模拟进程重启后的增量 scan/首读）──
    const restartStore = new WorkUnitStore(createFileStoreCore(dataDir), { leaseFlushIntervalMs: 0 });
    const restartRssBefore = rssMb();
    const restartScanStart = performance.now();
    const restartScan = await spyStateReads(restartStore.runStates.runsDir, () => restartStore.runStates.scan());
    const restartScanMs = performance.now() - restartScanStart;
    const restartListStart = performance.now();
    await restartStore.getIndex();
    const restartTotal = (await restartStore.runStates.listIndexedSummaries()).length;
    report.phases.restartRecovery = {
      scanMs: Math.round(restartScanMs),
      firstListMs: Math.round((performance.now() - restartListStart) * 10) / 10,
      runCount: restartTotal,
      rssBeforeMb: restartRssBefore,
      rssAfterMb: rssMb(),
      stateReads: restartScan.stateReads,
      stateReadBytes: restartScan.stateReadBytes,
    };
    report.correctness.push({
      name: 'restart incremental scan reads no state files',
      ok: restartScan.stateReads === 0 && restartTotal === opts.runs,
      detail: `stateReads=${restartScan.stateReads} runs=${restartTotal}/${opts.runs}`,
    });
    // ── 零变化二次启动：又一个全新 store 实例，只读索引 checkpoint + 增量尾 ──
    const zeroStore = new WorkUnitStore(createFileStoreCore(dataDir), { leaseFlushIntervalMs: 0 });
    const zeroScanStart = performance.now();
    const zeroScan = await spyStateReads(zeroStore.runStates.runsDir, () => zeroStore.runStates.scan());
    report.phases.zeroChangeScan = {
      scanMs: Math.round(performance.now() - zeroScanStart),
      stateReads: zeroScan.stateReads,
      stateReadBytes: zeroScan.stateReadBytes,
      rssAfterMb: rssMb(),
    };
    report.correctness.push({
      name: 'zero-change startup reads no state files',
      ok: zeroScan.stateReads === 0 && (await zeroStore.runStates.listIndexedSummaries()).length === opts.runs,
      detail: `stateReads=${zeroScan.stateReads}`,
    });
    report.observations.push('重启恢复与零变化启动为同进程全新 store 实例；真实进程冷启动见 server 段。');

    // ── 真实 API 进程：冷启动（含 reconcile 扫描/续投）+ SSE ──
    if (!opts.skipServer) {
      log('启动隔离 API（冷启动含启动 reconcile scan）');
      server = await startServer({
        studioHome: home, telemetry: true, timeoutMs: 600_000,
        extraEnv: {
          STUDIO_AGENT_LOOP_ENABLED: 'false', PATH: process.env.PATH!, STUDIO_REQUIREMENT_GUARD: 'false',
          STUDIO_CLAIM_FITNESS: 'false', STUDIO_KNOWLEDGE_EXTRACTION: 'false', STUDIO_AUTO_REVIEW: 'false',
        },
      });
      const readyMs = await waitReady(server, 600_000);
      const telemetry = readServerTelemetry(home);
      const wuPage = await httpJson(server.baseUrl, '/api/v1/workunits?limit=1');
      log(`SSE：${opts.sseClients} 客户端 × ${opts.sseRounds} 轮`);
      const sse = await measureSse(server.baseUrl, opts.sseClients, opts.sseRounds);
      report.phases.server = {
        coldStartMs: server.coldStartMs,
        readyMs,
        workUnitsVisible: wuPage.pagination.total,
        sse: { rounds: dist(sse.samples), allReceived: sse.allReceived, samples: sse.samples.length },
        telemetry: {
          readBytes: telemetry.readBytes, parsedLines: telemetry.parsedLines, cacheMisses: telemetry.cacheMisses,
          rssPeakMb: Math.round(telemetry.rssBytes.peak / 1024 / 1024 * 10) / 10,
          eventLoopMaxMs: Math.round(telemetry.eventLoopDelayMs.max * 10) / 10,
        },
      };
      report.correctness.push({ name: 'server sees seeded runs', ok: wuPage.pagination.total >= opts.runs,
        detail: `visible=${wuPage.pagination.total} seeded=${opts.runs}` });
      report.correctness.push({ name: 'SSE all clients received', ok: sse.allReceived });
      await stopServer(server);
      server = null;
    }

    report.observations.push('全部时延/字节/RSS 指标只诊断不判红；gate-thresholds 预算仅参照。');
    report.observations.push('数据为真实形态合成数据（固定种子），非实测真实历史；本运行不做任何存储/调度优化。');
    completed = true;
    return report;
  } finally {
    if (server) await stopServer(server);
    if (completed) removeTempHome(home);
    else console.error(`[perf-run-state] 失败现场保留：${home}`);
  }
}

export function renderRunStateScaleMarkdown(report: RunStateScaleReport): string {
  const b = report.referenceBudgets;
  const lines: string[] = [
    `## M7 v12 RunState 规模测量（${report.scale.runs} runs，合成数据）`,
    '',
    `数据口径：${report.dataDisclaimer}`,
    `种子：${report.seedSummary.runs} runs / ${(report.seedSummary.totalBytes / 1024 / 1024).toFixed(1)} MiB，` +
      `均值 ${report.seedSummary.perRun.mean} B/run（p50 ${report.seedSummary.perRun.p50} / p95 ${report.seedSummary.perRun.p95} / max ${report.seedSummary.perRun.max}）`,
    `环境：Node ${report.environment.node} / ${report.environment.arch}，${report.environment.cpus} vCPU，` +
      `${report.environment.totalMemMb} MiB RAM，loadAvg ${report.environment.loadAvg.join(' / ')}`,
    '',
    '### 观察值（全部诊断，不判红）',
    '',
    '| 测量项 | p50 | p95 | max | 参照预算 |',
    '|---|---:|---:|---:|---|',
    `| 冷启动 scan（${report.phases.coldScan.runCount} runs，读 state.json ${report.phases.coldScan.stateReads} 个 / ${(report.phases.coldScan.stateReadBytes / 1024 / 1024).toFixed(1)} MiB） | ${report.phases.coldScan.wallMs} ms | — | — | 冷启动 ${b.coldStartBudgetMs} ms（API 进程口径） |`,
    `| list 冷（scan 后首读） | ${report.phases.list.coldMs} ms | — | — | 读 ${b.readP50Ms}/${b.readP95Ms} ms |`,
    `| list 热（含 directoryStamp+全量克隆） | ${report.phases.list.warm.p50.toFixed(1)} ms | ${report.phases.list.warm.p95.toFixed(1)} ms | ${report.phases.list.warm.max.toFixed(1)} ms | 读 ${b.readP50Ms}/${b.readP95Ms} ms |`,
    `| directoryStamp 探针（参考） | ${report.phases.directoryStampProbe.p50.toFixed(1)} ms | ${report.phases.directoryStampProbe.p95.toFixed(1)} ms | ${report.phases.directoryStampProbe.max.toFixed(1)} ms | — |`,
    `| 连续更新（串行） | ${report.phases.serialUpdates.ops.p50.toFixed(1)} ms | ${report.phases.serialUpdates.ops.p95.toFixed(1)} ms | ${report.phases.serialUpdates.ops.max.toFixed(1)} ms | 写 ${b.writeP50Ms}/${b.writeP95Ms} ms |`,
    `| 并发读（${report.phases.concurrentReadWrite.readCount} 样本） | ${report.phases.concurrentReadWrite.reads.p50.toFixed(1)} ms | ${report.phases.concurrentReadWrite.reads.p95.toFixed(1)} ms | ${report.phases.concurrentReadWrite.reads.max.toFixed(1)} ms | 读 ${b.readP50Ms}/${b.readP95Ms} ms |`,
    `| 并发写（${report.phases.concurrentReadWrite.writeCount} 样本） | ${report.phases.concurrentReadWrite.writes.p50.toFixed(1)} ms | ${report.phases.concurrentReadWrite.writes.p95.toFixed(1)} ms | ${report.phases.concurrentReadWrite.writes.max.toFixed(1)} ms | 写 ${b.writeP50Ms}/${b.writeP95Ms} ms |`,
    `| 重启恢复 scan（新实例，增量读 state.json ${report.phases.restartRecovery.stateReads} 个 / ${(report.phases.restartRecovery.stateReadBytes / 1024).toFixed(1)} KiB） | ${report.phases.restartRecovery.scanMs} ms | — | — | — |`,
    `| 重启恢复首读 list（${report.phases.restartRecovery.runCount} runs） | ${report.phases.restartRecovery.firstListMs} ms | — | — | 读 ${b.readP50Ms}/${b.readP95Ms} ms |`,
    `| 零变化二次启动 scan（读 state.json ${report.phases.zeroChangeScan.stateReads} 个 / ${report.phases.zeroChangeScan.stateReadBytes} B） | ${report.phases.zeroChangeScan.scanMs} ms | — | — | — |`,
    `| M3 摘要索引查询（页 20，热） | ${report.phases.m3Index.warmSummaryList.p50.toFixed(1)} ms | ${report.phases.m3Index.warmSummaryList.p95.toFixed(1)} ms | ${report.phases.m3Index.warmSummaryList.max.toFixed(1)} ms | 逐 Run stat=${report.phases.m3Index.warmRunDirStats} |`,
    `| M3 分页列表重组（limit=${report.phases.m3Index.pagedList.limit}） | 重组 Run 数 ${report.phases.m3Index.pagedList.hydratedRuns} | — | — | 索引体积 ${(report.phases.m3Index.indexesBytes / 1024).toFixed(1)} KiB |`,
  ];
  if (report.phases.server) {
    const s = report.phases.server;
    lines.push(
      `| API 冷启动（health 首 200） | ${s.coldStartMs} ms | — | — | 冷启动 ${b.coldStartBudgetMs} ms |`,
      `| API 全量就绪（readyz） | ${s.readyMs} ms | — | — | — |`,
      `| SSE 端到端（${s.sse.samples} 轮） | ${s.sse.rounds.p50.toFixed(1)} ms | ${s.sse.rounds.p95.toFixed(1)} ms | ${s.sse.rounds.max.toFixed(1)} ms | SSE ${b.sseP50Ms}/${b.sseP95Ms} ms |`);
  }
  lines.push(
    '',
    '### 写放大 / 锁等待 / RSS',
    '',
    `- 整份快照写入：${(report.phases.serialUpdates.stateBytesWritten / 1024).toFixed(1)} KiB / ` +
      `逻辑增量 ${report.phases.serialUpdates.logicalDeltaBytes} B → 写放大 ×${report.phases.serialUpdates.writeAmplification}`,
    `- 摘要索引写入：${(report.phases.serialUpdates.indexBytesWritten / 1024).toFixed(1)} KiB（checkpoint + changes.jsonl 增量）`,
    `- 串行更新 lockWait：p50 ${report.phases.serialUpdates.lockWaitMs.p50.toFixed(1)} / p95 ${report.phases.serialUpdates.lockWaitMs.p95.toFixed(1)} / max ${report.phases.serialUpdates.lockWaitMs.max.toFixed(1)} ms`,
    `- 并发段 lockWait：p50 ${report.phases.concurrentReadWrite.lockWaitMs.p50.toFixed(1)} / p95 ${report.phases.concurrentReadWrite.lockWaitMs.p95.toFixed(1)} / max ${report.phases.concurrentReadWrite.lockWaitMs.max.toFixed(1)} ms`,
    `- RSS：scan 前 ${report.phases.coldScan.rssBeforeMb} → scan 后 ${report.phases.coldScan.rssAfterMb} → list 峰值 ${report.phases.list.rssPeakMb} → 重启恢复前 ${report.phases.restartRecovery.rssBeforeMb} → 重启恢复后 ${report.phases.restartRecovery.rssAfterMb} → 零变化启动后 ${report.phases.zeroChangeScan.rssAfterMb} MiB`,
  );
  if (report.phases.server) {
    const t = report.phases.server.telemetry;
    lines.push(`- 服务端 telemetry：readBytes ${(t.readBytes / 1024 / 1024).toFixed(1)} MiB / parsedLines ${t.parsedLines} / cacheMisses ${t.cacheMisses} / RSS peak ${t.rssPeakMb} MiB / event-loop max ${t.eventLoopMaxMs} ms`);
  }
  lines.push('', `correctness：${report.correctness.filter(row => row.ok).length}/${report.correctness.length} 通过`);
  for (const failure of report.correctness.filter(row => !row.ok)) lines.push(`- FAIL ${failure.name}${failure.detail ? `：${failure.detail}` : ''}`);
  for (const observation of report.observations) lines.push(`- ${observation}`);
  return lines.join('\n');
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseRunStateScaleArgs(process.argv.slice(2));
  runRunStateScale(opts).then(report => {
    const failures = evaluateRunStateScaleReport(report);
    console.log(renderRunStateScaleMarkdown(report));
    const out = opts.out ?? path.join(os.tmpdir(), `studio-perf-run-state-${report.scale.runs}-${Date.now()}.json`);
    fs.writeFileSync(out, JSON.stringify(report, null, 2));
    console.error(`[perf-run-state] JSON 报告：${out}`);
    process.exit(failures.length > 0 ? 1 : 0);
  }).catch(error => { console.error(`[perf-run-state] 失败：${error instanceof Error ? error.stack ?? error.message : error}`); process.exit(1); });
}

export { seedRunStateDataDir };
