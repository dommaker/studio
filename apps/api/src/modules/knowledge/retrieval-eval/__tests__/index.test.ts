import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { runRetrievalEval } from '../index.js';
import { makeRoot, readRuns } from './test-helpers.js';

describe('retrieval eval public entry', () => {
  it('runs fixed-string Grep cases, maps exact entry IDs and appends a signed successful run', async () => {
    const root = makeRoot();

    const report = await runRetrievalEval({ rootDir: root });

    expect(report.status).toBe('succeeded');
    expect(report.metrics?.grep.status).toBe('ok');
    expect(report.metrics?.grep.cases).toEqual([
      expect.objectContaining({
        id: 'search-orion-checklist',
        recallAll: 1,
        completeMiss: false,
        archivedPollutionRate: 0.5,
        returnedEntryIds: expect.arrayContaining(['demo-release-checklist', 'demo-archived-orion']),
        missingEntryIds: [],
      }),
    ]);
    expect(report.metrics?.grep.macro).toEqual({
      recallAll: 1,
      completeMissRate: 0,
      archivedPollutionRate: 0.5,
    });
    expect(report.metrics?.grep.cases[0]).not.toHaveProperty('recall5');
    expect(report.metrics?.grep.cases[0]).not.toHaveProperty('recall10');

    const runs = readRuns(root);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toEqual(expect.objectContaining({
      runId: report.runId,
      status: 'succeeded',
      inputSignature: report.inputSignature,
      knowledgeHash: report.knowledgeHash,
      caseSetHash: report.caseSetHash,
      snapshotsHash: report.snapshotsHash,
      promptOverridesHash: report.promptOverridesHash,
      runnerVersion: report.runnerVersion,
      studioVersion: report.studioVersion,
      harnessVersion: report.harnessVersion,
    }));
    expect(report.inputSignature).toMatch(/^[a-f0-9]{64}$/);
  });

  it('exposes studio knowledge eval --force as an offline JSON command', () => {
    const root = makeRoot();
    const result = spawnSync(process.execPath, [
      path.join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs'),
      path.join(process.cwd(), 'apps', 'api', 'src', 'cli', 'studio-cli.ts'),
      'knowledge',
      'eval',
      '--force',
    ], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        STUDIO_HOME: root,
        STUDIO_DATA_DIR: path.join(root, 'data'),
        STUDIO_EVENTS_FILE: path.join(root, 'logs', 'studio-events.jsonl'),
        STUDIO_PROMPT_OVERRIDES_DIR: path.join(root, 'prompt-overrides'),
      },
      encoding: 'utf8',
      timeout: 60_000,
    });

    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.status).toBe('succeeded');
    expect(report.metrics.grep.cases[0].recallAll).toBe(1);
    expect(readRuns(root)).toHaveLength(1);
  });
});
