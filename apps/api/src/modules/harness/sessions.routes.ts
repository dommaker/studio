/**
 * sessions.routes — Harness token 估算子路由（T-011）
 *
 * 原 Session 四端点已于 2026-12-10 删除：只有内存 Map 承担路由态，
 * 重启后磁盘恢复不可达，且当前生产请求日志无消费。
 * 本文件保留独立的 POST /estimate-tokens。
 *
 * 契约驱动迁移（2026-10 批次 6/7）：走 core/http.ts defineRoute——
 * text/object 二选一（refine）收进 zod；平铺 `{ tokens, method }` 进 `{ data }` 壳；
 * 错误统一 `{ error: { code, message } }`（503 SERVICE_UNAVAILABLE；
 * 500 message 由固定串变为实际错误消息）。
 */

import { Router } from 'express';
import { defineRoute, HttpError } from '../../core/http.js';
import {
  estimateTokensBodySchema,
  estimateTokensResponseSchema,
} from '@dommaker/studio-contract';
import { loadHarness, harnessModule } from './runtime.js';

export const sessionsRoutes = Router();

const HARNESS_UNAVAILABLE = () => new HttpError(503, 'SERVICE_UNAVAILABLE', 'Harness not available');

/**
 * POST /api/v1/harness/estimate-tokens
 * Estimate token count for text or objects
 */
sessionsRoutes.post('/estimate-tokens', defineRoute(
  { body: estimateTokensBodySchema, response: estimateTokensResponseSchema },
  async (_req, _res, { body }) => {
    const loaded = await loadHarness();
    if (!loaded) throw HARNESS_UNAVAILABLE();

    const estimateTokens = harnessModule!.estimateTokens;

    let tokens: number;
    if (body.text) {
      tokens = estimateTokens(body.text);
    } else {
      // 对齐旧 estimateObject 的兜底语义：JSON.stringify 抛错（如循环引用）记 0 不抛；
      // 尺子本体已换 harness 1.16.0 estimateTokens 逐码点口径，与旧按字符估算并非数值等价
      try {
        tokens = estimateTokens(JSON.stringify(body.object));
      } catch {
        tokens = 0;
      }
    }

    return { tokens, method: 'character-based-estimate' };
  },
));
