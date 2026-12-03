import { describe, expectTypeOf, it } from 'vitest';
import type { RetrievalEvalMetrics, RetrievalEvalReport, RunRetrievalEvalOptions } from '../index.js';

describe('retrieval eval public types', () => {
  it('keeps ranked metrics off Grep and exposes signed run records', () => {
    expectTypeOf<RetrievalEvalMetrics['grep']['cases'][number]>().not.toHaveProperty('recall5');
    expectTypeOf<RetrievalEvalMetrics['keyword']['cases'][number]>().toHaveProperty('recall10');
    expectTypeOf<RetrievalEvalReport['inputSignature']>().toEqualTypeOf<string>();
    expectTypeOf<RunRetrievalEvalOptions>().toEqualTypeOf<{ rootDir?: string; force?: boolean }>();
  });
});
