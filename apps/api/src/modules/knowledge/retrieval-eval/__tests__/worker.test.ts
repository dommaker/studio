import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { runRetrievalEval } from '../index.js';
import { addEntry, makeRoot, readRuns, writeCases } from './test-helpers.js';

interface RgCall {
  event: 'start' | 'end';
  args?: string[];
}

function recordRgCalls(root: string): () => RgCall[] {
  const binDir = path.join(root, 'rg-bin');
  const logFile = path.join(root, 'rg-calls.jsonl');
  const realRg = execFileSync('which', ['rg'], { encoding: 'utf8' }).trim();
  fs.mkdirSync(binDir);
  fs.writeFileSync(path.join(binDir, 'rg'), `#!${process.execPath}
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const args = process.argv.slice(2);
const log = value => fs.appendFileSync(process.env.RG_CALL_LOG, JSON.stringify(value) + '\\n');
log({ event: 'start', args });
const child = spawn(process.env.REAL_RG, args, { stdio: ['ignore', 'pipe', 'pipe'] });
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
child.once('error', error => { console.error(error.message); process.exit(127); });
child.once('close', code => { log({ event: 'end' }); process.exit(code ?? 1); });
`, { mode: 0o755 });
  vi.stubEnv('REAL_RG', realRg);
  vi.stubEnv('RG_CALL_LOG', logFile);
  vi.stubEnv('PATH', `${binDir}:${process.env.PATH}`);
  return () => fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as RgCall);
}

