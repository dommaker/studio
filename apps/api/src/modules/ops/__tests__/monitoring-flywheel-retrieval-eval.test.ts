import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuditReport, FlywheelMetrics, RetrievalEvalMetrics, RetrievalEvalReport } from '../../knowledge/index.js';
import { MonitoringService, type KnowledgeMetricsSource } from '../monitoring.service.js';

const roots: string[] = [];

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'monitoring-retrieval-eval-'));
  roots.push(root);
  return root;
}

function makeKnowledge(): KnowledgeMetricsSource {
  return {
    getFlywheelMetrics: async () => ({
      quality: 0,
      hitRate: 0,
      improvement: 0,
      freshness: 0,
      source: 'insufficient-data',
    } as FlywheelMetrics),
    getAuditReport: async () => ({
      entries: { byMaturity: {} },
      extractionActivity: { count: 0, totalTokens: 0 },
      eventCounts: { windowDays: 30 },
    } as AuditReport),
  };
}

function makeMetrics(): RetrievalEvalMetrics {
  return {
    grep: {
      status: 'ok',
      cases: [],
      macro: { recallAll: 0.75, completeMissRate: 0.25, archivedPollutionRate: 0.1 },
    },
    keyword: {
      status: 'ok',
      cases: [],
      macro: { recall5: 0.5, recall10: 0.75, archivedPollutionRate: null },
    },
    injection: {
      status: 'ok',
      cases: [{ trimmedExpectedEntryIds: ['expected-1', 'expected-2'] } as RetrievalEvalMetrics['injection']['cases'][number]],
      macro: { preTrimRecall: 1, postTrimRecall: 0.5, archivedPollutionRate: 0 },
    },
    searchCoverage: {
      status: 'ok', eligibleCount: 5, coveredCount: 3, coverageRate: 0.6,
      eligibleEntryIds: [], coveredEntryIds: [], uncoveredEntryIds: ['missing-1', 'missing-2'],
    },
    injectionCoverage: {
      status: 'ok', eligibleCount: 4, coveredCount: 1, coverageRate: 0.25,
      eligibleEntryIds: [], coveredEntryIds: [], uncoveredEntryIds: ['missing-1', 'missing-2', 'missing-3'],
      excludedEntries: [],
    },
  };
}

function makeSuccess(overrides: Partial<RetrievalEvalReport> = {}): RetrievalEvalReport {
  return {
    runId: 'run-success',
    status: 'succeeded',
    startedAt: '2026-12-03T22:00:00.000Z',
    finishedAt: '2026-12-03T23:00:00.000Z',
    inputSignature: 'signature-1',
    knowledgeHash: 'knowledge-1',
    caseSetHash: 'cases-1',
    snapshotsHash: 'snapshots-1',
    promptOverridesHash: 'overrides-1',
    runnerVersion: 'runner-1',
    studioVersion: 'studio-1',
    harnessVersion: 'harness-1',
    metrics: makeMetrics(),
    ...overrides,
  };
}

function writeRuns(root: string, runs: RetrievalEvalReport[]): void {
  const dir = path.join(root, 'retrieval-evals');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'runs.jsonl'), runs.map(run => JSON.stringify(run)).join('\n') + '\n');
}

async function readProjection(root: string, now = '2026-12-04T00:00:00.000Z') {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(now));
  try {
    const service = new MonitoringService(undefined, makeKnowledge());
    return (await service.getFlywheelStats({ retrievalEvalRootDir: root })).retrievalEval;
  } finally {
    vi.useRealTimers();
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('MonitoringService retrieval eval projection', () => {
  it('reports insufficient-data without inventing timestamps, staleness or a report when no runs exist', async () => {
    const service = new MonitoringService(undefined, makeKnowledge());

    const result = await service.getFlywheelStats({ retrievalEvalRootDir: makeRoot() });

    expect(result.retrievalEval).toEqual({
      status: 'insufficient-data',
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastError: null,
      stale: null,
      report: null,
    });
  });

  it('keeps a failed-only history insufficient-data with a diagnostic and null staleness', async () => {
    const root = makeRoot();
    writeRuns(root, [makeSuccess({
      runId: 'run-failed',
      status: 'failed',
      startedAt: '2026-12-03T10:00:00.000Z',
      finishedAt: '2026-12-03T10:01:00.000Z',
      error: 'worker exited with code 1',
      metrics: undefined,
    })]);

    await expect(readProjection(root)).resolves.toEqual({
      status: 'insufficient-data',
      lastAttemptAt: '2026-12-03T10:00:00.000Z',
      lastSuccessAt: null,
      lastError: 'worker exited with code 1',
      stale: null,
      report: null,
    });
  });

  it('projects the latest successful run without dropping null metrics or uncovered counts', async () => {
    const root = makeRoot();
    const success = makeSuccess();
    writeRuns(root, [success]);

    await expect(readProjection(root)).resolves.toEqual({
      status: 'ok',
      lastAttemptAt: '2026-12-03T22:00:00.000Z',
      lastSuccessAt: '2026-12-03T23:00:00.000Z',
      lastError: null,
      stale: false,
      report: {
        inputSignature: 'signature-1',
        knowledgeHash: 'knowledge-1',
        caseSetHash: 'cases-1',
        snapshotsHash: 'snapshots-1',
        promptOverridesHash: 'overrides-1',
        runnerVersion: 'runner-1',
        studioVersion: 'studio-1',
        harnessVersion: 'harness-1',
        grep: { status: 'ok', macro: { recallAll: 0.75, completeMissRate: 0.25, archivedPollutionRate: 0.1 } },
        keyword: { status: 'ok', macro: { recall5: 0.5, recall10: 0.75, archivedPollutionRate: null } },
        injection: {
          status: 'ok',
          macro: { preTrimRecall: 1, postTrimRecall: 0.5, archivedPollutionRate: 0 },
          trimmedExpectedCount: 2,
        },
        searchCoverage: { status: 'ok', eligibleCount: 5, coveredCount: 3, coverageRate: 0.6, uncoveredCount: 2 },
        injectionCoverage: { status: 'ok', eligibleCount: 4, coveredCount: 1, coverageRate: 0.25, uncoveredCount: 3 },
      },
    });
  });

  it('reads the default projection from the studio data root', async () => {
    const root = makeRoot();
    writeRuns(root, [makeSuccess()]);
    vi.stubEnv('STUDIO_HOME', root);
    const service = new MonitoringService(undefined, makeKnowledge());

    const result = await service.getFlywheelStats();

    expect(result.retrievalEval.status).toBe('ok');
    expect(result.retrievalEval.report?.inputSignature).toBe('signature-1');
  });

  it('keeps the historical success after a later failure and marks it stale after seven days', async () => {
    const root = makeRoot();
    writeRuns(root, [
      makeSuccess(),
      makeSuccess({
        runId: 'run-failed',
        status: 'failed',
        startedAt: '2026-12-11T22:00:00.000Z',
        finishedAt: '2026-12-11T22:01:00.000Z',
        inputSignature: 'signature-2',
        error: 'rg is unavailable',
        metrics: undefined,
      }),
    ]);

    const result = await readProjection(root, '2026-12-12T00:00:00.000Z');

    expect(result).toEqual(expect.objectContaining({
      status: 'failed',
      lastAttemptAt: '2026-12-11T22:00:00.000Z',
      lastSuccessAt: '2026-12-03T23:00:00.000Z',
      lastError: 'rg is unavailable',
      stale: true,
    }));
    expect(result.report?.inputSignature).toBe('signature-1');
    expect(result.report?.grep.macro.recallAll).toBe(0.75);
  });
});
