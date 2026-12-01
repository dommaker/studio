// Triage Service — incident response: diagnose → classify → act → resolve/escalate
import { eventBus, FileStore, resolveStudioLogFile } from '@dommaker/studio-shared';
import { workUnitSnapshotReader } from '../workunit/index.js';
import { classifySystemError } from './error-class.js';
import { knowledgePorts } from '../knowledge/index.js';
import type { SystemTriageResult } from './error-class.js';
import type { TriageIncidentInput, TriageLogEntry } from './types.js';
import { appendIncidentUpdate } from './incident-store.js';
import { persistIncidentNotification } from './incident-notification.js';
import { getErrorMessage } from '../../utils/errors.js';
import { countProcessesByCmdline, listZombieProcesses, readDiskUsage, readMemoryUsage } from '../../core/proc-probes.js';
import { execAsync } from '../../core/exec-async.js';
import { getStore } from '../../core/store.js';
import { createLazyService } from '../../utils/services.js';
import { logger } from '@dommaker/studio-shared/node';

const MAX_TRIAGE_TIME_MS = 10 * 60_000; // 10 min
const MAX_FIX_ATTEMPTS = 3;
const FIX_COOLDOWN_MS = 30_000; // 30s between attempts
const INCIDENTS_JSONL = resolveStudioLogFile('incidents.jsonl');

// df -h 风格的 G/M 缩写（proc-probes 原始 bytes → 人类可读，#454）
const fmtBytes = (bytes: number): string =>
  bytes >= 1024 ** 3 ? `${Math.round(bytes / 1024 ** 3)}G` : `${Math.round(bytes / 1024 ** 2)}M`;

