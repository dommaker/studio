import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runRetrievalEval } from '../index.js';
import { makeRoot, readCases, readRuns, snapshotInputs, writeCases } from './test-helpers.js';

describe('retrieval eval runner', () => {
  it('uses insufficient-data and null metrics when cases or coverage populations are empty', async () => {
    const root = makeRoot();
    writeCases(root, { schemaVersion: 1, searchCases: [], injectionCases: [] });
    for (const file of fs.readdirSync(path.join(root, 'knowledge'), { recursive: true })) {
      if (String(file).endsWith('.md')) fs.rmSync(path.join(root, 'knowledge', String(file)), { force: true });
    }
    fs.rmSync(path.join(root, 'knowledge', 'index.json'));

    const report = await runRetrievalEval({ rootDir: root });

    expect(report.status).toBe('succeeded');
    expect(report.metrics?.grep).toEqual({
      status: 'insufficient-data',
      cases: [],
      macro: { recallAll: null, completeMissRate: null, archivedPollutionRate: null },
    });
    expect(report.metrics?.keyword.status).toBe('insufficient-data');
    expect(report.metrics?.keyword.macro).toEqual({ recall5: null, recall10: null, archivedPollutionRate: null });
    expect(report.metrics?.injection.status).toBe('insufficient-data');
    expect(report.metrics?.injection.macro).toEqual({ preTrimRecall: null, postTrimRecall: null, archivedPollutionRate: null });
    expect(report.metrics?.searchCoverage).toEqual(expect.objectContaining({ status: 'insufficient-data', coverageRate: null }));
    expect(report.metrics?.injectionCoverage).toEqual(expect.objectContaining({ status: 'insufficient-data', coverageRate: null }));
  });

  it('fails clearly and appends a failed run when rg is unavailable', async () => {
    const root = makeRoot();
    vi.stubEnv('PATH', path.join(root, 'missing-bin'));

    const report = await runRetrievalEval({ rootDir: root });

    expect(report.status).toBe('failed');
    expect(report.error).toMatch(/rg.*required|required.*rg/i);
    expect(readRuns(root)).toHaveLength(1);
    expect(readRuns(root)[0]).toEqual(expect.objectContaining({ status: 'failed', runId: report.runId, error: report.error }));

    const retried = await runRetrievalEval({ rootDir: root });
    expect(retried.status).toBe('failed');
    expect(retried.runId).not.toBe(report.runId);
    expect(readRuns(root)).toHaveLength(2);
  });

  it('skips an identical successful run, reruns on force or input changes and never writes real inputs', { timeout: 30_000 }, async () => {
    const root = makeRoot();
    const eventsFile = path.join(root, 'logs', 'studio-events.jsonl');
    fs.mkdirSync(path.dirname(eventsFile), { recursive: true });
    fs.writeFileSync(eventsFile, '{"type":"sentinel"}\n');
    fs.mkdirSync(path.join(root, 'snapshots'), { recursive: true });
    fs.writeFileSync(path.join(root, 'snapshots', 'sample.json'), '{"platform":"fictional"}\n');
    fs.mkdirSync(path.join(root, 'prompt-overrides'), { recursive: true });
    fs.writeFileSync(path.join(root, 'prompt-overrides', 'knowledge.rules-section.md'), '## Fictional constraints\n{content}');
    fs.writeFileSync(path.join(root, 'config.env'), 'STUDIO_AUTH=none\n');
    vi.stubEnv('STUDIO_EVENTS_FILE', eventsFile);
    vi.stubEnv('STUDIO_DATA_DIR', path.join(root, 'data'));
    vi.stubEnv('STUDIO_PROMPT_OVERRIDES_DIR', path.join(root, 'prompt-overrides'));
    const before = snapshotInputs(root);

    const first = await runRetrievalEval({ rootDir: root });
    const second = await runRetrievalEval({ rootDir: root });

    expect(first.status).toBe('succeeded');
    expect(second.skipped).toBe(true);
    expect(second.runId).toBe(first.runId);
    expect(readRuns(root)).toHaveLength(1);
    expect(snapshotInputs(root)).toEqual(before);

    const forced = await runRetrievalEval({ rootDir: root, force: true });
    expect(forced.skipped).toBeUndefined();
    expect(readRuns(root)).toHaveLength(2);
    expect(snapshotInputs(root)).toEqual(before);

    const cases = readCases(root);
    cases.searchCases[0].query = 'orion release checklist';
    writeCases(root, cases);
    const changed = await runRetrievalEval({ rootDir: root });
    expect(changed.inputSignature).not.toBe(first.inputSignature);
    expect(readRuns(root)).toHaveLength(3);
  });
});
