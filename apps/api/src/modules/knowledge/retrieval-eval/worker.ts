import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import yaml from 'js-yaml';
import { knowledgeService } from '../knowledge-service.js';
import { sharedStore } from '../knowledge-singletons.js';
import { UnifiedQuery } from '../engine/unified-query.js';
import {
  filterSearchEligibleEntries,
  queryInjectionCandidates,
  ruleContextInjectionExclusionReasons,
  signalInjectionExclusionReasons,
} from '../knowledge-consume.js';
import { parseRetrievalEvalCases } from './cases.js';
import type {
  CoverageMetric,
  EvalDataStatus,
  GrepCaseMetric,
  InjectionCaseMetric,
  InjectionEvalCase,
  KeywordCaseMetric,
  RetrievalEvalCaseSet,
  RetrievalEvalMetrics,
  SearchEvalCase,
} from './types.js';

interface EntryInfo {
  id: string;
  archived: boolean;
}

interface KnowledgeCatalog {
  byPath: Map<string, EntryInfo>;
  byId: Map<string, EntryInfo>;
}

function average(values: Array<number | null>): number | null {
  const present = values.filter((value): value is number => value !== null);
  return present.length ? present.reduce((sum, value) => sum + value, 0) / present.length : null;
}

function recall(expected: string[], returned: string[]): number {
  const ids = new Set(returned);
  return expected.filter(id => ids.has(id)).length / expected.length;
}

function missing(expected: string[], returned: string[]): string[] {
  const ids = new Set(returned);
  return expected.filter(id => !ids.has(id));
}

function uniqueSorted(ids: Iterable<string>): string[] {
  return [...new Set(ids)].sort();
}

function archivedPollution(returnedEntryIds: string[], archivedEntryIds: string[]): number | null {
  return returnedEntryIds.length ? archivedEntryIds.length / returnedEntryIds.length : null;
}

function dataStatus(cases: unknown[]): EvalDataStatus {
  return cases.length ? 'ok' : 'insufficient-data';
}

