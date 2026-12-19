import { z } from 'zod';
import type { RetrievalEvalCaseSet } from './types.js';

const nonEmptyString = z.string().trim().min(1);
const expectedEntryIds = z.array(nonEmptyString).min(1).refine(ids => new Set(ids).size === ids.length, {
  message: 'expectedEntryIds must be unique',
});

const searchCaseSchema = z.strictObject({
  id: nonEmptyString,
  query: nonEmptyString,
  grepPatterns: z.array(nonEmptyString).min(1),
  expectedEntryIds,
});

const injectionCaseSchema = z.strictObject({
  id: nonEmptyString,
  agentType: nonEmptyString,
  scope: z.strictObject({
    companyId: nonEmptyString.optional(),
    projectId: nonEmptyString.optional(),
    repo: nonEmptyString.optional(),
    roleId: nonEmptyString.optional(),
  }).optional(),
  maxTokens: z.number().int().positive().optional(),
  expectedEntryIds,
});

const caseSetSchema = z.strictObject({
  schemaVersion: z.literal(1),
  searchCases: z.array(searchCaseSchema),
  injectionCases: z.array(injectionCaseSchema),
}).superRefine((cases, ctx) => {
  const seen = new Set<string>();
  for (const testCase of [...cases.searchCases, ...cases.injectionCases]) {
    if (seen.has(testCase.id)) {
      ctx.addIssue({ code: 'custom', message: `Duplicate case ID: ${testCase.id}` });
    }
    seen.add(testCase.id);
  }
});

export function parseRetrievalEvalCases(input: unknown): RetrievalEvalCaseSet {
  const result = caseSetSchema.safeParse(input);
  if (!result.success) throw new Error(`Invalid retrieval eval case set: ${result.error.message}`);
  return result.data;
}
