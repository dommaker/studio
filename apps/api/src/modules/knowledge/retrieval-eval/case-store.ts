import fs from 'node:fs';
import path from 'node:path';
import type { KnowledgeStore } from '@dommaker/harness';
import type { FileStore } from '@dommaker/studio-shared';
import { parseRetrievalEvalCases } from './cases.js';
import { computeKnowledgeEntryContentVersion, type RetrievalEvalCandidate } from './candidates.js';
import type { InjectionEvalCase, RetrievalEvalCaseSet, SearchEvalCase } from './types.js';

export class StaleRetrievalEvalCandidateError extends Error {}
export class RetrievalEvalCaseConflictError extends Error {}

function emptyCases(): RetrievalEvalCaseSet {
  return { schemaVersion: 1, searchCases: [], injectionCases: [] };
}

function toFormalCase(candidate: RetrievalEvalCandidate): SearchEvalCase | InjectionEvalCase {
  if (candidate.kind === 'search') {
    return {
      id: candidate.id,
      query: candidate.query,
      grepPatterns: candidate.grepPatterns,
      expectedEntryIds: candidate.expectedEntryIds,
    };
  }
  return {
    id: candidate.id,
    agentType: candidate.agentType,
    ...(candidate.scope !== undefined ? { scope: candidate.scope } : {}),
    ...(candidate.maxTokens !== undefined ? { maxTokens: candidate.maxTokens } : {}),
    expectedEntryIds: candidate.expectedEntryIds,
  };
}

function validateCurrentVersions(candidates: RetrievalEvalCandidate[], store: KnowledgeStore): void {
  for (const candidate of candidates) {
    const current = store.get(candidate.entryId);
    if (!current || computeKnowledgeEntryContentVersion(current) !== candidate.contentVersionHash) {
      throw new StaleRetrievalEvalCandidateError(`stale-candidate:${candidate.id}:${candidate.entryId}`);
    }
  }
}

/** 审批唯一写口：锁内重读、稳定 ID 去重合并、原 schema 校验、原子替换。 */
export async function mergeApprovedRetrievalEvalCandidates(args: {
  fileStore: FileStore;
  dataDir: string;
  store: KnowledgeStore;
  candidates: RetrievalEvalCandidate[];
}): Promise<{ added: number; skipped: number }> {
  const { fileStore, dataDir, store, candidates } = args;
  const casesFile = path.join(dataDir, 'cases.json');
  return fileStore.withLock(path.join(dataDir, 'cases.lock'), async () => {
    validateCurrentVersions(candidates, store);
    const exists = fs.existsSync(casesFile);
    const raw = await fileStore.readJsonUncached<unknown>(casesFile);
    if (exists && raw === null) throw new Error(`Retrieval eval cases are corrupt: ${casesFile}`);
    const current = raw === null ? emptyCases() : parseRetrievalEvalCases(raw);
    const existingById = new Map([...current.searchCases, ...current.injectionCases].map(testCase => [testCase.id, testCase]));
    const batchById = new Map<string, SearchEvalCase | InjectionEvalCase>();
    let added = 0;
    let skipped = 0;

    for (const candidate of candidates) {
      const projected = toFormalCase(candidate);
      const existing = existingById.get(candidate.id) ?? batchById.get(candidate.id);
      if (existing) {
        if (JSON.stringify(existing) !== JSON.stringify(projected)) {
          throw new RetrievalEvalCaseConflictError(`case-id-conflict:${candidate.id}`);
        }
        skipped++;
        continue;
      }
      batchById.set(candidate.id, projected);
      if (candidate.kind === 'search') current.searchCases.push(projected as SearchEvalCase);
      else current.injectionCases.push(projected as InjectionEvalCase);
      added++;
    }

    const merged = parseRetrievalEvalCases(current);
    if (added > 0) await fileStore.writeJson(casesFile, merged);
    return { added, skipped };
  });
}
