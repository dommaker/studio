/**
 * 纪律标注回写（#640 Step 1.5，设计决定 8）：修「单向」——人审结论必须回到检测器。
 *
 * 落盘 `<dataDir>/evolution/discipline-labels.jsonl`（append-only，独立于事故台账：
 * 台账保持原始事实，不掺裁定）。条目按 (repo, ruleId, ref) 认样本，「最新裁定生效」
 * （后写胜，历史行不改写）。精确率 = violation / 已标注数，按 ruleId+detector 聚合；
 * detector 从事故台账反查（ref 对不上 → unknown）。白名单与参数调整以标注为依据。
 */
import path from 'node:path';
import { FileStore } from '@dommaker/studio-shared';
import type { IncidentEntry } from './incident-ledger.js';

export type DisciplineLabelVerdict = 'violation' | 'false-positive';

export interface DisciplineLabelEntry {
  repo: string;
  ruleId: string;
  ref: string;
  verdict: DisciplineLabelVerdict;
  note?: string;
  labeledAt: string;
  labeledBy: string;
}

const VERDICTS: readonly DisciplineLabelVerdict[] = ['violation', 'false-positive'];

export function disciplineLabelsPath(dataDir: string): string {
  return path.join(dataDir, 'evolution', 'discipline-labels.jsonl');
}

function isLabelEntry(row: unknown): row is DisciplineLabelEntry {
  if (!row || typeof row !== 'object') return false;
  const r = row as Record<string, unknown>;
  return typeof r.repo === 'string' && r.repo.length > 0
    && typeof r.ruleId === 'string' && r.ruleId.length > 0
    && typeof r.ref === 'string' && r.ref.length > 0
    && typeof r.verdict === 'string' && VERDICTS.includes(r.verdict as DisciplineLabelVerdict)
    && typeof r.labeledAt === 'string'
    && typeof r.labeledBy === 'string';
}

/** 读标注（缺失/坏行 → 丢弃，保守安静）。 */
export async function loadDisciplineLabels(fileStore: FileStore): Promise<DisciplineLabelEntry[]> {
  const rows = await fileStore.readJsonl<unknown>(disciplineLabelsPath(fileStore.getDataDir())).catch(() => []);
  const labels: DisciplineLabelEntry[] = [];
  for (const row of rows) if (isLabelEntry(row)) labels.push(row);
  return labels;
}

/** 追加一条标注（边界校验：必填字段与裁定词表）。 */
export async function appendDisciplineLabel(fileStore: FileStore, entry: DisciplineLabelEntry): Promise<void> {
  if (typeof entry.repo !== 'string' || !entry.repo.trim()) throw new Error('discipline label missing repo');
  if (typeof entry.ruleId !== 'string' || !entry.ruleId.trim()) throw new Error('discipline label missing ruleId');
  if (typeof entry.ref !== 'string' || !entry.ref.trim()) throw new Error('discipline label missing ref');
  if (!VERDICTS.includes(entry.verdict)) {
    throw new Error(`discipline label verdict must be one of ${VERDICTS.join('/')}, got ${String(entry.verdict)}`);
  }
  if (typeof entry.labeledBy !== 'string' || !entry.labeledBy.trim()) throw new Error('discipline label missing labeledBy');
  if (typeof entry.labeledAt !== 'string' || !Number.isFinite(Date.parse(entry.labeledAt))) {
    throw new Error('discipline label has invalid labeledAt');
  }
  await fileStore.appendJsonl(disciplineLabelsPath(fileStore.getDataDir()), entry);
}

function sampleKey(e: Pick<DisciplineLabelEntry, 'repo' | 'ruleId' | 'ref'>): string {
  return `${e.repo}\u0000${e.ruleId}\u0000${e.ref}`;
}

/** 折叠为每样本最新裁定（append-only 语义：文件靠后的行胜出）。 */
export function latestDisciplineLabels(entries: DisciplineLabelEntry[]): DisciplineLabelEntry[] {
  const latest = new Map<string, DisciplineLabelEntry>();
  for (const entry of entries) latest.set(sampleKey(entry), entry);
  return [...latest.values()];
}

export interface DisciplinePrecisionStat {
  repo: string;
  ruleId: string;
  detector: string;
  /** 已标注样本数（每 (repo, ruleId, ref) 只计一次，取最新裁定） */
  labeled: number;
  violations: number;
  falsePositives: number;
  /** violations / labeled（三位小数） */
  precision: number;
}

/**
 * 精确率聚合：按 (repo, ruleId, detector) 分组；detector 从事故台账按
 * (repo, ruleId, ref) 反查，台账无对应条目 → 'unknown'（不丢样本）。
 */
export function summarizeDisciplinePrecision(
  labels: DisciplineLabelEntry[],
  incidents: IncidentEntry[],
): DisciplinePrecisionStat[] {
  const detectorBySample = new Map<string, string>();
  for (const incident of incidents) {
    if (!incident.ruleId || !incident.ref) continue;
    const key = `${incident.repo ?? ''}\u0000${incident.ruleId}\u0000${incident.ref}`;
    if (!detectorBySample.has(key)) detectorBySample.set(key, incident.detector ?? 'unknown');
  }

  const groups = new Map<string, Omit<DisciplinePrecisionStat, 'falsePositives' | 'precision'>>();
  for (const entry of latestDisciplineLabels(labels)) {
    const detector = detectorBySample.get(sampleKey(entry)) ?? 'unknown';
    const key = `${entry.repo}\u0000${entry.ruleId}\u0000${detector}`;
    let group = groups.get(key);
    if (!group) {
      group = { repo: entry.repo, ruleId: entry.ruleId, detector, labeled: 0, violations: 0 };
      groups.set(key, group);
    }
    group.labeled++;
    if (entry.verdict === 'violation') group.violations++;
  }

  return [...groups.values()]
    .map(group => ({
      ...group,
      falsePositives: group.labeled - group.violations,
      precision: Math.round((group.violations / group.labeled) * 1000) / 1000,
    }))
    .sort((a, b) =>
      a.repo.localeCompare(b.repo)
      || a.ruleId.localeCompare(b.ruleId)
      || a.detector.localeCompare(b.detector));
}
