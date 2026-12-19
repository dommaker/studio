import path from 'node:path';
import { FileKnowledgeStore } from '@dommaker/harness';
import { FileStore } from '@dommaker/studio-shared';
import { describe, expect, it } from 'vitest';
import { computeKnowledgeEntryContentVersion, createRetrievalEvalCandidateId, type RetrievalEvalCandidate } from '../candidates.js';
import { mergeApprovedRetrievalEvalCandidates } from '../case-store.js';
import { makeRoot, readCases, writeCases } from './test-helpers.js';

describe('retrieval eval case store', () => {
  it('deduplicates concurrent merges inside the case-file lock', async () => {
    const root = makeRoot();
    writeCases(root, { schemaVersion: 1, searchCases: [], injectionCases: [] });
    const dataDir = path.join(root, 'retrieval-evals');
    const fileStore = new FileStore(path.join(root, 'data'));
    const store = new FileKnowledgeStore({ baseDir: path.join(root, 'knowledge') });
    const entry = store.get('demo-release-checklist')!;
    const contentVersionHash = computeKnowledgeEntryContentVersion(entry);
    const candidate: RetrievalEvalCandidate = {
      id: createRetrievalEvalCandidateId('search', entry.id, contentVersionHash, 1),
      kind: 'search',
      entryId: entry.id,
      generatedAt: '2026-01-01T00:00:00.000Z',
      contentVersionSchema: 'knowledge-retrieval-eval-content-v1',
      contentVersionHash,
      reason: 'Fictional direct case-store review',
      query: 'fictional direct query',
      grepPatterns: ['fictional-direct'],
      expectedEntryIds: [entry.id],
    };

    const results = await Promise.all([
      mergeApprovedRetrievalEvalCandidates({ fileStore, dataDir, store, candidates: [candidate] }),
      mergeApprovedRetrievalEvalCandidates({ fileStore, dataDir, store, candidates: [candidate] }),
    ]);

    expect(results.reduce((sum, result) => sum + result.added, 0)).toBe(1);
    expect(results.reduce((sum, result) => sum + result.skipped, 0)).toBe(1);
    expect(readCases(root).searchCases).toHaveLength(1);
  });
});
