import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { KnowledgeEntry } from '@dommaker/harness';

export const KNOWLEDGE_ENTRY_CONTENT_VERSION = 'knowledge-retrieval-eval-content-v1' as const;

const nonEmptyString = z.string().trim().min(1);
const contentVersionHash = z.string().regex(/^[a-f0-9]{64}$/);
const expectedEntryIds = z.array(nonEmptyString).min(1).refine(ids => new Set(ids).size === ids.length, {
  message: 'expectedEntryIds must be unique',
});
const scope = z.strictObject({
  companyId: nonEmptyString.optional(),
  projectId: nonEmptyString.optional(),
  repo: nonEmptyString.optional(),
  roleId: nonEmptyString.optional(),
});
const candidateBase = {
  id: nonEmptyString,
  entryId: nonEmptyString,
  generatedAt: nonEmptyString,
  contentVersionSchema: z.literal(KNOWLEDGE_ENTRY_CONTENT_VERSION),
  contentVersionHash,
  reason: nonEmptyString,
};

const searchCandidateSchema = z.strictObject({
  ...candidateBase,
  kind: z.literal('search'),
  query: nonEmptyString,
  grepPatterns: z.array(nonEmptyString).min(1),
  expectedEntryIds,
});

const injectionCandidateSchema = z.strictObject({
  ...candidateBase,
  kind: z.literal('injection'),
  agentType: nonEmptyString,
  scope: scope.optional(),
  maxTokens: z.number().int().positive().optional(),
  expectedEntryIds,
});

const candidateSchema = z.discriminatedUnion('kind', [searchCandidateSchema, injectionCandidateSchema]);
const candidateListSchema = z.array(candidateSchema).min(1);

export type SearchRetrievalEvalCandidate = z.infer<typeof searchCandidateSchema>;
export type InjectionRetrievalEvalCandidate = z.infer<typeof injectionCandidateSchema>;
export type RetrievalEvalCandidate = z.infer<typeof candidateSchema>;

export function parseRetrievalEvalCandidate(input: unknown): RetrievalEvalCandidate {
  const result = candidateSchema.safeParse(input);
  if (!result.success) throw new Error(`Invalid retrieval eval candidate: ${result.error.message}`);
  return result.data;
}

export function parseRetrievalEvalCandidates(input: unknown): RetrievalEvalCandidate[] {
  const result = candidateListSchema.safeParse(input);
  if (!result.success) throw new Error(`Invalid retrieval eval candidates: ${result.error.message}`);
  return result.data;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, canonicalize(item)]));
  }
  return value;
}

/**
 * 内容版本字段清单固定并版本化；统计/执行结果不参与，避免正常消费让待审题过期。
 * sourceReferences 全量保留资格凭证与 learning.scope / supersedes 等正确性元数据。
 */
export function computeKnowledgeEntryContentVersion(entry: KnowledgeEntry): string {
  const input = {
    schema: KNOWLEDGE_ENTRY_CONTENT_VERSION,
    id: entry.id,
    type: entry.type,
    title: entry.title,
    content: entry.content,
    maturity: entry.maturity,
    consumptionMode: entry.consumptionMode,
    tags: [...entry.tags].sort(),
    applicablePhases: [...entry.applicablePhases].sort(),
    sourceReferences: entry.sourceReferences,
  };
  return createHash('sha256').update(JSON.stringify(canonicalize(input))).digest('hex');
}

export function createRetrievalEvalCandidateId(
  kind: RetrievalEvalCandidate['kind'],
  entryId: string,
  versionHash: string,
  ordinal: number,
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([KNOWLEDGE_ENTRY_CONTENT_VERSION, kind, entryId, versionHash, ordinal]))
    .digest('hex')
    .slice(0, 24);
  return `retrieval-${kind}-${digest}`;
}
