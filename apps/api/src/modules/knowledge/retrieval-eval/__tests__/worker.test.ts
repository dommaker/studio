import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runRetrievalEval } from '../index.js';
import { addEntry, makeRoot, readRuns, writeCases } from './test-helpers.js';

describe('retrieval eval worker', () => {
  it('uses index id and type instead of splitting hyphenated filenames', async () => {
    const root = makeRoot();
    writeCases(root, {
      schemaVersion: 1,
      searchCases: [{
        id: 'search-hyphenated-id',
        query: 'nebula cache',
        grepPatterns: ['nebula cache'],
        expectedEntryIds: ['demo-cache-with-hyphens'],
      }],
      injectionCases: [],
    });

    const report = await runRetrievalEval({ rootDir: root });

    expect(report.status).toBe('succeeded');
    expect(report.metrics?.grep.cases[0]).toEqual(expect.objectContaining({
      recallAll: 1,
      returnedEntryIds: ['demo-cache-with-hyphens'],
      missingEntryIds: [],
    }));
  });

  it('calls real keyword search and distinguishes recall at five and ten', async () => {
    const root = makeRoot();
    for (let i = 0; i < 5; i++) addEntry(root, { id: `demo-nebula-verified-${i}` });
    addEntry(root, { id: 'demo-nebula-draft-target', maturity: 'draft' });
    addEntry(root, { id: 'demo-nebula-deprecated', maturity: 'deprecated' });
    addEntry(root, { id: 'demo-reference-only', consumptionMode: 'reference' });
    writeCases(root, {
      schemaVersion: 1,
      searchCases: [{
        id: 'search-nebula-ranking',
        query: 'nebula',
        grepPatterns: ['nebula'],
        expectedEntryIds: ['demo-nebula-draft-target'],
      }],
      injectionCases: [],
    });

    const report = await runRetrievalEval({ rootDir: root });

    expect(report.status).toBe('succeeded');
    expect(report.metrics?.keyword.cases[0]).toEqual(expect.objectContaining({
      recall5: 0,
      recall10: 1,
      archivedPollutionRate: 0,
      missingEntryIds: [],
    }));
    expect(report.metrics?.keyword.macro).toEqual({ recall5: 0, recall10: 1, archivedPollutionRate: 0 });
    expect(report.metrics?.searchCoverage.status).toBe('ok');
    expect(report.metrics?.searchCoverage.coveredEntryIds).toContain('demo-nebula-draft-target');
    expect(report.metrics?.searchCoverage.eligibleEntryIds).not.toContain('demo-nebula-deprecated');
    expect(report.metrics?.keyword.cases[0].returnedEntryIds).not.toContain('demo-nebula-deprecated');
    expect(report.metrics?.searchCoverage.uncoveredEntryIds).toContain('demo-cache-with-hyphens');
    expect(report.metrics?.injectionCoverage.excludedEntries).toEqual(expect.arrayContaining([
      { entryId: 'demo-reference-only', reasons: ['reference-hint-only'] },
      expect.objectContaining({ entryId: 'demo-nebula-draft-target', reasons: expect.arrayContaining(['maturity-not-injectable']) }),
    ]));
  });

  it('takes pre-trim IDs from the isolated trim event and reports expected IDs lost to trimming', async () => {
    const root = makeRoot();
    writeCases(root, {
      schemaVersion: 1,
      searchCases: [],
      injectionCases: [{
        id: 'inject-tiny-budget',
        agentType: 'implement',
        maxTokens: 1,
        expectedEntryIds: ['demo-release-checklist'],
      }],
    });

    const report = await runRetrievalEval({ rootDir: root });

    expect(report.status).toBe('succeeded');
    expect(report.metrics?.injection.cases[0]).toEqual(expect.objectContaining({
      preTrimRecall: 1,
      postTrimRecall: 0,
      preTrimEntryIds: expect.arrayContaining(['demo-release-checklist']),
      injectedIds: [],
      trimmedExpectedEntryIds: ['demo-release-checklist'],
      missingEntryIds: ['demo-release-checklist'],
    }));
    expect(report.metrics?.injection.macro).toEqual({ preTrimRecall: 1, postTrimRecall: 0, archivedPollutionRate: null });
  });

  it('fails on an unidentifiable archived Grep hit instead of silently dropping it', async () => {
    const root = makeRoot();
    fs.writeFileSync(path.join(root, 'knowledge', 'archive', 'unknown-entry.md'), 'orion checklist without frontmatter\n');

    const report = await runRetrievalEval({ rootDir: root });

    expect(report.status).toBe('failed');
    expect(report.error).toContain('unknown-entry.md');
    expect(readRuns(root)[0].status).toBe('failed');
  });
});
