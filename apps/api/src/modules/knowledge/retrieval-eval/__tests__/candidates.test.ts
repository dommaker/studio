import path from 'node:path';
import { FileKnowledgeStore } from '@dommaker/harness';
import { describe, expect, it } from 'vitest';
import {
  computeKnowledgeEntryContentVersion,
  createRetrievalEvalCandidateId,
  parseRetrievalEvalCandidate,
} from '../candidates.js';
import { makeRoot } from './test-helpers.js';

function sampleEntry() {
  const root = makeRoot();
  const store = new FileKnowledgeStore({ baseDir: path.join(root, 'knowledge') });
  return structuredClone(store.get('demo-release-checklist')!);
}

describe('retrieval eval candidate content version', () => {
  it('hashes correctness metadata but not volatile consumption statistics', () => {
    const entry = sampleEntry();
    const original = computeKnowledgeEntryContentVersion(entry);

    expect(original).toMatch(/^[a-f0-9]{64}$/);
    expect(computeKnowledgeEntryContentVersion(structuredClone(entry))).toBe(original);
    for (const mutate of [
      (value: any) => { value.title = 'Fictional changed title'; },
      (value: any) => { value.content = 'Fictional changed body'; },
      (value: any) => { value.maturity = 'draft'; },
      (value: any) => { value.tags = [...value.tags, 'agent:review']; },
      (value: any) => { value.sourceReferences[0].learning.scope = { kind: 'role', roleId: 'demo-role' }; },
    ]) {
      const changed = structuredClone(entry);
      mutate(changed);
      expect(computeKnowledgeEntryContentVersion(changed)).not.toBe(original);
    }

    const consumed = structuredClone(entry);
    consumed.referencedBy = [{ id: 'fictional-consumer', timestamp: '2026-01-02T00:00:00.000Z' } as any];
    consumed.lastReferenced = '2026-01-02T00:00:00.000Z';
    expect(computeKnowledgeEntryContentVersion(consumed)).toBe(original);
  });

  it('derives stable candidate IDs from kind, entry, version and ordinal', () => {
    const id = createRetrievalEvalCandidateId('search', 'demo-entry', 'a'.repeat(64), 1);
    expect(id).toBe(createRetrievalEvalCandidateId('search', 'demo-entry', 'a'.repeat(64), 1));
    expect(id).not.toBe(createRetrievalEvalCandidateId('search', 'demo-entry', 'b'.repeat(64), 1));
    expect(id).not.toBe(createRetrievalEvalCandidateId('search', 'demo-entry', 'a'.repeat(64), 2));
    expect(id).not.toBe(createRetrievalEvalCandidateId('injection', 'demo-entry', 'a'.repeat(64), 1));
  });

  it('accepts complete candidates and rejects unknown or malformed payloads', () => {
    const candidate = {
      id: 'retrieval-search-demo',
      kind: 'search',
      entryId: 'demo-entry',
      generatedAt: '2026-01-01T00:00:00.000Z',
      contentVersionSchema: 'knowledge-retrieval-eval-content-v1',
      contentVersionHash: 'a'.repeat(64),
      reason: 'Fictional uncovered entry',
      query: 'fictional nebula checklist',
      grepPatterns: ['nebula checklist'],
      expectedEntryIds: ['demo-entry'],
    };
    expect(parseRetrievalEvalCandidate(candidate)).toEqual(candidate);
    expect(() => parseRetrievalEvalCandidate({ ...candidate, kind: 'unknown' })).toThrow('Invalid retrieval eval candidate');
    expect(() => parseRetrievalEvalCandidate({ ...candidate, query: '' })).toThrow('Invalid retrieval eval candidate');
    expect(() => parseRetrievalEvalCandidate({ ...candidate, unexpected: true })).toThrow('Invalid retrieval eval candidate');
  });
});
