/**
 * Auditor Agent — 洞察与报告输出
 *
 * 从 auditor.service.ts 拆分（审计规则/执行/报告分离，零行为变更）。
 * 本模块负责报告侧：
 *   - 开发会话行为趋势分析（session:summary → behavioral insights）
 *   - B13-011: 每日快照 + 7 日趋势检测
 *   - tier 成功率保存（Auditor → Analyst 反馈回路）
 *   - 审计报告推送到 #系统 channel
 */

import * as fs from 'fs';
import * as path from 'path';

import { studioPath } from '@dommaker/studio-shared/studio-dir';
import type { FileStore } from '@dommaker/studio-shared';
import { parseStudioEventPayload, getStudioEventTime } from '@dommaker/studio-shared';
import type { SessionSummaryPayload } from '@dommaker/studio-shared';
// #335：窗口读口（尾部倒读 + 窗口外早停），替代 readStudioEvents 全量读
import { readStudioEventsSince } from '../../utils/studio-events-tail.js';
import { logger } from '@dommaker/studio-shared/node';

const SYSTEM_CHANNEL_NAME = '#系统';

/**
 * 分析开发会话行为趋势 (session:summary → behavioral insights)
 *
 * D18：读取统一事件文件（~/.studio/logs/studio-events.jsonl，测试期隔离）中的
 * session:summary 事件，聚合最近 24h 的行为信号，产出入门级洞察。
 * 唯一写入方 = session-summary-generator（payload 嵌套形态）；历史扁平形态读兼容
 * 已随架构精简刀6 删除（窗口仅 24h，旧形态事件不可能在窗内）。
 * 不自动进化约束 — 行为约束的执行机制（Claude Code hooks）与代码约束（harness check）不同。
 */
export async function analyzeSessionTrends(since: Date): Promise<string[]> {
  const events: SessionSummaryPayload[] = [];
  try {
    const sinceMs = since.getTime();
    const rows = await readStudioEventsSince({ sinceMs });
    for (const row of rows) {
      if (row.type !== 'session:summary' || getStudioEventTime(row) < sinceMs) continue;
      events.push(parseStudioEventPayload<SessionSummaryPayload>(row) ?? {});
    }
  } catch { return []; }

  if (events.length === 0) return [];

  // Aggregate metrics
  let totalSessions = 0;
  let deepAnalysisCount = 0;
  let missingCaptureCount = 0;
  let sensitiveOpsSessions = 0;
  let highSensitiveOpsCount = 0;
  let totalTurnCount = 0;
  let maxTurnCount = 0;

  for (const evt of events) {
    totalSessions++;
    const turns = evt.eventCount ?? 0;
    if (evt.deepAnalysis) deepAnalysisCount++;
    if (evt.deepAnalysis && !evt.knowledgeCaptured) missingCaptureCount++;
    if ((evt.sensitiveOpsCount ?? 0) > 0) sensitiveOpsSessions++;
    if ((evt.sensitiveOpsCount ?? 0) >= 3) highSensitiveOpsCount++;
    totalTurnCount += turns;
    if (turns > maxTurnCount) maxTurnCount = turns;
  }

  const insights: string[] = [];

  // Knowledge capture health
  if (totalSessions > 0) {
    const captureRate = deepAnalysisCount > 0
      ? Math.round((1 - missingCaptureCount / deepAnalysisCount) * 100)
      : 100;
    insights.push(`- 开发会话: ${totalSessions} 次 | 深度分析: ${deepAnalysisCount} | 知识捕获率: ${captureRate}%`);
  }

  // Sensitive ops trend
  if (sensitiveOpsSessions > 0) {
    const pct = Math.round((sensitiveOpsSessions / Math.max(totalSessions, 1)) * 100);
    insights.push(`- ⚠️  ${sensitiveOpsSessions}/${totalSessions} 会话有未验证敏感操作 (${pct}%)`);

    if (sensitiveOpsSessions >= 3) {
      insights.push('  - 📋 建议：review `feedback_verify_before_move.md` 规则是否需要加强');
    }
    if (highSensitiveOpsCount >= 2) {
      insights.push('  - 🔴 多个会话高频触发敏感操作检测，考虑加强 hook 拦截力度');
    }
  }

  // Knowledge capture degradation
  if (deepAnalysisCount >= 3 && missingCaptureCount >= deepAnalysisCount * 0.5) {
    insights.push(`- ⚠️  知识捕获率 < 50% (${missingCaptureCount}/${deepAnalysisCount} 会话深度分析无产出)`);
    insights.push('  - 📋 建议：运行 `pnpm exec harness sync-docs`，检查 `ingest:true` 标记是否遗漏');
  }

  // Session length anomaly
  if (maxTurnCount > 50) {
    insights.push(`- ⚠️  最长会话 ${maxTurnCount} turns — 考虑运行 cstnew 清理长会话`);
  }

  if (totalSessions > 0) {
    const avgTurns = Math.round(totalTurnCount / totalSessions);
    if (avgTurns > 30) {
      insights.push(`- 📊 平均会话 ${avgTurns} turns — 偏高，建议拆分大任务为小 session`);
    }
  }

  // B13-011: Save daily snapshot + detect multi-day trends
  const snapshot = {
    date: since.toISOString().slice(0, 10),
    totalSessions,
    deepAnalysisCount,
    missingCaptureCount,
    sensitiveOpsSessions,
    highSensitiveOpsCount,
    avgTurns: totalSessions > 0 ? Math.round(totalTurnCount / totalSessions) : 0,
    maxTurnCount,
  };

  try {
    const trendInsights = trackTrends(snapshot);
    if (trendInsights.length > 0) {
      insights.push('', '### 趋势变化（7 日对比）', ...trendInsights);
    }
  } catch { /* non-blocking */ }

  return insights;
}

