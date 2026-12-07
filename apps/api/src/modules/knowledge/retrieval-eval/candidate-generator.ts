import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import type { KnowledgeEntry, KnowledgeStore } from '@dommaker/harness';
import type { FileStore } from '@dommaker/studio-shared';
import { studioDir } from '@dommaker/studio-shared/studio-dir';
import { getStore } from '../../../core/store.js';
import { sharedStore } from '../knowledge-singletons.js';
import type { InjectionEvalCase, RetrievalEvalCaseSet } from './types.js';
import { parseRetrievalEvalCases } from './cases.js';
import {
  KNOWLEDGE_ENTRY_CONTENT_VERSION,
  computeKnowledgeEntryContentVersion,
  createRetrievalEvalCandidateId,
  parseRetrievalEvalCandidate,
  type RetrievalEvalCandidate,
} from './candidates.js';
import { computeRetrievalEvalCoverage } from './coverage.js';

const DEFAULT_MAX_CANDIDATES = 10;
const DEFAULT_MAX_LLM_TOKENS = 8_000;

const nonEmptyString = z.string().trim().min(1);
const searchResponseSchema = z.strictObject({
  questions: z.array(z.strictObject({
    query: nonEmptyString,
    grepPatterns: z.array(nonEmptyString).min(1),
    reason: nonEmptyString,
  })).min(1).max(2),
});
const injectionResponseSchema = z.strictObject({ reason: nonEmptyString });

interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

interface ProposalHistory {
  status: string;
  candidates: unknown;
}

export interface RetrievalEvalCandidateGenerationDeps {
  store: KnowledgeStore;
  fileStore: FileStore;
  generateJson(prompt: string): Promise<{ value: unknown; usage?: TokenUsage }>;
  listProposals(): Promise<ProposalHistory[]>;
  submitProposal(candidates: RetrievalEvalCandidate[]): Promise<{ proposalId: string; posted: boolean }>;
  now(): Date;
}

export interface GenerateRetrievalEvalCandidatesOptions {
  rootDir?: string;
  maxCandidates?: number;
  maxLlmTokens?: number;
  deps?: Partial<RetrievalEvalCandidateGenerationDeps>;
}

export interface RetrievalEvalGenerationRun {
  runId: string;
  status: 'succeeded' | 'failed';
  startedAt: string;
  finishedAt: string;
  candidateCount: number;
  proposalId: string | null;
  posted: boolean;
  usedTokens: number | null;
  maxCandidates: number;
  maxLlmTokens: number;
  truncated: boolean;
  remainingEntryIds: { search: string[]; injection: string[] };
  error?: string;
}

interface Gap {
  kind: RetrievalEvalCandidate['kind'];
  entry: KnowledgeEntry;
  contentVersionHash: string;
  injectionCase?: InjectionEvalCase;
}

function positiveInteger(value: number | undefined, envValue: string | undefined, fallback: number): number {
  const resolved = value ?? (envValue === undefined ? fallback : Number(envValue));
  if (!Number.isInteger(resolved) || resolved <= 0) throw new Error(`Expected a positive integer, got ${resolved}`);
  return resolved;
}

function referenceCount(entry: KnowledgeEntry): number | null {
  return Array.isArray(entry.referencedBy) ? entry.referencedBy.length : null;
}

function compareGaps(left: Gap, right: Gap): number {
  const leftReferences = referenceCount(left.entry);
  const rightReferences = referenceCount(right.entry);
  if (leftReferences !== null && rightReferences !== null && leftReferences !== rightReferences) {
    return rightReferences - leftReferences;
  }
  return left.entry.id.localeCompare(right.entry.id) || left.kind.localeCompare(right.kind);
}

function remainingGaps(gaps: Gap[], start: number): RetrievalEvalGenerationRun['remainingEntryIds'] {
  const remaining = gaps.slice(start);
  return {
    search: remaining.filter(gap => gap.kind === 'search').map(gap => gap.entry.id),
    injection: remaining.filter(gap => gap.kind === 'injection').map(gap => gap.entry.id),
  };
}

async function defaultGenerateJson(prompt: string): Promise<{ value: unknown; usage?: TokenUsage }> {
  const { getSystemExecutor } = await import('../../agents/system-executor.js');
  const result = await getSystemExecutor().runJsonDetailed<unknown>(prompt, {
    systemPrompt: 'You generate reviewable retrieval evaluation questions. Return only the requested JSON.',
    allowedTools: '',
    eventSource: 'knowledge-retrieval-eval-generation',
    timeoutMs: 120_000,
  });
  return { value: result.value, usage: result.usage };
}

async function defaultListProposals(): Promise<ProposalHistory[]> {
  const { getRetrievalEvalReviewAdapter } = await import('./review-adapter.js');
  return getRetrievalEvalReviewAdapter().store.listProposals();
}

