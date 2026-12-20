import fs from 'node:fs';
import path from 'node:path';
import { FileKnowledgeStore } from '@dommaker/harness';
import { FileStore } from '@dommaker/studio-shared';
import { describe, expect, it, vi } from 'vitest';
import { generateRetrievalEvalCandidates } from '../candidate-generator.js';
import { computeKnowledgeEntryContentVersion } from '../candidates.js';
import { computeRetrievalEvalCoverage } from '../coverage.js';
import { addEntry, makeRoot, readCases, readRuns, writeCases } from './test-helpers.js';

function setup(root: string) {
  const store = new FileKnowledgeStore({ baseDir: path.join(root, 'knowledge') });
  const fileStore = new FileStore(path.join(root, 'data'));
  return { store, fileStore };
}

function generationRuns(root: string): any[] {
  const file = path.join(root, 'retrieval-evals', 'generation-runs.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

async function coverAllSearchEntries(root: string, store: FileKnowledgeStore): Promise<void> {
  const cases = readCases(root);
  const coverage = await computeRetrievalEvalCoverage(cases, store);
  cases.searchCases[0].expectedEntryIds = coverage.searchCoverage.eligibleEntryIds;
  writeCases(root, cases);
}

describe('generateRetrievalEvalCandidates', () => {
  it('does not call LLM or create a card when no uncovered entries remain', async () => {
    const root = makeRoot();
    const { store, fileStore } = setup(root);
    await coverAllSearchEntries(root, store);
    const cases = readCases(root);
    const coverage = await computeRetrievalEvalCoverage(cases, store);
    cases.injectionCases[0].expectedEntryIds = coverage.injectionCoverage.eligibleEntryIds;
    writeCases(root, cases);
    const generateJson = vi.fn();
    const submitProposal = vi.fn();
    const beforeRuns = readRuns(root);

    const result = await generateRetrievalEvalCandidates({
      rootDir: root,
      deps: { store, fileStore, generateJson, submitProposal, listProposals: async () => [] },
    });

    expect(result.status).toBe('succeeded');
    expect(result.candidateCount).toBe(0);
    expect(generateJson).not.toHaveBeenCalled();
    expect(submitProposal).not.toHaveBeenCalled();
    expect(generationRuns(root)).toHaveLength(1);
    expect(readRuns(root)).toEqual(beforeRuns);
  });

  it('prioritizes references, aggregates one card and records candidate-budget remainder', async () => {
    const root = makeRoot();
    addEntry(root, { id: 'demo-low-priority' });
    addEntry(root, { id: 'demo-high-priority' });
    const { store, fileStore } = setup(root);
    const high = store.get('demo-high-priority')!;
    high.referencedBy = [{ id: 'fictional-consumer', timestamp: '2026-01-02T00:00:00.000Z' } as any];
    store.save(high);
    const cases = readCases(root);
    const coverage = await computeRetrievalEvalCoverage(cases, store);
    cases.injectionCases[0].expectedEntryIds = coverage.injectionCoverage.eligibleEntryIds;
    writeCases(root, cases);
    const generateJson = vi.fn(async () => ({
      value: { questions: [
        { query: 'fictional first query', grepPatterns: ['first'], reason: 'first fixed review reason' },
        { query: 'fictional second query', grepPatterns: ['second'], reason: 'second fixed review reason' },
      ] },
      usage: { inputTokens: 5, outputTokens: 5 },
    }));
    const submitProposal = vi.fn(async () => ({ proposalId: 'proposal-demo', posted: true }));

    const result = await generateRetrievalEvalCandidates({
      rootDir: root,
      maxCandidates: 2,
      maxLlmTokens: 100,
      deps: { store, fileStore, generateJson, submitProposal, listProposals: async () => [] },
    });

    expect(result).toEqual(expect.objectContaining({ status: 'succeeded' }));
    expect(result.candidateCount).toBe(2);
    expect(result.truncated).toBe(true);
    expect(result.remainingEntryIds.search).toContain('demo-low-priority');
    expect(generateJson).toHaveBeenCalledTimes(1);
    expect(generateJson.mock.calls[0][0]).toContain('demo-high-priority');
    expect(submitProposal).toHaveBeenCalledTimes(1);
    expect(submitProposal.mock.calls[0][0]).toHaveLength(2);
    expect(submitProposal.mock.calls[0][0][0]).toEqual(expect.objectContaining({
      kind: 'search',
      entryId: 'demo-high-priority',
      expectedEntryIds: ['demo-high-priority'],
      contentVersionHash: computeKnowledgeEntryContentVersion(high),
    }));
    expect(generationRuns(root)[0]).toEqual(expect.objectContaining({ status: 'succeeded', usedTokens: 10, truncated: true }));
    expect(readRuns(root)).toEqual([]);
  });

  it('stops before another LLM call once the token budget is reached', async () => {
    const root = makeRoot();
    addEntry(root, { id: 'demo-token-remainder' });
    const { store, fileStore } = setup(root);
    const generateJson = vi.fn(async () => ({
      value: { questions: [{ query: 'fictional token query', grepPatterns: ['token'], reason: 'token review' }] },
      usage: { inputTokens: 6, outputTokens: 4 },
    }));

    const result = await generateRetrievalEvalCandidates({
      rootDir: root,
      maxLlmTokens: 10,
      deps: { store, fileStore, generateJson, submitProposal: async () => ({ proposalId: 'p', posted: true }), listProposals: async () => [] },
    });

    expect(generateJson).toHaveBeenCalledTimes(1);
    expect(result.usedTokens).toBe(10);
    expect(result.truncated).toBe(true);
    expect(result.remainingEntryIds.search).toContain('demo-token-remainder');
  });

  it('generates injection cases only for eligible non-reference entries', async () => {
    const root = makeRoot();
    addEntry(root, { id: 'demo-injection-gap' });
    addEntry(root, { id: 'demo-reference-gap', consumptionMode: 'reference' });
    const { store, fileStore } = setup(root);
    await coverAllSearchEntries(root, store);
    const generateJson = vi.fn(async () => ({
      value: { reason: 'Fictional injection review reason' },
      usage: { inputTokens: 3, outputTokens: 2 },
    }));
    const submitProposal = vi.fn(async () => ({ proposalId: 'proposal-injection', posted: true }));

    const result = await generateRetrievalEvalCandidates({
      rootDir: root,
      deps: { store, fileStore, generateJson, submitProposal, listProposals: async () => [] },
    });

    const candidates = submitProposal.mock.calls[0][0];
    expect(candidates.every((candidate: any) => candidate.kind === 'injection')).toBe(true);
    expect(candidates).toContainEqual(expect.objectContaining({
      kind: 'injection',
      entryId: 'demo-injection-gap',
      agentType: 'implement',
      maxTokens: 2000,
      expectedEntryIds: ['demo-injection-gap'],
    }));
    expect(candidates.some((candidate: any) => candidate.entryId === 'demo-reference-gap')).toBe(false);
    expect(result.remainingEntryIds.injection).toEqual([]);
  });

  it('skips pending or executed candidates for the same entry content version', async () => {
    const root = makeRoot();
    addEntry(root, { id: 'demo-duplicate-gap' });
    const { store, fileStore } = setup(root);
    const entry = store.get('demo-duplicate-gap')!;
    const contentVersionHash = computeKnowledgeEntryContentVersion(entry);
    const listProposals = async () => [{
      status: 'pending',
      candidates: [{
        id: 'existing-candidate', kind: 'search', entryId: entry.id, generatedAt: '2026-01-01T00:00:00.000Z',
        contentVersionSchema: 'knowledge-retrieval-eval-content-v1', contentVersionHash,
        reason: 'Fictional existing candidate', query: 'existing query', grepPatterns: ['existing'], expectedEntryIds: [entry.id],
      }],
    }];
    const generateJson = vi.fn(async () => ({
      value: { questions: [{ query: 'new query', grepPatterns: ['new'], reason: 'new reason' }] },
      usage: { inputTokens: 1, outputTokens: 1 },
    }));

    await generateRetrievalEvalCandidates({
      rootDir: root,
      deps: { store, fileStore, generateJson, submitProposal: async () => ({ proposalId: 'p', posted: true }), listProposals },
    });

    const prompts = generateJson.mock.calls.map(call => call[0]);
    expect(prompts.some(prompt => prompt.includes('demo-duplicate-gap'))).toBe(false);
  });

  it('records generation failure without creating a proposal or touching eval runs', async () => {
    const root = makeRoot();
    const { store, fileStore } = setup(root);
    const submitProposal = vi.fn();

    const result = await generateRetrievalEvalCandidates({
      rootDir: root,
      deps: {
        store, fileStore, submitProposal, listProposals: async () => [],
        generateJson: async () => { throw new Error('fictional provider failure'); },
      },
    });

    expect(result.status).toBe('failed');
    expect(result.error).toContain('fictional provider failure');
    expect(submitProposal).not.toHaveBeenCalled();
    expect(generationRuns(root)[0].status).toBe('failed');
    expect(readRuns(root)).toEqual([]);
  });
});
