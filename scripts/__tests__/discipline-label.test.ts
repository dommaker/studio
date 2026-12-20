/**
 * scripts/discipline-label.ts（#640 Step 1.5 标注 MVP 脚本）测试：
 *   - add：人工写入标注到注入的 dataDir，字段完整
 *   - 参数校验：必填缺项 / 非法裁定 / 未知命令 → 报错
 *   - list：显示最新裁定 + 按 ruleId+detector 的精确率
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { FileStore } from '../../packages/studio-shared/src/index.js';
import { appendIncidents } from '../../apps/api/src/modules/evolution/incident-ledger.js';
import { disciplineLabelsPath } from '../../apps/api/src/modules/evolution/discipline-labels.js';
import { runDisciplineLabelCli } from '../discipline-label.js';

const RULE = 'app_public_repo_sanitization';
const REPO = '/repo';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discipline-label-script-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function readLabels(): Array<Record<string, unknown>> {
  return fs.readFileSync(disciplineLabelsPath(tmpDir), 'utf-8')
    .trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
}

describe('add', () => {
  it('写入标注：repo/ruleId/ref/verdict/note/labeledAt/labeledBy 完整', async () => {
    const output = await runDisciplineLabelCli([
      'add', '--repo', REPO, '--rule', RULE, '--ref', 'commit:abc',
      '--verdict', 'violation', '--note', '文档新增行确实含内网地址',
    ], {
      dataDir: tmpDir,
      labeledBy: 'tester',
      now: () => new Date('2026-12-09T00:00:00.000Z'),
    });
    expect(output).toContain('已记录标注');
    expect(readLabels()).toEqual([{
      repo: REPO,
      ruleId: RULE,
      ref: 'commit:abc',
      verdict: 'violation',
      note: '文档新增行确实含内网地址',
      labeledAt: '2026-12-09T00:00:00.000Z',
      labeledBy: 'tester',
    }]);
  });

  it('必填缺项 / 非法裁定 / 未知命令 → 报错', async () => {
    await expect(runDisciplineLabelCli(['add', '--repo', REPO], { dataDir: tmpDir }))
      .rejects.toThrow(/--rule/);
    await expect(runDisciplineLabelCli([
      'add', '--repo', REPO, '--rule', RULE, '--ref', 'commit:abc', '--verdict', 'ok',
    ], { dataDir: tmpDir })).rejects.toThrow(/verdict/);
    await expect(runDisciplineLabelCli(['unknown'], { dataDir: tmpDir }))
      .rejects.toThrow(/用法/);
  });
});

describe('list', () => {
  it('显示最新裁定与按 ruleId+detector 的精确率', async () => {
    await appendIncidents(new FileStore(tmpDir), [
      {
        date: '2026-12-01T10:00:00.000Z', kind: 'incident-commit', ref: 'commit:abc',
        summary: 'x', source: `counter:${RULE}`, ruleId: RULE, detector: 'infra-shape-in-docs', repo: REPO,
      },
      {
        date: '2026-12-02T10:00:00.000Z', kind: 'incident-commit', ref: 'commit:def',
        summary: 'x', source: `counter:${RULE}`, ruleId: RULE, detector: 'infra-shape-in-docs', repo: REPO,
      },
    ]);
    const opts = { dataDir: tmpDir, labeledBy: 'tester', now: () => new Date('2026-12-09T00:00:00.000Z') };
    await runDisciplineLabelCli(['add', '--repo', REPO, '--rule', RULE, '--ref', 'commit:abc', '--verdict', 'violation'], opts);
    await runDisciplineLabelCli(['add', '--repo', REPO, '--rule', RULE, '--ref', 'commit:def', '--verdict', 'false-positive'], opts);
    // 同键重标：最新裁定生效
    await runDisciplineLabelCli(['add', '--repo', REPO, '--rule', RULE, '--ref', 'commit:def', '--verdict', 'violation'], opts);

    const output = await runDisciplineLabelCli(['list', '--repo', REPO], { dataDir: tmpDir });
    expect(output).toContain('commit:abc');
    expect(output).toContain('commit:def');
    expect(output).toContain('violation');
    expect(output).toContain('infra-shape-in-docs');
    expect(output).toContain('已标注 2');
    expect(output).toContain('真违规 2');
    expect(output).toContain('精确率 100%');
  });
});