async function defaultSubmitProposal(
  candidates: RetrievalEvalCandidate[],
): Promise<{ proposalId: string; posted: boolean }> {
  const { submitRetrievalEvalProposal } = await import('./review-adapter.js');
  return submitRetrievalEvalProposal(candidates);
}

function buildPrompt(gap: Gap, questionCount: number): string {
  const common = [
    `Knowledge entry ID: ${gap.entry.id}`,
    `Title: ${gap.entry.title}`,
    `Consumption mode: ${gap.entry.consumptionMode}`,
    `Content:\n${gap.entry.content}`,
  ].join('\n');
  if (gap.kind === 'search') {
    return [
      `Create exactly ${questionCount} distinct fictional-style retrieval question(s) for this real private entry.`,
      'Questions must retrieve this entry by both natural-language keyword search and fixed-string Grep.',
      'Return JSON: {"questions":[{"query":"...","grepPatterns":["..."],"reason":"..."}]}.',
      'Use literal grep patterns grounded in the title/content. Do not include entry IDs in query text.',
      common,
    ].join('\n');
  }
  return [
    'Explain briefly why this uncovered entry needs human review as an injection evaluation case.',
    'Return JSON: {"reason":"..."}. Do not change the supplied evaluation context.',
    `Fixed agentType: ${gap.injectionCase!.agentType}`,
    `Fixed scope: ${JSON.stringify(gap.injectionCase!.scope ?? null)}`,
    `Fixed maxTokens: ${gap.injectionCase!.maxTokens ?? null}`,
    common,
  ].join('\n');
}

async function readCases(fileStore: FileStore, file: string): Promise<RetrievalEvalCaseSet> {
  const raw = await fileStore.readJsonUncached<unknown>(file);
  if (raw === null) throw new Error(`Retrieval eval cases are missing or corrupt: ${file}`);
  return parseRetrievalEvalCases(raw);
}

async function collectGaps(
  cases: RetrievalEvalCaseSet,
  store: KnowledgeStore,
  history: ProposalHistory[],
): Promise<{ gaps: Gap[]; formalCaseIds: Set<string> }> {
  const coverage = await computeRetrievalEvalCoverage(cases, store);
  const seenVersions = new Set<string>();
  for (const proposal of history) {
    if (proposal.status !== 'pending' && proposal.status !== 'executed') continue;
    if (!Array.isArray(proposal.candidates)) continue;
    for (const raw of proposal.candidates) {
      try {
        const candidate = parseRetrievalEvalCandidate(raw);
        seenVersions.add(`${candidate.kind}:${candidate.entryId}:${candidate.contentVersionHash}`);
      } catch {
        // 损坏历史不能伪造覆盖资格；Web/审批各自 fail-closed。
      }
    }
  }

  const gaps: Gap[] = [];
  for (const id of coverage.searchCoverage.uncoveredEntryIds) {
    const entry = store.get(id);
    if (!entry) continue;
    const contentVersionHash = computeKnowledgeEntryContentVersion(entry);
    if (!seenVersions.has(`search:${id}:${contentVersionHash}`)) gaps.push({ kind: 'search', entry, contentVersionHash });
  }
  const sortedInjectionCases = [...cases.injectionCases].sort((left, right) => left.id.localeCompare(right.id));
  for (const id of coverage.injectionCoverage.uncoveredEntryIds) {
    const entry = store.get(id);
    if (!entry || !['rule', 'context', 'signal'].includes(entry.consumptionMode)) continue;
    const injectionCase = sortedInjectionCases.find(testCase => coverage.injectionCaseEligibility.get(testCase.id)?.has(id));
    if (!injectionCase) continue;
    const contentVersionHash = computeKnowledgeEntryContentVersion(entry);
    if (!seenVersions.has(`injection:${id}:${contentVersionHash}`)) {
      gaps.push({ kind: 'injection', entry, contentVersionHash, injectionCase });
    }
  }
  gaps.sort(compareGaps);
  return {
    gaps,
    formalCaseIds: new Set([...cases.searchCases, ...cases.injectionCases].map(testCase => testCase.id)),
  };
}

