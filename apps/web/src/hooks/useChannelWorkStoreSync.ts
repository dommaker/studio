// useChannelWorkStoreSync — channelWorkStore 的实时接线（#528，机制照 useRosterStoreSync）
// 与 App 级单点的 chain 接线不同：本 hook 挂 ChannelDetailPage 页面级（ref-count=1），
// 「活跃频道」由挂载方经模块级 activeChannelId 告知——SSE 事件只路由活跃频道（对齐旧页面过滤语义），
// 挂载即打底三 slice（wus/reqs TTL 门禁 + suggestions 即时），重连全 slice 强刷（useDataPlaneSync 承担）。
// 更新逻辑唯一一份在 store action；本 hook 只做事件路由与活跃频道登记。
// M4：workunit.created 接入路由（此前缺失）——本频道新建 WU 不本地猜插入，未知 id 走
// store invalidateWus 防抖重拉校准全集 + 标脏建议防抖（与 status_changed 共享窗口）。
import { useEffect } from 'react';
import { type SseMessage } from '../api/sseHooks';
import { isSseEvent } from '../api/sseParser';
import { parseRequirementPayload } from '../stores/channelWorkStore';
import {
  useChannelWorkStore,
  CHANNEL_WORK_POLL_INTERVAL_MS,
} from '../stores/channelWorkStore';
import { useDataPlaneSync } from './useDataPlaneSync';

// 活跃频道登记（模块级）：页面级单消费方（ref-count=1），handleEvent/ensureFresh 引用稳定靠它取当前频道
let activeChannelId: string | null = null;

function handleChannelWorkEvent(msg: SseMessage) {
  const id = activeChannelId;
  if (!id) return;
  const store = useChannelWorkStore.getState();

  if (isSseEvent(msg, 'workunit.created')) {
    // M4：负载 = { workunit } 信封（同 status_changed）；非本频道跳过；缺 workunit/channelId 畸形跳过。
    // 成员变化不本地猜插入——applyWorkunitSnapshot 对未知 id 走 invalidateWus 防抖重拉校准全集；
    // 新建 WU 也改变建议推导输入 → 共享防抖窗口标脏
    const wu = msg.data?.workunit;
    if (!wu || typeof wu !== 'object' || typeof wu.channelId !== 'string') return;
    if (wu.channelId !== id) return;
    store.applyWorkunitSnapshot(id, wu);
    store.markSuggestionsDirty(id);
    return;
  }

  if (isSseEvent(msg, 'workunit.status_changed')) {
    // 负载 = { workunit } 信封 17 字段全量快照（snapshotToData）；非本频道跳过（对齐旧过滤语义）
    const wu = msg.data?.workunit;
    if (!wu || wu.channelId !== id) return;
    store.applyWorkunitSnapshot(id, wu);
    // #443/#489：状态变化（含 NEED_INPUT 挂起/恢复）后端点派生建议防抖重拉
    store.markSuggestionsDirty(id);
    return;
  }

  if (isSseEvent(msg, 'workunit:removed')) {
    // #538：负载 = { id, channelId }（GC/TTL 删除出声）；缺 id 属畸形 fail-closed 跳过
    const data = msg.data;
    if (!data?.id) return;
    // channelId 缺省（防御）放行按活跃频道处理；带值且不匹配跳过（对齐 status_changed 过滤语义）
    if (data.channelId && data.channelId !== id) return;
    store.applyWorkunitRemoved(id, data.id);
    return;
  }

  if (msg.event_type === 'requirement.created' || msg.event_type === 'requirement.updated') {
    const req = parseRequirementPayload(msg.data);
    if (!req) return;
    // 负载带 channelId → 按频道过滤；缺省（防御）放行
    if (req.channelId && req.channelId !== id) return;
    store.applyRequirementEvent(id, msg.event_type === 'requirement.created' ? 'created' : 'updated', req);
    // #489：REQ 创建/更新同样改变建议推导输入 → 防抖重拉（与 status_changed/message_sent 共享窗口）
    store.markSuggestionsDirty(id);
    return;
  }

  if (isSseEvent(msg, 'channel.message_sent')) {
    // 负载缺 channelId 属畸形，fail-closed 跳过（与 useChannelEvents 同口径）
    if (msg.data?.channelId === id) store.markSuggestionsDirty(id);
  }
}

/** 引用稳定（useDataPlaneSync 的 effect 依赖要求）：频道工作面的统一取数入口（活跃频道） */
function channelWorkEnsureFresh(opts?: { maxAgeMs?: number }): Promise<void> {
  const id = activeChannelId;
  if (!id) return Promise.resolve();
  return useChannelWorkStore.getState().ensureChannelWork(id, opts);
}

export function useChannelWorkStoreSync(channelId: string | undefined): void {
  // 活跃频道登记 + 挂载打底：wus/reqs（TTL 门禁，切频道 TTL 内零重拉）+ suggestions 即时
  useEffect(() => {
    activeChannelId = channelId ?? null;
    if (!channelId) return;
    const store = useChannelWorkStore.getState();
    const release = store.subscribeChannel(channelId);
    void store.ensureChannelWork(channelId);
    void store.refreshSuggestions(channelId);
    return () => {
      release();
      if (activeChannelId === channelId) activeChannelId = null;
    };
  }, [channelId]);

  useDataPlaneSync({
    handleEvent: handleChannelWorkEvent,
    ensureFresh: channelWorkEnsureFresh,
    pollIntervalMs: CHANNEL_WORK_POLL_INTERVAL_MS,
  });
}
