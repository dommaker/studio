/**
 * #464：「已沉睡」徽标 —— 72h 认领陈旧守卫命中的 WU。
 * 判定与后端同源：execution.staleSleeping（服务端已处理 staleGuardBlockedAt===updatedAt
 * 协议，见 workunit-crud toExecutionSummary——内部时间戳不公开，只暴露布尔）且仍处于
 * unassigned——任何写刷新 updatedAt 即复活，徽标随之消失（零额外同步机制）。
 * 此前此类 WU 在列表/详情仍显示「待领取」，用户等不到认领也不知道为什么。
 */
export function StaleSleepBadge({ wu }: { wu: { status: string; execution?: { staleSleeping?: boolean } } }) {
  const isSleeping = wu.status === 'unassigned' && wu.execution?.staleSleeping === true;
  if (!isSleeping) return null;
  return (
    <span
      className="wu-chip wu-chip-warn shrink-0 whitespace-nowrap"
      title="超过 72h 未被动过，已被认领守卫拦截，不会被自动认领——回复本工单即复活；确认无需执行请回复「关闭」"
    >
      已沉睡
    </span>
  );
}
