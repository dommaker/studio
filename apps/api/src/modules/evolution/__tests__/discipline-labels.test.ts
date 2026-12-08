/**
 * discipline-labels（#640 Step 1.5 标注回写）单测：
 *   - append-only JSONL 落 <dataDir>/evolution/discipline-labels.jsonl，独立于事故台账
 *   - 同 (repo, ruleId, ref) 最新裁定生效
 *   - 精确率按 ruleId+detector 聚合（detector 从事故台账反查，缺失归 unknown）
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { FileStore } from '@dommaker/studio-shared';
import {
  appendDisciplineLabel,
  disciplineLabelsPath,
  latestDisciplineLabels,
  loadDisciplineLabels,
  summarizeDisciplinePrecision,
  type DisciplineLabelEntry,
} from '../discipline-labels';
import type { IncidentEntry } from '../incident-ledger';

let tmpDir: string;
let fileStore: FileStore;

function makeLabel(over: Partial<DisciplineLabelEntry> = {}): DisciplineLabelEntry {
  return {
    repo: '/repo',
    ruleId: 'app_public_repo_sanitization',
    ref: 'commit:aaa',
    verdict: 'violation',
    note: '文档新增行确实含内网地址',
    labeledAt: '2026-12-08T10:00:00.000Z',
    labeledBy: 'operator',
    ...over,
  };
}

function makeIncident(over: Partial<IncidentEntry> = {}): IncidentEntry {
  return {
    date: '2026-12-01T10:00:00.000Z',
    kind: 'incident-commit',
    ref: 'commit:aaa',
    summary: 'x',
    source: 'counter:app_public_repo_sanitization',
    ruleId: 'app_public_repo_sanitization',
    detector: 'infra-shape-in-docs',
    repo: '/repo',
    ...over,
  };
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discipline-labels-'));
  fileStore = new FileStore(tmpDir);
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('存储（append-only，独立于事故台账）', () => {
  it('追加写 <dataDir>/evolution/discipline-labels.jsonl，历史行不改写', async () => {
    await appendDisciplineLabel(fileStore, makeLabel({ ref: 'commit:a' }));
    await appendDisciplineLabel(fileStore, makeLabel({ ref: 'commit:b' }));
    const file = disciplineLabelsPath(tmpDir);
    expect(file).toBe(path.join(tmpDir, 'evolution', 'discipline-labels.jsonl'));
    expect(fs.readFileSync(file, 'utf-8').trim().split('\n')).toHaveLength(2);

    await appendDisciplineLabel(fileStore, makeLabel({ ref: 'commit:c' }));
    expect(fs.readFileSync(file, 'utf-8').trim().split('\n')).toHaveLength(3);
    expect(fs.existsSync(path.join(tmpDir, 'evolution', 'incident-ledger.jsonl'))).toBe(false);

    const loaded = await loadDisciplineLabels(fileStore);
    expect(loaded.map(e => e.ref)).toEqual(['commit:a', 'commit:b', 'commit:c']);
  });

  it('缺失文件 → 空列表（保守安静）；非法裁定/缺字段 → throw', async () => {
    expect(await loadDisciplineLabels(fileStore)).toEqual([]);
    await expect(appendDisciplineLabel(fileStore, makeLabel({ verdict: 'not-a-verdict' as never })))
      .rejects.toThrow(/verdict/);
    await expect(appendDisciplineLabel(fileStore, makeLabel({ ref: '  ' })))
      .rejects.toThrow(/ref/);
    await expect(appendDisciplineLabel(fileStore, makeLabel({ labeledBy: '' })))
      .rejects.toThrow(/labeledBy/);
  });
});

describe('latestDisciplineLabels', () => {
  it('同 (repo, ruleId, ref) 最新裁定生效（后写胜）；不同键各自保留', () => {
    const entries: DisciplineLabelEntry[] = [
      makeLabel({ ref: 'commit:a', verdict: 'violation' }),
      makeLabel({ ref: 'commit:b', verdict: 'false-positive' }),
      makeLabel({ ref: 'commit:a', verdict: 'false-positive', labeledAt: '2026-12-09T00:00:00.000Z' }),
      makeLabel({ repo: '/other', ref: 'commit:a', verdict: 'violation' }),
    ];
    const latest = latestDisciplineLabels(entries);
    expect(latest).toHaveLength(3);
    const a = latest.find(e => e.repo === '/repo' && e.ref === 'commit:a');
    expect(a?.verdict).toBe('false-positive');
    expect(latest.find(e => e.ref === 'commit:b')?.verdict).toBe('false-positive');
    expect(latest.find(e => e.repo === '/other')?.verdict).toBe('violation');
  });
});

describe('summarizeDisciplinePrecision', () => {
  it('按 ruleId+detector 聚合：已标注数、真违规数、精确率；无事故映射归 unknown', () => {
    const incidents: IncidentEntry[] = [
      makeIncident({ ref: 'commit:a' }),
      makeIncident({ ref: 'commit:b' }),
      makeIncident({ ref: 'commit:c', detector: 'ci-red' }),
      makeIncident({ ref: 'commit:d', ruleId: 'app_test_discipline', detector: 'test-deletion' }),
      makeIncident({ repo: '/other', ref: 'commit:zzz' }),
    ];
    const labels: DisciplineLabelEntry[] = [
      makeLabel({ ref: 'commit:a', verdict: 'false-positive' }),
      makeLabel({ ref: 'commit:b', verdict: 'false-positive' }),
      makeLabel({ ref: 'commit:c', verdict: 'violation' }),
      makeLabel({ ref: 'commit:a', verdict: 'violation', labeledAt: '2026-12-09T00:00:00.000Z' }),
      makeLabel({ ruleId: 'app_test_discipline', ref: 'commit:d', verdict: 'violation' }),
      makeLabel({ ref: 'commit:missing', verdict: 'violation' }),
      makeLabel({ repo: '/other', ref: 'commit:a', verdict: 'false-positive' }),
    ];

    const stats = summarizeDisciplinePrecision(labels, incidents);
    expect(stats).toEqual([
      {
        repo: '/other', ruleId: 'app_public_repo_sanitization', detector: 'unknown',
        labeled: 1, violations: 0, falsePositives: 1, precision: 0,
      },
      {
        repo: '/repo', ruleId: 'app_public_repo_sanitization', detector: 'ci-red',
        labeled: 1, violations: 1, falsePositives: 0, precision: 1,
      },
      {
        repo: '/repo', ruleId: 'app_public_repo_sanitization', detector: 'infra-shape-in-docs',
        labeled: 2, violations: 1, falsePositives: 1, precision: 0.5,
      },
      {
        repo: '/repo', ruleId: 'app_public_repo_sanitization', detector: 'unknown',
        labeled: 1, violations: 1, falsePositives: 0, precision: 1,
      },
      {
        repo: '/repo', ruleId: 'app_test_discipline', detector: 'test-deletion',
        labeled: 1, violations: 1, falsePositives: 0, precision: 1,
      },
    ]);
  });

  it('无标注 → 空结果（不产出零样本组）', () => {
    expect(summarizeDisciplinePrecision([], [makeIncident()])).toEqual([]);
  });
});
