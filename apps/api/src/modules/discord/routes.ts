/**
 * Discord Interactions Endpoint
 *
 * 处理 Discord 按钮点击回调
 * 文档：https://discord.com/developers/docs/interactions/receiving-and-responding
 */

import express, { Router, Request, Response } from 'express';

import { logger } from '../../utils/logger.js';
import { studioPath } from '@dommaker/studio-shared/studio-dir';
import { WorkUnitService, workUnitSnapshotReader, type WorkUnitSnapshot } from '../workunit/index.js';
import { getStore } from '../../core/store.js';
import { createLazyService } from '../../utils/services.js';
import { ReplayGuard, REPLAY_TTL_MS } from '../../core/replay-guard.js';
import { isAuthorizedInteraction } from './interaction-authorization.js';

const router = express.Router();
const getWorkUnitService = createLazyService(() => new WorkUnitService());

// Discord 斜杠命令名（/studio …）；与角色域的 studio 系统角色无关，仅命令注册名
const STUDIO_COMMAND_NAME = 'studio';

// Discord Interaction Types
const InteractionType = {
  PING: 1,
  APPLICATION_COMMAND: 2,
  MESSAGE_COMPONENT: 3,
} as const;

// Discord Response Types
const ResponseType = {
  PONG: 1,
  CHANNEL_MESSAGE_WITH_SOURCE: 4,
} as const;

// Button Component Types
const ComponentType = {
  BUTTON: 2,
} as const;

/**
 * 验证 Discord 签名（Ed25519）
 */
function verifyDiscordSignature(
  body: string,
  signature: string,
  timestamp: string,
  publicKey: string
): boolean {
  try {
    const message = Buffer.from(timestamp + body, 'utf-8');
    const signatureBuffer = Buffer.from(signature, 'hex');
    const publicKeyRaw = Buffer.from(publicKey, 'hex');

    const spkiKey = Buffer.concat([
      Buffer.from('302a300506032b6570032100', 'hex'),
      publicKeyRaw,
    ]);

    const keyObject = require('crypto').createPublicKey({
      key: spkiKey,
      format: 'der',
      type: 'spki',
    });

    const result = require('crypto').verify(null, message, keyObject, signatureBuffer);
    return result;
  } catch (error) {
    logger.error({ error: String(error) }, 'Discord signature verification error');
    return false;
  }
}

/**
 * POST /api/v1/discord/interactions
 *
 * 签名验证优先：Discord 会先发无效签名请求来检测服务器是否做验证，
 * 跳过验证直接返回 PONG 会导致 URL 验证失败。
 */
