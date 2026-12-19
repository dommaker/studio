// Express 应用配置
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import { shouldCompress } from './middleware/compression-filter.js';
import { errorHandler } from './middleware/error-handler.js';
import { requestLogger } from './middleware/request-logger.js';
import { auditLogger } from './middleware/audit-logger.js';
import { optionalAuth, agentServiceEndpointAllowlist } from './middleware/auth.js';
import { buildRouteTable } from './route-registry.js';
import { mountApiDocs } from './openapi/index.js';
import { isAllowedOrigin } from './cors-origin.js';
import { apiRateLimit } from './middleware/rate-limit.js';
import { getReadinessSnapshot } from './bootstrap/readiness.js';
import { localNetworkGuard } from './middleware/local-network.js';
import { streamTicketAuth } from './middleware/stream-ticket.js';
import { isTrustedReverseProxy, shouldEnableLurkWall } from './bootstrap/exposure-policy.js';

export const app = express();

// 中间件
// 2026-08-25 安全收口：HSTS / COOP 启用（站点 HTTPS-only，HTTP 仅 301）；
// CSP 仍关（SPA 静态资源在 nginx 层，那里以 report-only 起步）
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: false,
}));
// CORS 白名单（此前反射任意 Origin）：同源无 Origin 头不受影响
app.use(cors({
  origin: (origin, cb) => cb(null, isAllowedOrigin(origin)),
}));
// 通用 API 限频（回环直连 skip，见 rate-limit.ts）
app.use('/api', apiRateLimit);
app.use(compression({ filter: shouldCompress }));

// Discord interactions 需要原始 body 进行签名验证，跳过 JSON 解析
app.use('/api/v1/discord/interactions', express.raw({ type: 'application/json', limit: '1mb' }));
// Deploy webhook 同样需要原始 body 做 GitHub HMAC-SHA256 校验
app.use('/api/v1/deploy/webhook', express.raw({ type: 'application/json', limit: '1mb' }));
// 频道图片附件上传走 JSON base64：该路径单独放大 limit（全局 2mb 不动）；
// 已解析请求带 _body 标记，下方全局 parser 自动跳过
app.use('/api/v1/channels/:channelId/attachments', express.json({ limit: '8mb' }));

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
app.use(requestLogger);
app.use(auditLogger());
app.use(agentServiceEndpointAllowlist());
app.use(localNetworkGuard);

// 健康检查（免认证）——liveness：只证进程在服务，deploy/ops 判活用
app.get('/health', (req: any, res: any) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Readiness（免认证）——全量就绪口径：bootstrap 初始化链尾 markReady() 后才 200，
// 此前 503。listen 前移（ff546ba9）后端口可服务 ≠ 全量就绪，deploy 健康检查以本
// 端点为准（判绿即真实可交付流量），/health 只作 liveness。见 bootstrap/readiness.ts
// M4：必需能力失败仍 503；执行/可选能力失败保留 200 soft start，但 status='degraded'。
app.get('/readyz', (req: any, res: any) => {
  const snapshot = getReadinessSnapshot();
  if (!snapshot.ready) {
    res.status(503).json(snapshot);
  } else {
    res.json(snapshot);
  }
});

// Prometheus 指标
app.get('/metrics', async (req: any, res: any, next: any) => {
  try {
    // #683：ops barrel 动态 import——静态引入会把整个 ops 模块图提前到 app.ts 加载期，破坏启动瘦身
    const { getMetrics } = await import('./modules/ops/index.js');
    const metrics = await getMetrics();
    res.set('Content-Type', 'text/plain; version=0.0.4');
    res.send(metrics);
  } catch (error) {
    next(error);
  }
});

/**
 * 注册所有 API 路由（异步，启动时调用一次）
 */
export async function registerRoutes(): Promise<void> {
  // 仅显式声明的同机单跳反代可提供真实客户端 IP；直连请求的转发头一律不可信。
  app.set('trust proxy', isTrustedReverseProxy(process.env) ? 'loopback' : false);
  // 限定 SSE/附件 GET 的单用途票据先于 Lurk Wall 投影 Session；其他 query token 一律忽略。
  app.use('/api/v1', streamTicketAuth);
  // Lurk Wall 由认证策略决定，环境名称不构成访问控制旁路。
  if (shouldEnableLurkWall(process.env)) {
    const PUBLIC_API = new Set([
      '/auth/login',
      '/auth/guest-session',
      '/auth/refresh',
      '/auth/status',         // 前端检测登录状态（未登录返回 mode:on + user:null）
      '/discord/interactions',
      '/deploy/webhook',     // GitHub webhook（HMAC 即认证）
      // /events/stream 不在白名单：只接受上方已消费的资源绑定流式票据或 Bearer。
      // Public read-only endpoints (Lurk Wall bypass)
      // 2026-09-14：'/channels' 移出——读路由已挂 requireAuth（见 channel.routes.ts），
      // 前缀放行会让 /channels/* 全部子路径匿名穿透到路由层
      '/health',
      '/pipeline/status',
      '/mcp/tools',        // MCP tool listing + execution (auth via permission service)
      '/mcp/health',       // MCP health check
      '/mcp/sse',          // MCP SSE transport endpoint
      '/mcp/messages',     // MCP SSE message endpoint
      '/mcp/external/sse',      // #566: 外部只读 SSE 入口（钉死 external 角色）
      '/mcp/external/messages', // #566: 外部只读 SSE 消息端点
    ]);
    const optAuth = optionalAuth();
    app.use('/api/v1', async (req: any, res: any, next: any) => {
      await new Promise<void>((resolve) => optAuth(req, res, resolve as any));
      const authReq = req as import('./middleware/auth.js').AuthRequest;
      if (PUBLIC_API.has(req.path) || [...PUBLIC_API].some(p => req.path.startsWith(p + '/')) || authReq.user) {
        return next();
      }
      res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
    });
  }

  // 注册路由表
  const routes = await buildRouteTable();
  for (const entry of routes) {
    if (entry.middleware && entry.middleware.length > 0) {
      app.use(entry.path, ...entry.middleware, entry.router);
    } else {
      app.use(entry.path, entry.router);
    }
  }

  // OpenAPI 文档（Phase 4：/api/docs 复活——contract zod schema 派生，路由表为端点源）
  mountApiDocs(app, routes);

  // npm 本地形态：API 之后托管预构建前端，非 API 页面深链回退到 SPA index。
  // 无前端产物时保持原有 JSON 404；API 与错误处理链不经过 SPA fallback。
  const frontendDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'frontend', 'dist');
  const frontendIndex = path.join(frontendDist, 'index.html');
  if (fs.existsSync(frontendIndex)) {
    const serveFrontend = express.static(frontendDist);
    const isApiPath = (requestPath: string) => requestPath === '/api' || requestPath.startsWith('/api/');
    app.use((req: any, res: any, next: any) => {
      if (isApiPath(req.path)) return next();
      serveFrontend(req, res, next);
    });
    app.get(/.*/, (req: any, res: any, next: any) => {
      if (isApiPath(req.path) || !req.accepts('html')) return next();
      res.sendFile(frontendIndex, (error: Error | null) => {
        if (error) next(error);
      });
    });
  }

  // 404 处理 - 必须在所有路由之后
  app.use((req: any, res: any) => {
    res.status(404).json({
      error: {
        code: 'NOT_FOUND',
        message: `Route ${req.method} ${req.path} not found`,
      },
    });
  });

  // 错误处理
  app.use(errorHandler);
}