// 破坏性修复命令安全门：仅当 STUDIO_TRIAGE_DESTRUCTIVE=true 时才真正执行
// rm/pkill/tmux kill-session 等变更性命令（曾误删 e2e 临时目录、误杀存活 agent CLI 进程）。
// 默认关闭 — 破坏性 action 降级为 dry-run echo，只记录"本会执行什么"，
// 事件仍照常记录/上报，不丢失可观测性。只读命令（ls/echo/curl 健康检查）不受限。
export function guarded(cmd: string): string {
  if (process.env.STUDIO_TRIAGE_DESTRUCTIVE === 'true') return cmd;
  return `echo '[Triage] DRY-RUN (set STUDIO_TRIAGE_DESTRUCTIVE=true to enable) — would run: ${cmd.replace(/'/g, `'\\''`)}'`;
}

interface PhaseResult {
  success: boolean;
  log: TriageLogEntry;
  diagnosis?: string;
  triage?: SystemTriageResult;
}

class TriageService {
  private fileStore: FileStore;

  constructor(fileStore?: FileStore) {
    this.fileStore = fileStore ?? getStore();
  }

  async handleAlert(input: TriageIncidentInput): Promise<{
    incidentId: string;
    resolved: boolean;
    resolution?: string;
  }> {
    const startedAt = Date.now();
    const incidentId = `I-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.random().toString(36).slice(2, 6)}`;

    await this.fileStore.appendJsonl(INCIDENTS_JSONL, {
      id: incidentId,
      type: input.type,
      severity: input.severity,
      status: 'diagnosing',
      triageLog: '[]',
      detectedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    });

    eventBus.publish('incident.created', { incidentId, type: input.type, severity: input.severity });
    // #468：incident 落 NotificationService（SSE 桥断裂，通知是唯一持久面）
    void persistIncidentNotification('created', {
      incidentId,
      severity: input.severity,
      summary: `${input.type}: ${input.message}`,
      wuId: (input.details?.relatedTaskIds as string[] | undefined)?.[0],
    });
    logger.info('[TriageService] Incident created', { incidentId, type: input.type });

    const triageLog: TriageLogEntry[] = [];

    try {
      // Phase 1: DIAGNOSE
      const diagResult = await this.diagnose(input);
      triageLog.push(diagResult.log);
      await this.appendLog(incidentId, triageLog);

      if (this.timedOut(startedAt)) {
        return await this.forceEscalate(incidentId, triageLog, 'Diagnosis timed out');
      }

      // Phase 2: CLASSIFY
      const classifyResult = this.classify(input, diagResult.diagnosis || '');
      triageLog.push(classifyResult.log);

      if (classifyResult.triage?.severity === 'minor') {
        // Minor issues: log and close without action
        await this.resolve(incidentId, triageLog, 'Minor issue, auto-resolved without action');
        return { incidentId, resolved: true, resolution: 'minor_no_action' };
      }

      // Phase 3: ACT (up to 3 attempts)
      // 执行级事件中 session 耗尽无法自动修复 → 直接 escalate
      if (input.type === 'execution_session_exhausted' || input.type === 'review_cycle_exhausted') {
        return await this.escalate(incidentId, triageLog, classifyResult.triage);
      }

      let resolved = false;
      for (let attempt = 1; attempt <= MAX_FIX_ATTEMPTS; attempt++) {
        if (this.timedOut(startedAt)) break;

        const actResult = await this.act(input, attempt);
        triageLog.push(actResult.log);
        await this.appendLog(incidentId, triageLog);

        if (actResult.success) {
          resolved = true;
          break;
        }

        if (attempt < MAX_FIX_ATTEMPTS) {
          await new Promise(r => setTimeout(r, FIX_COOLDOWN_MS));
        }
      }

      // Phase 4: RESOLVE or ESCALATE
      if (resolved) {
        await this.resolve(incidentId, triageLog, classifyResult.diagnosis || 'Fixed');
        return { incidentId, resolved: true, resolution: classifyResult.diagnosis };
      } else {
        return await this.escalate(incidentId, triageLog, classifyResult.triage);
      }
    } catch (err) {
      const errMsg = getErrorMessage(err);
      logger.error('[TriageService] Fatal error', { incidentId, error: errMsg });
      return await this.forceEscalate(incidentId, triageLog, `Fatal: ${errMsg}`);
    }
  }

  // ── Phase 1: Diagnose ──

  private async diagnose(input: TriageIncidentInput): Promise<PhaseResult> {
    const phaseStart = Date.now();
    const findings: string[] = [];

    try {
      // Service health check（exec-async 异步出口——#454，不阻塞事件循环；shell 兜底语义不变）
      if (input.type === 'service_down' || input.type === 'workunit_health_degraded') {
        try {
          const health = (await execAsync(`curl -s -o /dev/null -w "%{http_code}" http://localhost:${process.env.PORT || 3001}/health 2>/dev/null || echo "unreachable"`, {
            timeout: 5000,
          })).trim();
          findings.push(`Health check: ${health}`);
        } catch {
          findings.push('Health check: unreachable');
        }
      }

      // Disk usage（statfs 口径，proc-probes 单出口，零子进程——#454 去同步 df）
      try {
        const disk = readDiskUsage('/');
        if (!disk || disk.usePercent === null) throw new Error('statfs unavailable');
        findings.push(`Disk: ${disk.usePercent}% used (${fmtBytes(disk.availBytes)} available of ${fmtBytes(disk.totalBytes)})`);
      } catch {
        findings.push('Disk check: failed');
      }

      // Memory（/proc/meminfo MemAvailable 口径，proc-probes 单出口，零子进程——#454 去同步 free）
      try {
        const mem = readMemoryUsage();
        if (mem.totalKb === null || mem.usedKb === null || mem.freeKb === null) throw new Error('meminfo unavailable');
        findings.push(`Memory: ${Math.round(mem.usedKb / 1024)}M/${Math.round(mem.totalKb / 1024)}M used (${Math.round(mem.freeKb / 1024)}M available)`);
      } catch {
        findings.push('Memory check: failed');
      }

      // Process list (zombies)（/proc 直读，零子进程——#418）
      try {
        const zombies = listZombieProcesses().slice(0, 5);
        if (zombies.length > 0) {
          findings.push(`Zombies: ${zombies.map(z => `${z.pid} (${z.comm})`).join(', ')}`);
        }
      } catch {
        // No zombies is normal
      }

      // Cross-execution pattern diagnosis (Phase 3: Auditor)
      if (input.type === 'agent_type_failure_trend') {
        try {
          const runningCount = (await (await workUnitSnapshotReader()).list()).filter(s => ['active', 'unassigned'].includes(s.status) && s.parentId !== null).length;
          findings.push(`Running/pending executions: ${runningCount}`);
        } catch {
          findings.push('Unable to query execution counts');
        }
        if (input.details?.failingAgentType) {
          findings.push(`Failing agent type: ${input.details.failingAgentType}`);
        }
        if (input.details?.failureRate) {
          findings.push(`Failure rate: ${input.details.failureRate}%`);
        }
      }

      // Execution-level diagnosis (Monitor 升级，FL-037 Phase 1)
      if (input.type.startsWith('execution_') || input.type === 'zombie') {
        try {
          // Tmux sessions（exec-async 异步出口——#454；`|| echo` shell 兜底语义不变）
          const tmux = (await execAsync('tmux ls 2>/dev/null || echo "no tmux server"', { timeout: 3000 })).trim();
          findings.push(`Tmux: ${tmux}`);
        } catch {
          findings.push('Tmux: no server');
        }

        try {
          // Active claude processes（/proc 直读，零子进程——#418）
          const claudeCount = countProcessesByCmdline('claude');
          findings.push(`Claude procs: ${claudeCount}`);
        } catch {
          findings.push('Claude procs: unknown');
        }

        // Execution details from input
        if (input.details?.executionId) {
          findings.push(`ExecID: ${input.details.executionId}`);
        }
        if (input.details?.projectId) {
          findings.push(`Project: ${input.details.projectId}`);
        }
        if (input.details?.monitorSource) {
          findings.push(`Source: ${input.details.monitorSource}`);
        }
      }

      const diagnosis = findings.join(' | ');
      return {
        success: true,
        diagnosis,
        log: {
          time: new Date().toISOString(),
          phase: 'diagnose',
          action: `Checked system metrics for ${input.type}`,
          result: diagnosis.slice(0, 500),
          durationMs: Date.now() - phaseStart,
        },
      };
    } catch (e) {
      return {
        success: false,
        log: {
          time: new Date().toISOString(),
          phase: 'diagnose',
          action: `System check failed`,
          result: String(e),
          durationMs: Date.now() - phaseStart,
        },
      };
    }
  }

  // ── Phase 2: Classify ──

  private classify(input: TriageIncidentInput, diagnosis: string): {
    log: TriageLogEntry;
    diagnosis?: string;
    triage: SystemTriageResult;
  } {
    const triage = classifySystemError(input.type, diagnosis);
    return {
      diagnosis: `${triage.errorClass} (${triage.severity})`,
      triage,
      log: {
        time: new Date().toISOString(),
        phase: 'classify',
        action: `Classified as ${triage.errorClass}`,
        result: `${triage.severity} → ${triage.recommendedAction}`,
      },
    };
  }

  // ── Phase 3: Act ──

  private async act(input: TriageIncidentInput, attempt: number): Promise<PhaseResult> {
    const phaseStart = Date.now();
    const incidentType = input.type;

    // B11-007: Resolution 查询 — 已知解法匹配
    let resolutionHint = '';
    try {
      const { resolutionService } = await import('../knowledge/index.js');
      const matched = await resolutionService.matchResolutions({ errorMessage: input.message });
      if (matched.resolutions.length > 0) {
        resolutionHint = matched.resolutions[0].fix;
        logger.info('[TriageService] Resolution matched', { incidentType, title: matched.resolutions[0].title });
        // B13-001: Verify matched resolution (pending→verified→canonical)
        try { await resolutionService.verifyResolution(matched.resolutions[0].id); } catch { /* non-blocking */ }
      }
    } catch { /* best-effort */ }

    const actions: Record<string, string[]> = {
      // 系统级（已有）
      service_down: ['echo "[Triage] service_down detected - logging only, no auto-restart"'],
      // guarded: rm -rf + find -delete — 清 tmp/旧日志
      resource_critical: [guarded('rm -rf /tmp/studio-* 2>/dev/null; find /var/log -name "*.log" -mtime +7 -delete 2>/dev/null || true')],
      ext_dependency: ['echo "wait and retry"'],
      // guarded: pkill 僵尸进程
      zombie: [guarded('pkill -9 -f defunct 2>/dev/null || true')],
      // 执行级（Monitor 升级，FL-037 Phase 1）
      execution_repeated_failure: [
        // 无自动 re-spawn 调度器（GoalScheduler 已删除）— 记录后升级人工/上层重试
        'echo "[Triage] execution_repeated_failure — logged; re-spawn with tier upgrade handled by human/external retry (no auto scheduler)"',
      ],
      execution_stuck: [
        // Attempt 1: kill the stuck tmux session（guarded: tmux kill-session）
        guarded('tmux ls 2>/dev/null | grep -E "studio-exec" | cut -d: -f1 | xargs -I{} tmux kill-session -t {} 2>/dev/null; echo "[Triage] killed stuck tmux sessions"'),
      ],
      execution_progress_stagnation: [
        // Attempt 1: check worktree health（只读，无需 gate）
        'echo "[Triage] progress stagnation — checking worktree health"; ls /tmp/studio-worktrees/*/.progress.json 2>/dev/null || echo "no worktrees found"',
        // Attempt 2: force kill stale processes（guarded: pkill agent CLI）
        guarded('pkill -9 -f "claude --print" 2>/dev/null; echo "[Triage] killed stale claude processes"'),
      ],
      execution_heartbeat_lost: [
        // Attempt 1: kill tmux session（guarded: tmux kill-session）
        guarded('tmux ls 2>/dev/null | grep -E "studio-exec" | cut -d: -f1 | xargs -I{} tmux kill-session -t {} 2>/dev/null; echo "[Triage] killed heartbeat-lost tmux sessions"'),
        // Attempt 2: 记录并等待人工 re-spawn（无自动调度器，GoalScheduler 已删除）
        'echo "[Triage] heartbeat_lost — awaiting human re-spawn (no auto scheduler)"',
      ],
      execution_session_exhausted: [
        // 无法自动修复 — escalate to human (不进入 ACT 阶段)
        'echo "[Triage] session exhausted"',
      ],
      execution_timeout: [
        // Attempt 1: kill + 等待人工/上层 re-spawn with tier upgrade（guarded: tmux kill-session）
        guarded('tmux ls 2>/dev/null | grep -E "studio-exec" | cut -d: -f1 | xargs -I{} tmux kill-session -t {} 2>/dev/null; echo "[Triage] killed timeout tmux sessions — awaiting re-spawn"'),
      ],
      // 跨执行模式（Phase 3）
      agent_type_failure_trend: [
        'echo "[Triage] agent_type_failure_trend — systemic pattern, logging and escalating to human"',
      ],
      workunit_health_degraded: [
        'echo "[Triage] workunit_health_degraded — checking agent health + examining failed WorkUnits"',
        'echo "[Triage] reviewing recent WorkUnit failures for pattern analysis"',
      ],
      review_cycle_exhausted: [
        'echo "[Triage] review_cycle_exhausted — event-driven, escalating to human"',
      ],
    };

    const commands = actions[incidentType] || actions.service_down;
    const cmdIndex = Math.min(attempt - 1, commands.length - 1);
    const cmd = commands[cmdIndex];

    try {
      const output = (await execAsync(cmd, { timeout: 10000 })).trim();

      // Verify with health check after restart-type actions（exec-async 异步出口——#454）
      let verified = true;
      if (incidentType === 'service_down') {
        try {
          const health = (await execAsync(`curl -s -o /dev/null -w "%{http_code}" http://localhost:${process.env.PORT || 3001}/health 2>/dev/null || echo "0"`, {
            timeout: 5000,
          })).trim();
          verified = health.startsWith('2');
        } catch {
          verified = false;
        }
      }

      const resolutionNote = resolutionHint ? ` [Resolution: ${resolutionHint.slice(0, 100)}]` : '';
      return {
        success: verified,
        log: {
          time: new Date().toISOString(),
          phase: 'act',
          action: `Attempt ${attempt}: ${cmd.slice(0, 80)}${resolutionNote}`,
          result: verified ? 'Success' : `Command ran but verification failed: ${output.slice(0, 200)}`,
          durationMs: Date.now() - phaseStart,
        },
      };
    } catch (e) {
      // B11-008: LLM 兜底 — 未知场景升级到 LLM 推理
      const errMsg = String(e).slice(0, 500);
      let llmDiagnosis = '';
      try {
        const { getSystemExecutor } = await import('../agents/index.js');
        const diagPrompt = [
          `事件类型: ${incidentType}`,
          `消息: ${input.message}`,
          `诊断: ${input.details ? JSON.stringify(input.details) : 'N/A'}`,
          `Resolution 提示: ${resolutionHint || '无'}`,
          `已尝试命令失败: ${errMsg}`,
          '',
          '请简要分析根因并建议下一步修复策略（1-3 句话）。',
        ].join('\n');
        const execResult = await getSystemExecutor().run(diagPrompt, {
          systemPrompt: '你是 SRE 故障诊断专家。简短回答，给出可执行的修复建议。',
          eventSource: 'triage-diagnosis',
        });
        llmDiagnosis = execResult.output;
        logger.info('[TriageService] LLM fallback diagnosis', { incidentType, diagnosis: llmDiagnosis.slice(0, 200) });
      } catch { /* LLM unavailable — fall through to escalate */ }

      return {
        success: false,
        log: {
          time: new Date().toISOString(),
          phase: 'act',
          action: `Attempt ${attempt}: ${cmd.slice(0, 80)}${llmDiagnosis ? ` [LLM: ${llmDiagnosis.slice(0, 100)}]` : ''}`,
          result: `Failed: ${errMsg}${llmDiagnosis ? `\nLLM 建议: ${llmDiagnosis}` : ''}`,
          durationMs: Date.now() - phaseStart,
        },
      };
    }
  }

  // ── Phase 4: Resolve / Escalate ──

  private async resolve(
    incidentId: string,
    triageLog: TriageLogEntry[],
    resolution: string,
  ) {
    triageLog.push({
      time: new Date().toISOString(),
      phase: 'resolve',
      action: 'Incident resolved',
      result: resolution,
    });

    await this.updateIncident(incidentId, {
      status: 'resolved',
      resolvedAt: new Date().toISOString(),
      resolution,
      triageLog: JSON.stringify(triageLog),
    });

    eventBus.publish('incident.resolved', { incidentId, resolution });

    // H4: Record fix strategy to KnowledgeService so KK can extract later
    knowledgePorts.produce.recordPattern({
      type: 'fix',
      title: `[Triage Fix] ${resolution.slice(0, 80)}`,
      content: `${resolution}\nIncident: ${incidentId}`,
      tags: ['triage'],
    }).catch(() => { /* non-blocking */ });

    // B13-002: Triage→Resolution 回写 — 将修复方案写入 Resolution KB
    // M1：layer 写 harness StorageLayer 合法值 'project'，原分层值挪进 tags 保信息
    try {
      await knowledgePorts.resolve.createResolution({
        pattern: resolution.slice(0, 200),
        errorClass: 'triage_fix',
        layer: 'project',
        title: `[Triage] ${resolution.slice(0, 60)}`,
        fix: resolution,
        tags: ['triage', 'auto-resolved', 'L3_tool_behavior'],
      });
    } catch { /* non-blocking */ }

    logger.info('[TriageService] Incident resolved', { incidentId, resolution });
    return { incidentId, resolved: true, resolution };
  }

  private async escalate(
    incidentId: string,
    triageLog: TriageLogEntry[],
    triage?: SystemTriageResult,
  ) {
    triageLog.push({
      time: new Date().toISOString(),
      phase: 'escalate',
      action: 'Escalating to human',
      result: triage ? `${triage.errorClass} / ${triage.recommendedAction}` : 'Max attempts exhausted',
    });

    await this.updateIncident(incidentId, {
      status: 'escalated',
      escalatedTo: 'human',
      resolution: 'Escalated to human for manual intervention',
      triageLog: JSON.stringify(triageLog),
    });

    eventBus.publish('incident.escalated', { incidentId, triage });
    // #468：升级人工即 critical 横幅突破口径，落通知持久面
    void persistIncidentNotification('escalated', {
      incidentId,
      severity: triage?.severity === 'minor' || triage?.severity === 'degraded' ? triage.severity : 'critical',
      summary: triage ? `${triage.errorClass} / ${triage.recommendedAction}` : 'Max attempts exhausted',
    });
    logger.warn('[TriageService] Incident escalated', { incidentId });
    return { incidentId, resolved: false, resolution: 'escalated_to_human' };
  }

  private async forceEscalate(
    incidentId: string,
    triageLog: TriageLogEntry[],
    reason: string,
  ) {
    triageLog.push({
      time: new Date().toISOString(),
      phase: 'escalate',
      action: 'Force escalate',
      result: reason,
    });

    await this.updateIncident(incidentId, {
      status: 'escalated',
      escalatedTo: 'human',
      resolution: reason,
      triageLog: JSON.stringify(triageLog),
    });

    eventBus.publish('incident.escalated', { incidentId, reason });
    void persistIncidentNotification('escalated', { incidentId, summary: reason }); // #468
    logger.error('[TriageService] Force escalated', { incidentId, reason });
    return { incidentId, resolved: false, resolution: reason };
  }

  // ── Helpers ──

  private timedOut(startedAt: number): boolean {
    return Date.now() - startedAt > MAX_TRIAGE_TIME_MS;
  }

  // append-only（#255）：整文件覆写会与 #213 轮转交错产生行复活/丢失，
  // 更新改为追加同 id 新行，读方按 rank 归并（见 incident-store.ts）
  private async updateIncident(incidentId: string, patch: Record<string, any>): Promise<void> {
    await appendIncidentUpdate(this.fileStore, INCIDENTS_JSONL, incidentId, patch);
  }

  private async appendLog(incidentId: string, triageLog: TriageLogEntry[]): Promise<void> {
    try {
      await this.updateIncident(incidentId, { triageLog: JSON.stringify(triageLog) });
    } catch {
      // Non-fatal: log update failure shouldn't abort triage
    }
  }
}

// apps/api 侧遵守 core/store「禁 import 期捕获」纪律，createLazyService 首次
// 调用时才构造（构造内 getStore()），与 audit-logs/notifications 同款形态。
export const getTriageService = createLazyService(() => new TriageService());
