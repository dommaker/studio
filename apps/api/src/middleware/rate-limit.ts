/**
 * Rate Limiting Middleware
 *
 * 基于 express-rate-limit 的速率限制。
 * MCP tools 等高价值端点需要限制调用频率。
 */

import rateLimit from 'express-rate-limit';
import type { Request } from 'express';

/**
 * 本机 daemon/脚本直连不参与限频。经同机可信反代到达的公网流量虽然
 * socket 也是回环，但解析后的 req.ip 是真实客户端，仍须按客户端限频。
 */
export const isLoopbackIp = (ip: string | undefined): boolean =>
  ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';

export const skipLoopback = (req: Request): boolean =>
  isLoopbackIp(req.socket.remoteAddress) && isLoopbackIp(req.ip);

// 未信任代理时有意忽略 XFF，不把客户端可控转发头当成配置错误。
const IGNORE_UNTRUSTED_XFF = { xForwardedForHeader: false };

/**
 * MCP tools 速率限制
 * 每个 session 每分钟最多 60 次调用
 */
export const mcpRateLimit = rateLimit({
  windowMs: 60 * 1000, // 1 分钟窗口
  max: 60, // 每窗口最大请求数
  standardHeaders: true, // 返回 RateLimit-* headers
  legacyHeaders: false,
  validate: IGNORE_UNTRUSTED_XFF,
  // 不使用自定义 keyGenerator，使用默认的 IP 限制
  skip: skipLoopback,
  message: {
    error: 'Too many requests, please try again later',
    retryAfter: '60s',
  },
});

/**
 * 通用 API 速率限制
 * 每个 IP 每分钟最多 120 次调用
 */
export const apiRateLimit = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  validate: IGNORE_UNTRUSTED_XFF,
  skip: skipLoopback,
  message: {
    error: 'Too many requests, please try again later',
  },
});

/**
 * 认证端点速率限制
 * 每个 IP 每分钟最多 10 次登录/注册尝试
 * 防止暴力破解密码
 */
export const authRateLimit = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  validate: IGNORE_UNTRUSTED_XFF,
  message: {
    error: 'Too many login attempts, please try again later',
  },
});

/**
 * Token 刷新速率限制
 * 每个 IP 每分钟最多 20 次刷新
 * 比登录宽松，合法用户刷新频率更高
 */
export const refreshRateLimit = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  validate: IGNORE_UNTRUSTED_XFF,
  message: {
    error: 'Too many refresh attempts, please try again later',
  },
});
