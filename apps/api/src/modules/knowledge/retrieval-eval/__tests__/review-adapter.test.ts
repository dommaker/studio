import fs from 'node:fs';
import path from 'node:path';
import { FileKnowledgeStore } from '@dommaker/harness';
import { FileStore } from '@dommaker/studio-shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerChannelConfigReadPort } from '../../../../core/channel-config-read-port.js';
import { registerChannelCardPoster } from '../../../review-proposal/card.js';
import { clearReviewProposalAdapters } from '../../../review-proposal/registry.js';
import { approveProposal, getProposalStatus, rejectProposal } from '../../../review-proposal/service.js';
import {
  computeKnowledgeEntryContentVersion,
  createRetrievalEvalCandidateId,
  type RetrievalEvalCandidate,
} from '../candidates.js';
import { registerRetrievalEvalReviewAdapter, submitRetrievalEvalProposal } from '../review-adapter.js';
import { addEntry, casesPath, makeRoot, readCases, writeCases } from './test-helpers.js';

let root: string;
let dataDir: string;
let fileStore: FileStore;
let store: FileKnowledgeStore;
let postCard: ReturnType<typeof vi.fn>;

beforeEach(() => {
  root = makeRoot();
  dataDir = path.join(root, 'retrieval-evals');
  fileStore = new FileStore(path.join(root, 'data'));
  store = new FileKnowledgeStore({ baseDir: path.join(root, 'knowledge') });
  writeCases(root, { schemaVersion: 1, searchCases: [], injectionCases: [] });
  clearReviewProposalAdapters();
  postCard = vi.fn().mockResolvedValue({});
  registerChannelCardPoster(postCard);
  registerChannelConfigReadPort({ list: async () => [{ id: 'system-demo', name: '#系统' }], get: async () => null } as any);
  registerRetrievalEvalReviewAdapter({ fileStore, dataDir, store });
});

afterEach(() => {
  clearReviewProposalAdapters();
  registerChannelCardPoster(null);
});

function candidateFor(entryId: string, ordinal = 1): RetrievalEvalCandidate {
  const entry = store.get(entryId)!;
  const contentVersionHash = computeKnowledgeEntryContentVersion(entry);
  return {
    id: createRetrievalEvalCandidateId('search', entryId, contentVersionHash, ordinal),
    kind: 'search',
    entryId,
    generatedAt: '2026-01-01T00:00:00.000Z',
    contentVersionSchema: 'knowledge-retrieval-eval-content-v1',
    contentVersionHash,
    reason: 'Fictional human review reason',
    query: `fictional query ${ordinal}`,
    grepPatterns: [`fictional-pattern-${ordinal}`],
    expectedEntryIds: [entryId],
  };
}

describe('retrieval eval review adapter', () => {
  it('submits one aggregate proposal and approval only merges formal cases', async () => {
    const candidate = candidateFor('demo-release-checklist');
    const maturity = store.get(candidate.entryId)!.maturity;

    const { proposalId, posted } = await submitRetrievalEvalProposal([candidate]);

    expect(posted).toBe(true);
    expect(postCard).toHaveBeenCalledTimes(1);
    expect(postCard.mock.calls[0]).toEqual([expect.objectContaining({
      cardType: 'knowledge_retrieval_eval_proposal',
      cardData: { proposalId, candidates: [candidate] },
    })]);
    expect(fs.existsSync(path.join(dataDir, 'proposals.jsonl'))).toBe(true);
    const approval = await approveProposal('knowledge-retrieval-eval', proposalId);
    expect(approval).toEqual({ kind: 'executed', data: { added: 1, skipped: 0 } });
    expect(readCases(root).searchCases).toEqual([{
      id: candidate.id,
      query: candidate.query,
      grepPatterns: candidate.grepPatterns,
      expectedEntryIds: [candidate.entryId],
    }]);
    expect(store.get(candidate.entryId)!.maturity).toBe(maturity);
    expect(await getProposalStatus('knowledge-retrieval-eval', proposalId)).toEqual({ ok: true, status: 'executed' });
  });

  it('fails the whole stale card without writing any candidate', async () => {
    const first = candidateFor('demo-release-checklist');
    addEntry(root, { id: 'demo-second-candidate' });
    const second = candidateFor('demo-second-candidate');
    const { proposalId } = await submitRetrievalEvalProposal([first, second]);
    const changed = store.get(first.entryId)!;
    changed.title = 'Fictional stale title';
    store.save(changed);
    const before = fs.readFileSync(casesPath(root), 'utf8');

    const approval = await approveProposal('knowledge-retrieval-eval', proposalId);

    expect(approval.kind).toBe('failed');
    expect(approval.error).toContain('stale-candidate');
    expect(fs.readFileSync(casesPath(root), 'utf8')).toBe(before);
    expect(await getProposalStatus('knowledge-retrieval-eval', proposalId)).toEqual({ ok: true, status: 'failed' });
  });

  it('rejects without modifying cases', async () => {
    const { proposalId } = await submitRetrievalEvalProposal([candidateFor('demo-release-checklist')]);
    const before = fs.readFileSync(casesPath(root), 'utf8');

    expect(await rejectProposal('knowledge-retrieval-eval', proposalId)).toEqual({ ok: true });

    expect(fs.readFileSync(casesPath(root), 'utf8')).toBe(before);
    expect(await getProposalStatus('knowledge-retrieval-eval', proposalId)).toEqual({ ok: true, status: 'rejected' });
  });

  it('deduplicates concurrent retries and does not lose concurrent cards', async () => {
    addEntry(root, { id: 'demo-concurrent-second' });
    const first = candidateFor('demo-release-checklist');
    const second = candidateFor('demo-concurrent-second');
    const firstProposal = await submitRetrievalEvalProposal([first]);
    const secondProposal = await submitRetrievalEvalProposal([second]);

    await Promise.all([
      approveProposal('knowledge-retrieval-eval', firstProposal.proposalId),
      approveProposal('knowledge-retrieval-eval', firstProposal.proposalId),
      approveProposal('knowledge-retrieval-eval', secondProposal.proposalId),
    ]);

    const cases = readCases(root);
    expect(cases.searchCases.map((testCase: any) => testCase.id).sort()).toEqual([first.id, second.id].sort());
    expect(fs.existsSync(path.join(dataDir, 'cases.lock'))).toBe(false);
    expect(fs.readdirSync(dataDir).filter(name => name.includes('.tmp-'))).toEqual([]);
  });

  it('keeps a proposal pending and preserves a corrupt existing case file', async () => {
    const { proposalId } = await submitRetrievalEvalProposal([candidateFor('demo-release-checklist')]);
    fs.writeFileSync(casesPath(root), '{not-json');

    const approval = await approveProposal('knowledge-retrieval-eval', proposalId);

    expect(approval.kind).toBe('aborted');
    expect(fs.readFileSync(casesPath(root), 'utf8')).toBe('{not-json');
    expect(await getProposalStatus('knowledge-retrieval-eval', proposalId)).toEqual({ ok: true, status: 'pending' });
  });
});