router.post('/interactions', async (req: Request, res: Response): Promise<void> => {
  const signature = req.headers['x-signature-ed25519'] as string;
  const timestamp = req.headers['x-signature-timestamp'] as string;
  const publicKey = process.env.DISCORD_PUBLIC_KEY;

  if (!publicKey) {
    logger.error('[Discord] DISCORD_PUBLIC_KEY not configured');
    res.status(500).json({ error: 'Server configuration error' });
    return;
  }

  // req.body 是 express.raw() 提供的原始 Buffer
  const rawBody = req.body as Buffer;
  const rawBodyStr = rawBody.toString('utf-8');

  // 验证 Ed25519 签名（必须优先于所有业务逻辑）
  if (!signature || !timestamp || !verifyDiscordSignature(rawBodyStr, signature, timestamp, publicKey)) {
    res.status(401).send('invalid request signature');
    return;
  }
  const timestampSeconds = Number(timestamp);
  if (!Number.isFinite(timestampSeconds)
    || Math.abs(Math.floor(Date.now() / 1000) - timestampSeconds) > 300) {
    res.status(401).send('invalid request timestamp');
    return;
  }

  // 解析 JSON body
  let body: any;
  try {
    body = JSON.parse(rawBodyStr);
  } catch {
    res.status(400).send('Invalid JSON');
    return;
  }

  const interactionId = typeof body.id === 'string' ? body.id.trim() : '';
  if (!interactionId) {
    res.status(400).send('Interaction id required');
    return;
  }
  // 来源授权必须先于 ReplayGuard claim：未授权请求既不执行业务，也不消费 interaction id。
  if (body.type !== InteractionType.PING && !isAuthorizedInteraction(body)) {
    res.status(403).json({ error: 'interaction source not authorized' });
    return;
  }
  const guard = new ReplayGuard(getStore());
  let claim;
  try {
    claim = await guard.claim([{ key: `discord-interaction:${interactionId}`, ttlMs: REPLAY_TTL_MS }]);
  } catch (error) {
    logger.error({ error: String(error) }, '[Discord] replay guard unavailable');
    res.status(503).json({ error: 'replay guard unavailable' });
    return;
  }
  if (claim.status === 'replayed') {
    if (claim.response !== undefined) res.json(claim.response);
    else res.status(409).json({ error: 'interaction in progress' });
    return;
  }
  const respond = async (response: unknown, completed = true): Promise<void> => {
    try {
      if (completed) await guard.complete(claim.token, response);
      else await guard.release(claim.token);
    } catch (error) {
      // complete 失败时业务可能已成功，保留 processing，禁止自动重试。
      logger.error({ error: String(error) }, '[Discord] failed to finalize replay claim');
      res.status(503).json({ error: 'replay guard unavailable' });
      return;
    }
    res.json(response);
  };

  // PING: URL 验证（签名已验证通过）
  if (body.type === InteractionType.PING) {
    await respond({ type: ResponseType.PONG });
    return;
  }

  // Slash Command 处理 (B3-001)
  if (body.type === InteractionType.APPLICATION_COMMAND) {
    const { name, options } = body.data || {};
    const subcommand = options?.[0]?.name || name;

    logger.info({ name, subcommand }, '[Discord] Slash command');

    try {
      if (name === STUDIO_COMMAND_NAME) {
        // /studio send 已下线（2026-08）：execSync 任意 shell 等于把服务器 shell 暴露给频道，
        // 仅靠 Discord 签名守门不足，run/progress/stop 覆盖正当用例。
        if (subcommand === 'run') {
          const requirement = options?.[0]?.options?.find((o: any) => o.name === 'requirement')?.value;
          if (!requirement || !String(requirement).trim()) {
            await respond({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content: 'Usage: /studio run <requirement>' } });
            return;
          }
          try {
            const { triggerRequirement } = await import('./command-runner.js');
            const result = await triggerRequirement(String(requirement).trim());
            await respond({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content: result } });
          } catch (err: any) {
            await respond({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content: `❌ Failed to submit: ${err.message?.slice(0, 300) || String(err)}` } });
          }
          return;
        }

        if (subcommand === 'progress') {
          try {
            const fs = await import('fs');
            const path = await import('path');
            const WORKTREES_DIR = process.env.WORKTREES_DIR || studioPath('worktrees');

            const allActive = await (await workUnitSnapshotReader()).list({ status: 'active' });
            const runningExecs = allActive
              .filter(s => s.parentId !== null)
              .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
              .slice(0, 5);

            if (runningExecs.length === 0) {
              await respond({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content: 'No running executions.' } });
              return;
            }

            const lines: string[] = ['**Running Executions**', ''];
            for (const exec of runningExecs) {
              const eMeta = exec.metadata ? JSON.parse(exec.metadata) : {};
              const elapsed = exec.claimedAt
                ? `${Math.round((Date.now() - new Date(exec.claimedAt).getTime()) / 60000)}m ago`
                : 'unknown';

              // Read .progress.json from worktree
              let progressInfo = 'No progress data';
              try {
                const progressPath = path.join(WORKTREES_DIR, exec.id, '.progress.json');
                if (fs.existsSync(progressPath)) {
                  const progress = JSON.parse(fs.readFileSync(progressPath, 'utf-8'));
                  const step = progress.currentStep || 'starting';
                  const completed = progress.completedSteps?.length || 0;
                  const tests = progress.testResults
                    ? `${progress.testResults.passed || 0}p/${progress.testResults.failed || 0}f/${progress.testResults.total || 0}t`
                    : 'no tests';
                  const sessions = progress.sessionCount || '?';
                  progressInfo = `\`${step}\` | completed: ${completed} | tests: ${tests} | sessions: ${sessions}`;
                }
              } catch (e) {
                logger.error({ error: String(e) }, '[Discord] Failed to read progress file');
              }

              const stepIdx = eMeta.stepIndex ?? '?';
              lines.push(`**${exec.id.slice(0, 8)}** step=${stepIdx} goal=${(exec.parentId || '').slice(0, 8)} ${elapsed}`);
              lines.push(`  ${progressInfo}`);
              lines.push('');
            }

            lines.push('Use `/studio stop <executionId>` to stop an execution.');
            await respond({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content: lines.join('\n') } });
          } catch (err: any) {
            // progress 全分支只读，失败已证明无业务写，可释放重试。
            await respond({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content: `❌ Error reading progress: ${err.message?.slice(0, 300) || String(err)}` } }, false);
          }
          return;
        }

        if (subcommand === 'stop') {
          const executionId = options?.[0]?.options?.find((o: any) => o.name === 'execution_id')?.value;
          if (!executionId || !String(executionId).trim()) {
            await respond({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content: 'Usage: /studio stop <executionId>' } });
            return;
          }
          const eid = String(executionId).trim();

          let allSnapshots: WorkUnitSnapshot[];
          try {
            allSnapshots = await (await workUnitSnapshotReader()).list();
          } catch (err: any) {
            // 首个业务写之前的只读失败可安全重试。
            await respond({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content: `❌ Failed to stop: ${err.message?.slice(0, 300) || String(err)}` } }, false);
            return;
          }
          try {
            const exec = allSnapshots.find(s => s.id === eid);
            if (!exec) {
              // Try partial match
              const match = allSnapshots.find(s => s.id.startsWith(eid));
              if (match) {
                if (match.status !== 'active' && match.status !== 'unassigned') {
                  await respond({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content: `Cannot stop execution with status: ${match.status}` } });
                  return;
                }
                await closeWorkUnit(match.id, 'Stopped by user via Discord');
                // Try to kill running child process (agentRunner 持有真实的 runningProcesses)
                const { agentRunner } = await import('@dommaker/studio-agent');
                await agentRunner.stop(match.id);
                await respond({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content: `✅ Stopped execution \`${match.id.slice(0, 8)}\`` } });
                return;
              }
              await respond({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content: `Execution not found: \`${eid}\`` } });
              return;
            }

            if (exec.status !== 'active' && exec.status !== 'unassigned') {
              await respond({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content: `Cannot stop execution with status: ${exec.status}` } });
              return;
            }

            await closeWorkUnit(exec.id, 'Stopped by user via Discord');

            // Try to kill running child process (agentRunner 持有真实的 runningProcesses)
            const { agentRunner } = await import('@dommaker/studio-agent');
            await agentRunner.stop(exec.id);

            await respond({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content: `✅ Stopped execution \`${exec.id.slice(0, 8)}\`` } });
          } catch (err: any) {
            await respond({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content: `❌ Failed to stop: ${err.message?.slice(0, 300) || String(err)}` } });
          }
          return;
        }
      }

      await respond({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content: `Unknown command: /${name} ${subcommand}` } });
    } catch (error) {
      await respond({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content: `❌ Error: ${String(error).slice(0, 500)}` } });
    }
    return;
  }

  // 按钮点击处理
  if (body.type === InteractionType.MESSAGE_COMPONENT && body.data?.component_type === ComponentType.BUTTON) {
    const customId = body.data.custom_id as string;
    const parts = customId.split(':');
    const action = parts[0];
    const targetId = parts[1];

    logger.info({ action, targetId }, '[Discord] Button clicked');

    try {
      if (action === 'confirm' || action === 'reject') {
        logger.info({ action, targetId }, '[Discord] Meeting action ignored (meeting module removed)');
        await respond({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content: `会议操作已忽略（Meeting 模块已移除）` } });
        return;
      }

      if (action === 'retry') {
        const extraRounds = parseInt(parts[2] || '2', 10);
        await resetForRetry(targetId, { extraRounds });
        await respond({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content: `🔁 已重置，再给 ${extraRounds} 轮` } });
        return;
      }

      if (action === 'retry-new') {
        await resetForRetry(targetId, { freshPrompt: true });
        await respond({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content: `🔄 已重置，换了新方向` } });
        return;
      }

      if (action === 'abandon') {
        const result = await closeWorkUnit(targetId, 'Abandoned by user via Discord');
        // #555：区分「不存在」与「状态机拒绝/落库失败」——后者回真实原因，不误报 not found
        const content = result.closed
          ? `❌ 已放弃`
          : result.error
            ? `⚠️ 关闭失败: ${result.error.slice(0, 300)}`
            : `WorkUnit not found: ${targetId}`;
        // 状态机/落库错误可能发生在部分写入后，缓存错误响应但不自动重试。
        await respond({
          type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
          data: { content },
        });
        return;
      }

      await respond({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content: `⚠️ 未知操作: ${action}` } });
    } catch (error) {
      await respond({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content: `❌ 处理失败: ${String(error)}` } });
    }
    return;
  }

  await guard.release(claim.token);
  res.status(400).send('Unknown interaction type');
});

