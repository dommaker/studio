// ── readiness 与组件能力状态（2026-10-03 根因修复 B 批；M4 能力分层）──
// listen 前移（ff546ba9）后「端口可服务 ≠ 全量就绪」：/health 只证 liveness，
// deploy 健康检查以 /readyz 为准（200 判绿，此前 503）。
// 能力分三层：必需（数据区/迁移/核心写路径/Run 恢复）失败 → 不 ready（503）；
// 执行（队列/角色 worker/评审/Delivery）或可选（知识/审计/进化/外部通知）失败
// → soft start 不拒启，/readyz 仍 200 但明确 status='degraded' 并列出失败组件。

export type CapabilityTier = 'required' | 'execution' | 'optional';

export type RequiredCapability = 'migrations' | 'coreWrite' | 'runRecovery';
export type ExecutionCapability = 'queue' | 'roleWorkers' | 'review' | 'delivery';
export type OptionalCapability = 'knowledge' | 'audit' | 'evolution' | 'notifications';
export type CapabilityName = RequiredCapability | ExecutionCapability | OptionalCapability;

export type CapabilityStatus = 'pending' | 'ok' | 'failed' | 'standby';

export interface CapabilityHealth {
  status: CapabilityStatus;
  error?: string;
  updatedAt?: string;
}

export interface ReadinessSnapshot {
  ready: boolean;
  status: 'starting' | 'ready' | 'degraded';
  timestamp: string | null;
  capabilities: Record<CapabilityTier, Record<string, CapabilityHealth>>;
}

export const CAPABILITY_TIER: Record<CapabilityName, CapabilityTier> = {
  migrations: 'required',
  coreWrite: 'required',
  runRecovery: 'required',
  queue: 'execution',
  roleWorkers: 'execution',
  review: 'execution',
  delivery: 'execution',
  knowledge: 'optional',
  audit: 'optional',
  evolution: 'optional',
  notifications: 'optional',
};

function createInitialCapabilities(): Record<CapabilityName, CapabilityHealth> {
  return Object.fromEntries(
    Object.keys(CAPABILITY_TIER).map((name) => [name, { status: 'pending' as const }]),
  ) as Record<CapabilityName, CapabilityHealth>;
}

let readyAt: string | null = null;
let capabilities = createInitialCapabilities();

/** bootstrap 全量初始化链尾调用一次（幂等） */
export function markReady(): void {
  if (!readyAt) readyAt = new Date().toISOString();
}

function failedInTier(tier: CapabilityTier): boolean {
  return Object.entries(CAPABILITY_TIER).some(
    ([name, capabilityTier]) =>
      capabilityTier === tier && capabilities[name as CapabilityName].status === 'failed',
  );
}

export function isReady(): boolean {
  return readyAt !== null && !failedInTier('required');
}

export function readyTimestamp(): string | null {
  return readyAt;
}

export function reportCapabilityStatus(
  name: CapabilityName,
  status: CapabilityStatus,
  error?: unknown,
): void {
  // 同一启动周期内同一能力可能由多个 soft step 贡献（如 knowledge / delivery / queue）：
  // 前序步骤失败后，后续步骤成功不能把整体能力洗回 ok。
  if (status === 'ok' && capabilities[name].status === 'failed') return;
  const message = error === undefined
    ? undefined
    : error instanceof Error
      ? error.message
      : String(error);
  capabilities[name] = {
    status,
    ...(message !== undefined ? { error: message } : {}),
    updatedAt: new Date().toISOString(),
  };
}

export function getReadinessSnapshot(): ReadinessSnapshot {
  const ready = isReady();
  const degraded = failedInTier('execution') || failedInTier('optional');
  const grouped: Record<CapabilityTier, Record<string, CapabilityHealth>> = {
    required: {},
    execution: {},
    optional: {},
  };
  for (const [name, tier] of Object.entries(CAPABILITY_TIER)) {
    grouped[tier][name] = { ...capabilities[name as CapabilityName] };
  }
  return {
    ready,
    status: !ready ? 'starting' : degraded ? 'degraded' : 'ready',
    timestamp: readyAt,
    capabilities: grouped,
  };
}

/** 测试专用：重置进程内 readiness（跨用例隔离） */
export function resetReadiness(): void {
  readyAt = null;
  capabilities = createInitialCapabilities();
}
