import { describe, expect, it } from 'vitest';
import { runRetrievalEval } from '../index.js';
import { makeRoot, readCases, readRuns, writeCases } from './test-helpers.js';

describe('retrieval eval case validation', () => {
  it('rejects an unsupported case-set schema version and appends the failure', async () => {
    const root = makeRoot();
    writeCases(root, { schemaVersion: 2, searchCases: [], injectionCases: [] });

    const report = await runRetrievalEval({ rootDir: root });

    expect(report.status).toBe('failed');
    expect(report.error).toContain('Invalid retrieval eval case set');
    expect(readRuns(root)).toEqual([
      expect.objectContaining({ status: 'failed', runId: report.runId, error: report.error }),
    ]);
  });

  it('rejects archived expected IDs and records the validation failure', async () => {
    const root = makeRoot();
    const cases = readCases(root);
    cases.searchCases[0].expectedEntryIds = ['demo-archived-orion'];
    writeCases(root, cases);

    const report = await runRetrievalEval({ rootDir: root });

    expect(report.status).toBe('failed');
    expect(report.error).toContain('demo-archived-orion');
    expect(readRuns(root)[0].status).toBe('failed');
  });
});