describe('retrieval eval worker', () => {
  it('combines a case\'s fixed strings into one real rg call', async () => {
    const root = makeRoot();
    const readRgCalls = recordRgCalls(root);
    addEntry(root, { id: 'demo-alpha', content: 'alpha literal' });
    addEntry(root, { id: 'demo-beta', content: 'beta literal' });
    writeCases(root, {
      schemaVersion: 1,
      searchCases: [{
        id: 'search-multiple-patterns',
        query: 'alpha beta',
        grepPatterns: ['alpha literal', 'beta literal'],
        expectedEntryIds: ['demo-alpha', 'demo-beta'],
      }],
      injectionCases: [],
    });

    const report = await runRetrievalEval({ rootDir: root });

    expect(report.status).toBe('succeeded');
    expect(report.metrics?.grep.cases[0]).toEqual({
      id: 'search-multiple-patterns',
      recallAll: 1,
      completeMiss: false,
      archivedPollutionRate: 0,
      returnedEntryIds: ['demo-alpha', 'demo-beta'],
      archivedEntryIds: [],
      missingEntryIds: [],
    });
    const calls = readRgCalls();
    expect(calls.map(call => call.event)).toEqual(['start', 'end']);
    expect(calls[0].args).toEqual([
      '--files-with-matches',
      '--fixed-strings',
      '--case-sensitive',
      '--glob', '*.md',
      '-e', 'alpha literal',
      '-e', 'beta literal',
      '--', expect.stringMatching(/[\\/]knowledge$/),
    ]);
  });
  it('preserves literal Grep metrics and runs multiple cases serially', async () => {
    const root = makeRoot();
    const readRgCalls = recordRgCalls(root);
    addEntry(root, {
      id: 'demo-literal',
      content: 'Literal [release]+ and -leading.\nShared hit.\nCaseSensitive',
    });
    addEntry(root, { id: 'demo-second', content: 'Second needle.\nShared hit.' });
    writeCases(root, {
      schemaVersion: 1,
      searchCases: [
        {
          id: 'search-literal-union',
          query: 'literal union',
          grepPatterns: ['[release]+', '-leading', '[release]+', 'Second needle.', 'not present'],
          expectedEntryIds: ['demo-literal', 'demo-second'],
        },
        {
          id: 'search-case-miss',
          query: 'case miss',
          grepPatterns: ['casesensitive'],
          expectedEntryIds: ['demo-literal'],
        },
        {
          id: 'search-case-hit',
          query: 'case hit',
          grepPatterns: ['CaseSensitive', 'Shared hit.'],
          expectedEntryIds: ['demo-literal', 'demo-second'],
        },
        {
          id: 'search-archived',
          query: 'orion checklist',
          grepPatterns: ['orion checklist'],
          expectedEntryIds: ['demo-release-checklist'],
        },
      ],
      injectionCases: [],
    });

    const report = await runRetrievalEval({ rootDir: root });

    expect(report.status).toBe('succeeded');
    expect(report.metrics?.grep.cases).toEqual([
      {
        id: 'search-literal-union',
        recallAll: 1,
        completeMiss: false,
        archivedPollutionRate: 0,
        returnedEntryIds: ['demo-literal', 'demo-second'],
        archivedEntryIds: [],
        missingEntryIds: [],
      },
      {
        id: 'search-case-miss',
        recallAll: 0,
        completeMiss: true,
        archivedPollutionRate: null,
        returnedEntryIds: [],
        archivedEntryIds: [],
        missingEntryIds: ['demo-literal'],
      },
      {
        id: 'search-case-hit',
        recallAll: 1,
        completeMiss: false,
        archivedPollutionRate: 0,
        returnedEntryIds: ['demo-literal', 'demo-second'],
        archivedEntryIds: [],
        missingEntryIds: [],
      },
      {
        id: 'search-archived',
        recallAll: 1,
        completeMiss: false,
        archivedPollutionRate: 0.5,
        returnedEntryIds: ['demo-archived-orion', 'demo-release-checklist'],
        archivedEntryIds: ['demo-archived-orion'],
        missingEntryIds: [],
      },
    ]);
    expect(report.metrics?.grep.macro.recallAll).toBe(0.75);
    expect(report.metrics?.grep.macro.completeMissRate).toBe(0.25);
    expect(report.metrics?.grep.macro.archivedPollutionRate).toBeCloseTo(1 / 6);
    const calls = readRgCalls();
    expect(calls.map(call => call.event)).toEqual([
      'start', 'end',
      'start', 'end',
      'start', 'end',
      'start', 'end',
    ]);
    expect(calls.filter(call => call.event === 'start').map(call => call.args?.slice(5, -2))).toEqual([
      ['-e', '[release]+', '-e', '-leading', '-e', '[release]+', '-e', 'Second needle.', '-e', 'not present'],
      ['-e', 'casesensitive'],
      ['-e', 'CaseSensitive', '-e', 'Shared hit.'],
      ['-e', 'orion checklist'],
    ]);
  });

  it('uses index id and type instead of splitting hyphenated filenames', async () => {
    const root = makeRoot();
    writeCases(root, {
      schemaVersion: 1,
      searchCases: [{
        id: 'search-hyphenated-id',
        query: 'nebula cache',
        grepPatterns: ['nebula cache'],
        expectedEntryIds: ['demo-cache-with-hyphens'],
      }],
      injectionCases: [],
    });

    const report = await runRetrievalEval({ rootDir: root });

    expect(report.status).toBe('succeeded');
    expect(report.metrics?.grep.cases[0]).toEqual(expect.objectContaining({
      recallAll: 1,
      returnedEntryIds: ['demo-cache-with-hyphens'],
      missingEntryIds: [],
    }));
  });

  it('calls real keyword search and distinguishes recall at five and ten', async () => {
    const root = makeRoot();
    for (let i = 0; i < 5; i++) addEntry(root, { id: `demo-nebula-verified-${i}` });
    addEntry(root, { id: 'demo-nebula-draft-target', maturity: 'draft' });
    addEntry(root, { id: 'demo-nebula-deprecated', maturity: 'deprecated' });
    addEntry(root, { id: 'demo-reference-only', consumptionMode: 'reference' });
    writeCases(root, {
      schemaVersion: 1,
      searchCases: [{
        id: 'search-nebula-ranking',
        query: 'nebula',
        grepPatterns: ['nebula'],
        expectedEntryIds: ['demo-nebula-draft-target'],
      }],
      injectionCases: [],
    });

    const report = await runRetrievalEval({ rootDir: root });

    expect(report.status).toBe('succeeded');
    expect(report.metrics?.keyword.cases[0]).toEqual(expect.objectContaining({
      recall5: 0,
      recall10: 1,
      archivedPollutionRate: 0,
      missingEntryIds: [],
    }));
    expect(report.metrics?.keyword.macro).toEqual({ recall5: 0, recall10: 1, archivedPollutionRate: 0 });
    expect(report.metrics?.searchCoverage.status).toBe('ok');
    expect(report.metrics?.searchCoverage.coveredEntryIds).toContain('demo-nebula-draft-target');
    expect(report.metrics?.searchCoverage.eligibleEntryIds).not.toContain('demo-nebula-deprecated');
    expect(report.metrics?.keyword.cases[0].returnedEntryIds).not.toContain('demo-nebula-deprecated');
    expect(report.metrics?.searchCoverage.uncoveredEntryIds).toContain('demo-cache-with-hyphens');
    expect(report.metrics?.injectionCoverage.excludedEntries).toEqual(expect.arrayContaining([
      { entryId: 'demo-reference-only', reasons: ['reference-hint-only'] },
      expect.objectContaining({ entryId: 'demo-nebula-draft-target', reasons: expect.arrayContaining(['maturity-not-injectable']) }),
    ]));
  });

  it('takes pre-trim IDs from the isolated trim event and reports expected IDs lost to trimming', async () => {
    const root = makeRoot();
    writeCases(root, {
      schemaVersion: 1,
      searchCases: [],
      injectionCases: [{
        id: 'inject-tiny-budget',
        agentType: 'implement',
        maxTokens: 1,
        expectedEntryIds: ['demo-release-checklist'],
      }],
    });

    const report = await runRetrievalEval({ rootDir: root });

    expect(report.status).toBe('succeeded');
    expect(report.metrics?.injection.cases[0]).toEqual(expect.objectContaining({
      preTrimRecall: 1,
      postTrimRecall: 0,
      preTrimEntryIds: expect.arrayContaining(['demo-release-checklist']),
      injectedIds: [],
      trimmedExpectedEntryIds: ['demo-release-checklist'],
      missingEntryIds: ['demo-release-checklist'],
    }));
    expect(report.metrics?.injection.macro).toEqual({ preTrimRecall: 1, postTrimRecall: 0, archivedPollutionRate: null });
  });

  it('fails on an unidentifiable archived Grep hit instead of silently dropping it', async () => {
    const root = makeRoot();
    fs.writeFileSync(path.join(root, 'knowledge', 'archive', 'unknown-entry.md'), 'orion checklist without frontmatter\n');

    const report = await runRetrievalEval({ rootDir: root });

    expect(report.status).toBe('failed');
    expect(report.error).toContain('unknown-entry.md');
    expect(readRuns(root)[0].status).toBe('failed');
  });
});
