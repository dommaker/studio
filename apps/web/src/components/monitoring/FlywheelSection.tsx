// 学习成效：知识命中/提案指标 + #774 检索召回评测只读面板。
import { StatCard, SectionError } from '../ui';
import { MonitorSection } from './MonitorSection';
import type { FlywheelStats } from '../../api/monitoring';
import { formatFullTime } from '../../utils/datetime';

type RetrievalEval = FlywheelStats['retrievalEval'];

function formatRate(value: number | null): string {
  return value === null ? '暂无数据' : `${(value * 100).toFixed(1)}%`;
}

function MetricRow({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="flex items-center justify-between gap-2 text-xs">
      <span className="u-text-2">{label}</span>
      <span className="font-mono">{value}</span>
    </div>
  );
}

function RetrievalEvalPanel({ value }: { value: RetrievalEval }) {
  const report = value.report;
  const statusLabel = value.status === 'ok'
    ? '最近执行成功'
    : value.status === 'failed'
      ? '最近执行失败'
      : value.lastAttemptAt ? '尚无成功成绩' : '暂无评测成绩';
  return (
    <div className="mt-4 pt-3 border-t u-border">
      <div className="flex items-center justify-between gap-3 mb-2">
        <h3 className="text-sm font-medium">检索召回评测</h3>
        <span className={`text-xs ${value.status === 'failed' ? 'u-err' : value.status === 'ok' ? 'u-ok' : 'u-warn'}`}>
          {statusLabel}
        </span>
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs u-text-3">
        <span>最近尝试：{value.lastAttemptAt ? formatFullTime(value.lastAttemptAt) : '-'}</span>
        <span>最近成功：{value.lastSuccessAt ? formatFullTime(value.lastSuccessAt) : '-'}</span>
      </div>
      {!value.lastAttemptAt && <div className="mt-2 text-xs u-text-2">暂无评测记录</div>}
      {value.lastError && <div className="mt-2 text-xs u-err">最近失败：{value.lastError}</div>}
      {value.stale && <div className="mt-2 text-xs u-warn">成绩已过期（超过 7 天未成功）</div>}
      {value.status === 'failed' && report && (
        <div className="mt-2 text-xs u-warn">以下成绩来自最近成功，不是本次失败的成绩</div>
      )}
      {report ? (
        <div className="mt-3 space-y-3">
          <div className="grid grid-cols-3 gap-4">
            <div className="space-y-1">
              <MetricRow label="Grep recall@all" value={formatRate(report.grep.macro.recallAll)} />
              <MetricRow label="Grep 完全漏召率" value={formatRate(report.grep.macro.completeMissRate)} />
              <MetricRow label="Grep 归档污染率" value={formatRate(report.grep.macro.archivedPollutionRate)} />
            </div>
            <div className="space-y-1">
              <MetricRow label="Keyword recall@5" value={formatRate(report.keyword.macro.recall5)} />
              <MetricRow label="Keyword recall@10" value={formatRate(report.keyword.macro.recall10)} />
              <MetricRow label="Keyword 归档污染率" value={formatRate(report.keyword.macro.archivedPollutionRate)} />
            </div>
            <div className="space-y-1">
              <MetricRow label="injectContext 裁剪前 recall" value={formatRate(report.injection.macro.preTrimRecall)} />
              <MetricRow label="injectContext 裁剪后 recall" value={formatRate(report.injection.macro.postTrimRecall)} />
              <MetricRow label="injectContext 裁剪漏失" value={report.injection.trimmedExpectedCount} />
              <MetricRow label="injectContext 归档污染率" value={formatRate(report.injection.macro.archivedPollutionRate)} />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <MetricRow
              label="检索考卷覆盖率"
              value={`${formatRate(report.searchCoverage.coverageRate)}（未覆盖 ${report.searchCoverage.uncoveredCount}）`}
            />
            <MetricRow
              label="注入考卷覆盖率"
              value={`${formatRate(report.injectionCoverage.coverageRate)}（未覆盖 ${report.injectionCoverage.uncoveredCount}）`}
            />
          </div>
        </div>
      ) : (
        <div className="mt-2 text-xs u-text-2">暂无可信成绩</div>
      )}
    </div>
  );
}

/** M1: 飞轮指标；§7.3 stat 减卡到 hitRate / improvement / 待审；#473 标题白话化（L1/L2/L3 不上界面先例） */
export function FlywheelSection({ flywheel, error, onRetry }: { flywheel: FlywheelStats | null; error: string | null; onRetry: () => void }) {
  return (
    <MonitorSection
      title="学习成效"
      subtitle="系统有没有越用越聪明"
      stat={flywheel ? `${flywheel.hitRate}%` : undefined}
      statTestId="flywheel-stat"
    >
      {error ? (
        <SectionError error={error} onRetry={onRetry} />
      ) : flywheel ? (
        <>
          <div className="grid grid-cols-4 gap-3">
            <StatCard label="知识命中率" value={`${flywheel.hitRate}%`} color="u-accent" variant="inline" />
            <StatCard
              label="成功率变化"
              value={`${flywheel.improvement > 0 ? '+' : ''}${flywheel.improvement}pp`}
              color={flywheel.improvement > 0 ? 'u-ok' : flywheel.improvement < 0 ? 'u-err' : 'u-text-3'}
              variant="inline"
            />
            <StatCard
              label="待审提案"
              value={flywheel.proposalsPendingReview}
              color={flywheel.proposalsPendingReview > 0 ? 'u-warn' : 'u-text-3'}
              variant="inline"
            />
          </div>
          {flywheel.source === 'insufficient-data' && (
            <div className="mt-2 text-xs u-text-2">事件数据不足：命中率 / 成功率变化为 0 占位而非实测</div>
          )}
          <RetrievalEvalPanel value={flywheel.retrievalEval} />
        </>
      ) : (
        <div className="text-sm u-text-2">学习成效数据不可用</div>
      )}
    </MonitorSection>
  );
}