export async function generateRetrievalEvalCandidates(
  options: GenerateRetrievalEvalCandidatesOptions = {},
): Promise<RetrievalEvalGenerationRun> {
  const rootDir = options.rootDir ?? studioDir();
  const dataDir = path.join(rootDir, 'retrieval-evals');
  const fileStore = options.deps?.fileStore ?? getStore();
  const startedAt = (options.deps?.now ?? (() => new Date()))().toISOString();
  const runId = randomUUID();
  const candidates: RetrievalEvalCandidate[] = [];
  let gaps: Gap[] = [];
  let gapIndex = 0;
  let usedTokens: number | null = 0;
  let maxCandidates = DEFAULT_MAX_CANDIDATES;
  let maxLlmTokens = DEFAULT_MAX_LLM_TOKENS;
  let status: RetrievalEvalGenerationRun['status'] = 'succeeded';
  let error: string | undefined;
  let proposalId: string | null = null;
  let posted = false;

  try {
    maxCandidates = positiveInteger(options.maxCandidates, process.env.STUDIO_RETRIEVAL_EVAL_MAX_CANDIDATES, DEFAULT_MAX_CANDIDATES);
    maxLlmTokens = positiveInteger(options.maxLlmTokens, process.env.STUDIO_RETRIEVAL_EVAL_TOKEN_BUDGET, DEFAULT_MAX_LLM_TOKENS);
    const store = options.deps?.store ?? sharedStore;
    const cases = await readCases(fileStore, path.join(dataDir, 'cases.json'));
    const history = await (options.deps?.listProposals ?? defaultListProposals)();
    const collected = await collectGaps(cases, store, history);
    gaps = collected.gaps;
    const generateJson = options.deps?.generateJson ?? defaultGenerateJson;
    const now = options.deps?.now ?? (() => new Date());

    while (gapIndex < gaps.length && candidates.length < maxCandidates
      && usedTokens !== null && usedTokens < maxLlmTokens) {
      const gap = gaps[gapIndex];
      const questionCount = gap.kind === 'search' ? Math.min(2, maxCandidates - candidates.length) : 1;
      const response = await generateJson(buildPrompt(gap, questionCount));
      usedTokens = response.usage
        ? (usedTokens ?? 0) + response.usage.inputTokens + response.usage.outputTokens
        : null;

      if (gap.kind === 'search') {
        const parsed = searchResponseSchema.parse(response.value);
        for (const [index, question] of parsed.questions.slice(0, questionCount).entries()) {
          const id = createRetrievalEvalCandidateId('search', gap.entry.id, gap.contentVersionHash, index + 1);
          if (collected.formalCaseIds.has(id)) continue;
          candidates.push({
            id, kind: 'search', entryId: gap.entry.id, generatedAt: now().toISOString(),
            contentVersionSchema: KNOWLEDGE_ENTRY_CONTENT_VERSION,
            contentVersionHash: gap.contentVersionHash,
            reason: question.reason,
            query: question.query,
            grepPatterns: question.grepPatterns,
            expectedEntryIds: [gap.entry.id],
          });
        }
      } else {
        const parsed = injectionResponseSchema.parse(response.value);
        const id = createRetrievalEvalCandidateId('injection', gap.entry.id, gap.contentVersionHash, 1);
        if (!collected.formalCaseIds.has(id)) {
          candidates.push({
            id, kind: 'injection', entryId: gap.entry.id, generatedAt: now().toISOString(),
            contentVersionSchema: KNOWLEDGE_ENTRY_CONTENT_VERSION,
            contentVersionHash: gap.contentVersionHash,
            reason: parsed.reason,
            agentType: gap.injectionCase!.agentType,
            scope: gap.injectionCase!.scope,
            maxTokens: gap.injectionCase!.maxTokens,
            expectedEntryIds: [gap.entry.id],
          });
        }
      }
      gapIndex++;
    }

    const remainingEntryIds = remainingGaps(gaps, gapIndex);
    if (candidates.length > 0) {
      const submitted = await (options.deps?.submitProposal ?? defaultSubmitProposal)(candidates);
      proposalId = submitted.proposalId;
      posted = submitted.posted;
    }
    const run: RetrievalEvalGenerationRun = {
      runId, status, startedAt, finishedAt: now().toISOString(), candidateCount: candidates.length,
      proposalId, posted, usedTokens, maxCandidates, maxLlmTokens,
      truncated: remainingEntryIds.search.length + remainingEntryIds.injection.length > 0,
      remainingEntryIds,
    };
    await fileStore.appendJsonl(path.join(dataDir, 'generation-runs.jsonl'), run);
    return run;
  } catch (caught) {
    status = 'failed';
    error = caught instanceof Error ? caught.message : String(caught);
    const now = options.deps?.now ?? (() => new Date());
    const run: RetrievalEvalGenerationRun = {
      runId, status, startedAt, finishedAt: now().toISOString(), candidateCount: 0,
      proposalId: null, posted: false, usedTokens, maxCandidates, maxLlmTokens,
      truncated: gapIndex < gaps.length,
      remainingEntryIds: remainingGaps(gaps, gapIndex),
      error,
    };
    await fileStore.appendJsonl(path.join(dataDir, 'generation-runs.jsonl'), run);
    return run;
  }
}