/**
 * B13-011: 保存每日快照 + 检测趋势变化
 *
 * 快照存储：~/.studio/auditor/daily-snapshots.jsonl
 * 每行一个 JSON 对象，保留 30 天。
 */
export function trackTrends(snapshot: {
  date: string; totalSessions: number; deepAnalysisCount: number;
  missingCaptureCount: number; sensitiveOpsSessions: number;
  highSensitiveOpsCount: number; avgTurns: number; maxTurnCount: number;
}): string[] {
  const auditorDir = studioPath('auditor');
  fs.mkdirSync(auditorDir, { recursive: true });
  const snapshotFile = path.join(auditorDir, 'daily-snapshots.jsonl');

  // Load existing snapshots
  let snapshots: typeof snapshot[] = [];
  try {
    const raw = fs.readFileSync(snapshotFile, 'utf-8');
    snapshots = raw.split('\n').filter(Boolean).map(l => JSON.parse(l));
  } catch { /* file doesn't exist yet */ }

  // Dedup by date (keep latest for today)
  snapshots = snapshots.filter(s => s.date !== snapshot.date);
  snapshots.push(snapshot);

  // Keep last 30 days
  snapshots.sort((a, b) => a.date.localeCompare(b.date));
  if (snapshots.length > 30) snapshots = snapshots.slice(-30);

  // Write back
  fs.writeFileSync(snapshotFile, snapshots.map(s => JSON.stringify(s)).join('\n') + '\n', 'utf-8');

  // Need at least 3 days of history for trend detection
  if (snapshots.length < 3) return [];

  // Compare current vs 7-day average (excluding today)
  const prev = snapshots.slice(0, -1);
  const window = prev.slice(-7);
  if (window.length < 2) return [];

  const avg = (nums: number[]) => nums.reduce((a, b) => a + b, 0) / nums.length;

  const prevSensitiveOps = avg(window.map(s => s.sensitiveOpsSessions));
  const prevCaptureRate = avg(window.map(s =>
    s.deepAnalysisCount > 0 ? (1 - s.missingCaptureCount / s.deepAnalysisCount) * 100 : 100
  ));
  const prevAvgTurns = avg(window.map(s => s.avgTurns));

  const currentCaptureRate = snapshot.deepAnalysisCount > 0
    ? (1 - snapshot.missingCaptureCount / snapshot.deepAnalysisCount) * 100
    : 100;

  const insights: string[] = [];

  // Sensitive ops increasing
  if (snapshot.sensitiveOpsSessions > prevSensitiveOps * 1.5 && snapshot.sensitiveOpsSessions >= 2) {
    insights.push(`- 🔴 敏感操作会话数上升: ${snapshot.sensitiveOpsSessions}（7日均值 ${prevSensitiveOps.toFixed(1)}），需关注`);
  }

  // Capture rate declining
  if (currentCaptureRate < prevCaptureRate - 15 && snapshot.deepAnalysisCount >= 2) {
    insights.push(`- 📉 知识捕获率下降: ${Math.round(currentCaptureRate)}%（7日均值 ${Math.round(prevCaptureRate)}%）`);
  }

  // Session length increasing
  if (snapshot.avgTurns > prevAvgTurns * 1.3 && snapshot.avgTurns > 20) {
    insights.push(`- 📈 平均会话长度上升: ${snapshot.avgTurns} turns（7日均值 ${Math.round(prevAvgTurns)}）`);
  }

  return insights;
}

// ── Post to Channel ──

export async function postToSystemChannel(fileStore: FileStore, content: string): Promise<void> {
  try {
    const channel = (await (await (await import('../../core/channel-config-read-port.js')).channelConfigReadPort()).list({ name: SYSTEM_CHANNEL_NAME }))[0] ?? null;
    if (!channel) {
      logger.warn('[AuditorService] System channel not found');
      return;
    }

    const { getChannelMessageService } = await import('../channels/index.js');
    await getChannelMessageService().createAgentMessage(
      channel.id,
      'Auditor',
      content,
      { meta: { cardType: 'audit-report', source: 'auditor-agent' } },
    );
  } catch (e) {
    logger.warn('[AuditorService] Failed to post to system channel', { error: String(e) });
  }
}
