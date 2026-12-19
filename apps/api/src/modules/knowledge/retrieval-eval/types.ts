import type { KnowledgeScopeContext } from '../learning-metadata.js';

export interface SearchEvalCase {
  id: string;
  query: string;
  grepPatterns: string[];
  expectedEntryIds: string[];
}

export interface InjectionEvalCase {
  id: string;
  agentType: string;
  scope?: KnowledgeScopeContext;
  maxTokens?: number;
  expectedEntryIds: string[];
}

export interface RetrievalEvalCaseSet {
  schemaVersion: 1;
  searchCases: SearchEvalCase[];
  injectionCases: InjectionEvalCase[];
}

export type EvalDataStatus = 'ok' | 'insufficient-data';

export interface GrepCaseMetric {
  id: string;
  recallAll: number;
  completeMiss: boolean;
  archivedPollutionRate: number | null;
  returnedEntryIds: string[];
  archivedEntryIds: string[];
  missingEntryIds: string[];
}

export interface KeywordCaseMetric {
  id: string;
  recall5: number;
  recall10: number;
  archivedPollutionRate: number | null;
  returnedEntryIds: string[];
  archivedEntryIds: string[];
  missingEntryIds: string[];
}

export interface InjectionCaseMetric {
  id: string;
  preTrimRecall: number;
  postTrimRecall: number;
  archivedPollutionRate: number | null;
  preTrimEntryIds: string[];
  injectedIds: string[];
  trimmedEntryIds: string[];
  trimmedExpectedEntryIds: string[];
  preTrimMissingEntryIds: string[];
  missingEntryIds: string[];
  archivedEntryIds: string[];
}

export interface RetrievalEvalMetrics {
  grep: {
    status: EvalDataStatus;
    cases: GrepCaseMetric[];
    macro: {
      recallAll: number | null;
      completeMissRate: number | null;
      archivedPollutionRate: number | null;
    };
  };
  keyword: {
    status: EvalDataStatus;
    cases: KeywordCaseMetric[];
    macro: {
      recall5: number | null;
      recall10: number | null;
      archivedPollutionRate: number | null;
    };
  };
  injection: {
    status: EvalDataStatus;
    cases: InjectionCaseMetric[];
    macro: {
      preTrimRecall: number | null;
      postTrimRecall: number | null;
      archivedPollutionRate: number | null;
    };
  };
  searchCoverage: CoverageMetric;
  injectionCoverage: CoverageMetric & {
    excludedEntries: Array<{ entryId: string; reasons: string[] }>;
  };
}

export interface CoverageMetric {
  status: EvalDataStatus;
  eligibleCount: number;
  coveredCount: number;
  coverageRate: number | null;
  eligibleEntryIds: string[];
  coveredEntryIds: string[];
  uncoveredEntryIds: string[];
}

export interface RetrievalEvalRunRecord {
  runId: string;
  status: 'succeeded' | 'failed';
  startedAt: string;
  finishedAt: string;
  error?: string;
  inputSignature: string;
  knowledgeHash: string;
  caseSetHash: string;
  snapshotsHash: string;
  promptOverridesHash: string;
  runnerVersion: string;
  studioVersion: string;
  harnessVersion: string;
  metrics?: RetrievalEvalMetrics;
}

export interface RetrievalEvalReport extends RetrievalEvalRunRecord {
  skipped?: boolean;
}

export interface RunRetrievalEvalOptions {
  rootDir?: string;
  force?: boolean;
}
