import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterEach, vi } from 'vitest';

const SAMPLE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'sample');
const roots: string[] = [];

export function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-retrieval-eval-test-'));
  roots.push(root);
  fs.cpSync(SAMPLE_DIR, root, { recursive: true });
  return root;
}

export function casesPath(root: string): string {
  return path.join(root, 'retrieval-evals', 'cases.json');
}

export function readCases(root: string): any {
  return JSON.parse(fs.readFileSync(casesPath(root), 'utf8'));
}

export function writeCases(root: string, cases: unknown): void {
  fs.writeFileSync(casesPath(root), JSON.stringify(cases, null, 2) + '\n');
}

export function readRuns(root: string): any[] {
  const file = path.join(root, 'retrieval-evals', 'runs.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

export function addEntry(root: string, options: {
  id: string;
  title?: string;
  content?: string;
  maturity?: string;
  consumptionMode?: string;
  tags?: string[];
}): void {
  const id = options.id;
  const maturity = options.maturity ?? 'verified';
  const consumptionMode = options.consumptionMode ?? 'signal';
  const file = path.join(root, 'knowledge', `guideline-${id}.md`);
  fs.writeFileSync(file, `---
id: ${id}
type: guideline
title: ${options.title ?? id}
maturity: ${maturity}
layer: project
created: '2026-01-01T00:00:00.000Z'
lastReferenced: '2026-01-01T00:00:00.000Z'
contributors: []
projects: []
tags: [${(options.tags ?? ['sample']).join(', ')}]
applicablePhases: []
sourceReferences:
  - timestamp: '2026-01-01T00:00:00.000Z'
    learning:
      scope:
        kind: global
      extractionVersion: sample-1
      revision: 1
      outcome:
        execution: unknown
        verification: unknown
        delivery: unknown
referencedBy: []
consumptionMode: ${consumptionMode}
origin: human
---
${options.content ?? `Fictional nebula material for ${id}.`}
`);
  const indexFile = path.join(root, 'knowledge', 'index.json');
  const index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  index.push({
    id,
    type: 'guideline',
    title: options.title ?? id,
    maturity,
    layer: 'project',
    tags: options.tags ?? ['sample'],
    applicablePhases: [],
    lastReferenced: '2026-01-01T00:00:00.000Z',
    created: '2026-01-01T00:00:00.000Z',
    consumptionMode,
    origin: 'human',
    tokenCount: 20,
  });
  fs.writeFileSync(indexFile, JSON.stringify(index, null, 2) + '\n');
}

export function snapshotInputs(root: string): Record<string, string> {
  const snapshot: Record<string, string> = {};
  function visit(dir: string): void {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      const relative = path.relative(root, file);
      if (relative === path.join('retrieval-evals', 'runs.jsonl')) continue;
      if (entry.isDirectory()) visit(file);
      else snapshot[relative] = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    }
  }
  visit(root);
  return snapshot;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
