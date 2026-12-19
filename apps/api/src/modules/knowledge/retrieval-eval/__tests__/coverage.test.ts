import path from 'node:path';
import { FileKnowledgeStore } from '@dommaker/harness';
import { describe, expect, it } from 'vitest';
import { computeRetrievalEvalCoverage } from '../coverage.js';
import { addEntry, makeRoot, readCases } from './test-helpers.js';

describe('retrieval eval shared coverage', () => {
  it('reuses search and injection eligibility without changing the metric shape', async () => {
    const root = makeRoot();
    addEntry(root, { id: 'demo-uncovered-signal' });
    addEntry(root, { id: 'demo-reference-gap', consumptionMode: 'reference' });
    const cases = readCases(root);
    const store = new FileKnowledgeStore({ baseDir: path.join(root, 'knowledge') });

    const coverage = await computeRetrievalEvalCoverage(cases, store);

    expect(coverage.searchCoverage.uncoveredEntryIds).toContain('demo-uncovered-signal');
    expect(coverage.injectionCoverage.uncoveredEntryIds).toContain('demo-uncovered-signal');
    expect(coverage.injectionCoverage.excludedEntries).toContainEqual({
      entryId: 'demo-reference-gap',
      reasons: ['reference-hint-only'],
    });
    expect(coverage.injectionCaseEligibility.get('inject-orion-implement')?.has('demo-release-checklist')).toBe(true);
  });
});