/**
 * 关闭 WorkUnit（#550，ADR 2026-09-15 决策 2 收口延续）：走 WorkUnitService.close
 * 状态机单口——补 closedAt、发 status_changed、落 workunit:closed 结构化记录、频道出声；
 * decision/spec 无 closed 边 → 状态机拒绝（抛错）。旧实现（closeAndEmit）手拼快照整写：
 * metadata 整写覆盖摧毁既有 metadata、不写 closedAt、不发任何事件；legacy
 * events:goal-execution 随 Goal 体系退役停发。
 * #555：返回值区分三种结局——closed（成功）、not found（error 缺省）、
 * 状态机拒绝/落库失败（error 携带真实原因），调用方不再把后两者混报为 not found。
 */
async function closeWorkUnit(wuId: string, reason: string): Promise<{ closed: boolean; error?: string }> {
  const snap = (await (await workUnitSnapshotReader()).list({ id: wuId }))[0];
  if (!snap) return { closed: false };
  try {
    await getWorkUnitService().close(wuId, { reason, closedBy: 'human-command' });
    return { closed: true };
  } catch (err) {
    logger.warn({ workUnitId: wuId, error: String(err) }, '[Discord] close workUnit failed');
    return { closed: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 重置 WorkUnit 回池重试（#538，ADR 2026-09-15 决策 2）：unclaim 回 unassigned
 * （清 assignee + 发 status_changed）+ 重试标记经 updateMetadata 语义口锁内合并
 * （#554：patch 基于锁内最新 metadata 并入，既有键保留——旧实现整写覆盖摧毁它们）。
 */
async function resetForRetry(wuId: string, retryMeta: Record<string, unknown>): Promise<void> {
  await getWorkUnitService().unclaim(wuId);
  await getWorkUnitService().updateMetadata(wuId, { resumeAfterRetry: true, ...retryMeta });
}

export default router;
