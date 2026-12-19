import type { KnowledgeStore } from '@dommaker/harness';
import { UnifiedQuery } from '../engine/unified-query.js';
import {
  filterSearchEligibleEntries,
  queryInjectionCandidates,
  ruleContextInjectionExclusionReasons,
  signalInjectionExclusionReasons,
} from '../knowledge-consume.js';
import type {
  CoverageMetric,
  RetrievalEvalCaseSet,
  RetrievalEvalMetrics,
} from './types.js';

export interface RetrievalEvalCoverage {
  searchCoverage: CoverageMetric;
  injectionCoverage: RetrievalEvalMetrics['injectionCoverage'];
  /** 候选生成复用每条正式注入题的资格结果，不另写一套注入判定。 */
  injectionCaseEligibility: Map<string, Set<string>>;
}

function uniqueSorted(ids: Iterable<string>): string[] {
  return [...new Set(ids)].sort();
}

function coverageMetric(
  cases: unknown[],
  eligibleEntryIds: Iterable<string>,
  coveredEntryIds: Iterable<string>,
): CoverageMetric {
  const eligible = uniqueSorted(eligibleEntryIds);
  const covered = uniqueSorted(coveredEntryIds);
  const coveredSet = new Set(covered);
  const sufficient = cases.length > 0 && eligible.length > 0;
  return {
    status: sufficient ? 'ok' : 'insufficient-data',
    eligibleCount: eligible.length,
    coveredCount: covered.length,
    coverageRate: sufficient ? covered.length / eligible.length : null,
    eligibleEntryIds: eligible,
    coveredEntryIds: covered,
    uncoveredEntryIds: eligible.filter(id => !coveredSet.has(id)),
  };
}

export async function computeRetrievalEvalCoverage(
  cases: RetrievalEvalCaseSet,
  store: KnowledgeStore,
): Promise<RetrievalEvalCoverage> {
  const searchEligible = filterSearchEligibleEntries(store.list({})).map(entry => entry.id);
  const searchCovered = cases.searchCases.flatMap(testCase => testCase.expectedEntryIds)
    .filter(id => searchEligible.includes(id));
  const searchCoverage = coverageMetric(cases.searchCases, searchEligible, searchCovered);

  const query = new UnifiedQuery(store);
  const allEntries = store.list({ excludeArchived: false });
  const injectionCaseEligibility = new Map<string, Set<string>>();
  for (const testCase of cases.injectionCases) {
    const { rules, context, signals } = await queryInjectionCandidates(
      query,
      testCase.agentType,
      testCase.scope,
    );
    injectionCaseEligibility.set(testCase.id, new Set([...rules, ...context, ...signals].map(entry => entry.id)));
  }

  const eligible = new Set([...injectionCaseEligibility.values()].flatMap(ids => [...ids]));
  const covered = new Set<string>();
  for (const testCase of cases.injectionCases) {
    const eligibleForCase = injectionCaseEligibility.get(testCase.id)!;
    for (const id of testCase.expectedEntryIds) if (eligibleForCase.has(id)) covered.add(id);
  }
  const excludedEntries = allEntries.filter(entry => !eligible.has(entry.id)).map(entry => {
    if (entry.consumptionMode === 'reference') return { entryId: entry.id, reasons: ['reference-hint-only'] };
    const reasons = entry.consumptionMode === 'signal'
      ? signalInjectionExclusionReasons(entry)
      : ruleContextInjectionExclusionReasons(entry);
    return { entryId: entry.id, reasons: reasons.length ? reasons : ['unified-query-not-eligible'] };
  }).sort((a, b) => a.entryId.localeCompare(b.entryId));
  const injectionCoverage = {
    ...coverageMetric(cases.injectionCases, eligible, covered),
    excludedEntries,
  };
  return { searchCoverage, injectionCoverage, injectionCaseEligibility };
}