function parseFrontmatter(file: string): Record<string, unknown> {
  const raw = fs.readFileSync(file, 'utf8');
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) throw new Error(`Knowledge entry has no readable frontmatter: ${file}`);
  let meta: unknown;
  try {
    meta = yaml.load(match[1]);
  } catch (error) {
    throw new Error(`Knowledge entry frontmatter is invalid: ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    throw new Error(`Knowledge entry frontmatter is not an object: ${file}`);
  }
  return meta as Record<string, unknown>;
}

function entryInfo(file: string, archivedByLocation = false): EntryInfo {
  const meta = parseFrontmatter(file);
  if (typeof meta.id !== 'string' || !meta.id) throw new Error(`Knowledge entry has no ID: ${file}`);
  return {
    id: meta.id,
    archived: archivedByLocation || meta.maturity === 'archived' || meta.maturity === 'deprecated',
  };
}

function listMarkdownFiles(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  const files: string[] = [];
  function visit(dir: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && entry.name.endsWith('.md')) files.push(file);
    }
  }
  visit(root);
  return files.sort();
}

function buildKnowledgeCatalog(knowledgeDir: string): KnowledgeCatalog {
  const byPath = new Map<string, EntryInfo>();
  const byId = new Map<string, EntryInfo>();
  const indexFile = path.join(knowledgeDir, 'index.json');
  if (!fs.existsSync(indexFile)) return { byPath, byId };
  const index = JSON.parse(fs.readFileSync(indexFile, 'utf8')) as unknown;
  if (!Array.isArray(index)) throw new Error(`Knowledge index must be an array: ${indexFile}`);
  index.forEach((item, position) => {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id
      || typeof item.type !== 'string' || !item.type) {
      throw new Error(`Knowledge index entry ${position + 1} has no valid id + type: ${indexFile}`);
    }
    if (item.id.includes('/') || item.id.includes('\\') || item.type.includes('/') || item.type.includes('\\')) {
      throw new Error(`Knowledge index entry ${position + 1} has an unsafe id or type: ${indexFile}`);
    }
    if (byId.has(item.id)) throw new Error(`Duplicate knowledge index ID: ${item.id}`);
    const file = path.join(knowledgeDir, `${item.type}-${item.id}.md`);
    if (!fs.existsSync(file)) throw new Error(`Knowledge index entry file is missing: ${file}`);
    const info = entryInfo(file);
    if (info.id !== item.id) throw new Error(`Knowledge index ID does not match frontmatter: ${file}`);
    byPath.set(path.resolve(file), info);
    byId.set(info.id, info);
  });
  return { byPath, byId };
}

function mapGrepFiles(files: string[], knowledgeDir: string, catalog: KnowledgeCatalog): EntryInfo[] {
  const mapped = new Map<string, EntryInfo>();
  for (const file of files) {
    const absolute = path.resolve(file);
    const indexed = catalog.byPath.get(absolute);
    if (indexed) {
      mapped.set(indexed.id, indexed);
      continue;
    }
    const relative = path.relative(knowledgeDir, absolute);
    if (relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
      throw new Error(`Grep returned a file outside the knowledge directory: ${absolute}`);
    }
    if (!relative.startsWith(`archive${path.sep}`)) {
      throw new Error(`Grep hit is not registered in index.json: ${absolute}`);
    }
    const info = entryInfo(absolute, true);
    mapped.set(info.id, info);
  }
  return [...mapped.values()];
}

function validateExpectedEntries(cases: RetrievalEvalCaseSet, knowledgeDir: string, catalog: KnowledgeCatalog): void {
  const expectedIds = uniqueSorted([
    ...cases.searchCases.flatMap(testCase => testCase.expectedEntryIds),
    ...cases.injectionCases.flatMap(testCase => testCase.expectedEntryIds),
  ]);
  const archiveFiles = listMarkdownFiles(path.join(knowledgeDir, 'archive'));
  for (const id of expectedIds) {
    const indexed = catalog.byId.get(id);
    if (indexed?.archived) throw new Error(`Archived entry cannot be expected: ${id}`);
    if (indexed) continue;
    let archivedMatch = false;
    for (const file of archiveFiles) {
      try {
        if (parseFrontmatter(file).id === id) {
          archivedMatch = true;
          break;
        }
      } catch {
        continue;
      }
    }
    if (archivedMatch) throw new Error(`Archived entry cannot be expected: ${id}`);
    throw new Error(`Expected entry is not present in the knowledge index: ${id}`);
  }
}

function runRg(pattern: string, knowledgeDir: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn('rg', [
      '--files-with-matches',
      '--fixed-strings',
      '--case-sensitive',
      '--glob', '*.md',
      '--', pattern, knowledgeDir,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.once('error', error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        reject(new Error('rg is required for retrieval evaluation but was not found on PATH'));
      } else reject(error);
    });
    child.once('close', code => {
      if (code === 0 || code === 1) {
        resolve(stdout.split(/\r?\n/).filter(Boolean));
      } else reject(new Error(`rg failed with exit code ${code ?? 'unknown'}: ${stderr.trim()}`));
    });
  });
}

async function evaluateGrep(cases: SearchEvalCase[], knowledgeDir: string, catalog: KnowledgeCatalog): Promise<GrepCaseMetric[]> {
  const metrics: GrepCaseMetric[] = [];
  for (const testCase of cases) {
    const hitFiles = new Set<string>();
    for (const pattern of testCase.grepPatterns) {
      for (const file of await runRg(pattern, knowledgeDir)) hitFiles.add(file);
    }
    const entries = mapGrepFiles([...hitFiles], knowledgeDir, catalog);
    const returnedEntryIds = uniqueSorted(entries.map(entry => entry.id));
    const archivedEntryIds = uniqueSorted(entries.filter(entry => entry.archived).map(entry => entry.id));
    const recallAll = recall(testCase.expectedEntryIds, returnedEntryIds);
    metrics.push({
      id: testCase.id,
      recallAll,
      completeMiss: recallAll === 0,
      archivedPollutionRate: archivedPollution(returnedEntryIds, archivedEntryIds),
      returnedEntryIds,
      archivedEntryIds,
      missingEntryIds: missing(testCase.expectedEntryIds, returnedEntryIds),
    });
  }
  return metrics;
}

async function evaluateKeyword(cases: SearchEvalCase[]): Promise<KeywordCaseMetric[]> {
  const metrics: KeywordCaseMetric[] = [];
  for (const testCase of cases) {
    const results = await knowledgeService.search(testCase.query, { limit: 10 });
    const returnedEntryIds = results.map(result => result.entry.id);
    const returned = new Set(returnedEntryIds);
    const archivedEntryIds = results.filter(result => result.entry.maturity === 'archived' || result.entry.maturity === 'deprecated')
      .map(result => result.entry.id);
    metrics.push({
      id: testCase.id,
      recall5: recall(testCase.expectedEntryIds, returnedEntryIds.slice(0, 5)),
      recall10: recall(testCase.expectedEntryIds, returnedEntryIds),
      archivedPollutionRate: archivedPollution(returnedEntryIds, archivedEntryIds),
      returnedEntryIds,
      archivedEntryIds,
      missingEntryIds: testCase.expectedEntryIds.filter(id => !returned.has(id)),
    });
  }
  return metrics;
}

function readEvents(eventsFile: string): any[] {
  if (!fs.existsSync(eventsFile)) return [];
  return fs.readFileSync(eventsFile, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}

async function evaluateInjection(cases: InjectionEvalCase[], eventsFile: string, catalog: KnowledgeCatalog): Promise<InjectionCaseMetric[]> {
  const metrics: InjectionCaseMetric[] = [];
  for (const testCase of cases) {
    const eventOffset = readEvents(eventsFile).length;
    const result = await knowledgeService.injectContext(testCase.agentType, {
      scope: testCase.scope,
      maxTokens: testCase.maxTokens,
    });
    const trimEvents = readEvents(eventsFile).slice(eventOffset).filter(event => {
      if (event.type !== 'knowledge:inject-trimmed') return false;
      try {
        const payload = typeof event.payload === 'string' ? JSON.parse(event.payload) : event.payload;
        return payload.agentType === testCase.agentType;
      } catch {
        return false;
      }
    });
    let preTrimEntryIds = [...result.injectedIds];
    let trimmedEntryIds: string[] = [];
    if (trimEvents.length) {
      const event = trimEvents.at(-1);
      const payload = typeof event.payload === 'string' ? JSON.parse(event.payload) : event.payload;
      preTrimEntryIds = uniqueSorted([...(payload.keptIds ?? []), ...(payload.trimmedIds ?? [])]);
      trimmedEntryIds = uniqueSorted(payload.trimmedIds ?? []);
    }
    const archivedEntryIds = result.injectedIds.filter(id => catalog.byId.get(id)?.archived);
    metrics.push({
      id: testCase.id,
      preTrimRecall: recall(testCase.expectedEntryIds, preTrimEntryIds),
      postTrimRecall: recall(testCase.expectedEntryIds, result.injectedIds),
      archivedPollutionRate: archivedPollution(result.injectedIds, archivedEntryIds),
      preTrimEntryIds,
      injectedIds: result.injectedIds,
      trimmedEntryIds,
      trimmedExpectedEntryIds: testCase.expectedEntryIds.filter(id => trimmedEntryIds.includes(id)),
      preTrimMissingEntryIds: missing(testCase.expectedEntryIds, preTrimEntryIds),
      missingEntryIds: missing(testCase.expectedEntryIds, result.injectedIds),
      archivedEntryIds,
    });
  }
  return metrics;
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

function computeSearchCoverage(cases: SearchEvalCase[]): CoverageMetric {
  const eligible = filterSearchEligibleEntries(sharedStore.list({})).map(entry => entry.id);
  const covered = cases.flatMap(testCase => testCase.expectedEntryIds).filter(id => eligible.includes(id));
  return coverageMetric(cases, eligible, covered);
}

async function computeInjectionCoverage(cases: InjectionEvalCase[]): Promise<RetrievalEvalMetrics['injectionCoverage']> {
  const query = new UnifiedQuery(sharedStore);
  const allEntries = sharedStore.list({ excludeArchived: false });
  const eligibleByCase = new Map<string, Set<string>>();
  for (const testCase of cases) {
    const { rules, context, signals } = await queryInjectionCandidates(
      query,
      testCase.agentType,
      testCase.scope,
    );
    eligibleByCase.set(testCase.id, new Set([...rules, ...context, ...signals].map(entry => entry.id)));
  }

  const eligible = new Set([...eligibleByCase.values()].flatMap(ids => [...ids]));
  const covered = new Set<string>();
  for (const testCase of cases) {
    const eligibleForCase = eligibleByCase.get(testCase.id)!;
    for (const id of testCase.expectedEntryIds) if (eligibleForCase.has(id)) covered.add(id);
  }
  const excludedEntries = allEntries.filter(entry => !eligible.has(entry.id)).map(entry => {
    if (entry.consumptionMode === 'reference') return { entryId: entry.id, reasons: ['reference-hint-only'] };
    const reasons = entry.consumptionMode === 'signal'
      ? signalInjectionExclusionReasons(entry)
      : ruleContextInjectionExclusionReasons(entry);
    return { entryId: entry.id, reasons: reasons.length ? reasons : ['unified-query-not-eligible'] };
  }).sort((a, b) => a.entryId.localeCompare(b.entryId));
  return { ...coverageMetric(cases, eligible, covered), excludedEntries };
}

async function evaluate(rootDir: string): Promise<RetrievalEvalMetrics> {
  const knowledgeDir = path.join(rootDir, 'knowledge');
  const eventsFile = process.env.STUDIO_EVENTS_FILE!;
  const cases = parseRetrievalEvalCases(JSON.parse(fs.readFileSync(
    path.join(rootDir, 'retrieval-evals', 'cases.json'), 'utf8',
  )));
  const catalog = buildKnowledgeCatalog(knowledgeDir);
  validateExpectedEntries(cases, knowledgeDir, catalog);

  const grepCases = await evaluateGrep(cases.searchCases, knowledgeDir, catalog);
  const keywordCases = await evaluateKeyword(cases.searchCases);
  const injectionCases = await evaluateInjection(cases.injectionCases, eventsFile, catalog);
  const injectionCoverage = await computeInjectionCoverage(cases.injectionCases);
  return {
    grep: {
      status: dataStatus(grepCases),
      cases: grepCases,
      macro: {
        recallAll: average(grepCases.map(testCase => testCase.recallAll)),
        completeMissRate: average(grepCases.map(testCase => testCase.completeMiss ? 1 : 0)),
        archivedPollutionRate: average(grepCases.map(testCase => testCase.archivedPollutionRate)),
      },
    },
    keyword: {
      status: dataStatus(keywordCases),
      cases: keywordCases,
      macro: {
        recall5: average(keywordCases.map(testCase => testCase.recall5)),
        recall10: average(keywordCases.map(testCase => testCase.recall10)),
        archivedPollutionRate: average(keywordCases.map(testCase => testCase.archivedPollutionRate)),
      },
    },
    injection: {
      status: dataStatus(injectionCases),
      cases: injectionCases,
      macro: {
        preTrimRecall: average(injectionCases.map(testCase => testCase.preTrimRecall)),
        postTrimRecall: average(injectionCases.map(testCase => testCase.postTrimRecall)),
        archivedPollutionRate: average(injectionCases.map(testCase => testCase.archivedPollutionRate)),
      },
    },
    searchCoverage: computeSearchCoverage(cases.searchCases),
    injectionCoverage,
  };
}

export async function runRetrievalEvalWorker(inputFile: string): Promise<void> {
  const input = JSON.parse(fs.readFileSync(inputFile, 'utf8')) as { rootDir: string };
  const outputFile = path.join(input.rootDir, 'worker-output.json');
  try {
    const metrics = await evaluate(input.rootDir);
    fs.writeFileSync(outputFile, JSON.stringify({ metrics }));
  } catch (error) {
    fs.writeFileSync(outputFile, JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
  }
}
