// WorkUnitDetailPage — /workunits/:id WU 详情页（#396 重构，spec redesign-2026-08 §5 定稿变体 C）
// 骨架：Header（← 返回 + 类型/状态徽章 + 标题）→ 四站 stepper（待领取→进行中→待验收→完成，
// 生命周期关键事件 = stepper 下一行横排 chip）→ 左右两栏。
// 分栏标准（§5.1 核心决议）：左栏 260px = 判断/操作的输入（关键事实→证据台账→依赖与验收→巡检机会→闸门动作，
// 后三节按数据条件渲染）；右栏 = 过程/记录（执行过程 ExecutionFlow → 会话原文 → 讨论区）。
// 数据获取/派生/mutation handler 逻辑沿用重构前实现；「待验收」站时间戳口径见 utils/wuLifecycle.ts 注释（§5.6.2）。
import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { deriveDisplayState, WU_STATUS_COLORS, WU_STATUS_LABELS, WU_TYPE_LABELS, formatChannelName } from '@dommaker/studio-shared/web';
import { useRosterStore } from '../stores/rosterStore';
import { useWorkUnitStore } from '../stores/workunitStore';
import { useAsyncData } from '../hooks/useAsyncData';
import { AssigneeLabel } from '../components/workunit/AssigneeLabel';
import { ExecutionFlow } from '../components/workunit/ExecutionFlow';
import { BlockedActions } from '../components/workunit/BlockedActions';
import { TranscriptViewer } from '../components/workunit/TranscriptViewer';
import { DiscussionPanel } from '../components/DiscussionPanel';
import { RequirementChainPanel } from '../components/requirement/RequirementChainPanel';
import { SelfReviewBadge } from '../components/workunit/SelfReviewBadge';
import { StaleSleepBadge } from '../components/workunit/StaleSleepBadge';
import { DeliveryBadge } from '../components/workunit/DeliveryBadge';
import { EvidenceLedger } from '../components/workunit/EvidenceLedger';
import { OpportunitiesPanel } from '../components/workunit/OpportunitiesPanel';
import { BlockedByList } from '../components/workunit/BlockedByList';
import { StationStepper, LifecycleEventChips } from '../components/workunit/StationStepper';
import { TreeTokenEntry } from '../components/workunit/TreeTokenChart';
import { WuGateActions } from '../components/workunit/WuGateActions';
import { BackButton, SkeletonText, SkeletonCard } from '../components/ui';
import { MetaStrip } from '../components/ui/MetaStrip';
import { buildLifecycle } from '../utils/wuLifecycle';
import { formatShortTime } from '../utils/datetime';
import { resolveWuPmo } from '../utils/wuPmo';
import '../styles/wu-detail.css';

// #630：归属条 PMO 解析收敛到共享正本 utils/wuPmo（删除确认框在途清单同路径复用）

/** 关键事实卡行：label + 值（值超长截断） */
function FactRow({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div className="wu-detail-fact">
      <span className="wu-detail-fact-k">{k}</span>
      <span className="wu-detail-fact-v">{children}</span>
    </div>
  );
}

export function WorkUnitDetailPage() {
  const { id } = useParams<{ id: string }>();
  // M4（greenfield-opposition-remediation）：整页详情与抽屉同消费 workunitStore detail slice——
  // REST 打底（loadWorkUnitDetail）与 SSE 全量快照（status_changed/created 经 applyWorkunitEvent
  // 就地 upsert、removed 置 notFound）落同一份 detailById；订阅引用计数保活（与 drawer 同口径），
  // 页面不再自打底本地 wu（旧 useAsyncData 直拉已删）
  const detail = useWorkUnitStore(s => (id ? s.detailById[id] : undefined));
  useEffect(() => {
    if (!id) return;
    const release = useWorkUnitStore.getState().subscribeDetail(id);
    void useWorkUnitStore.getState().loadWorkUnitDetail(id);
    return release;
  }, [id]);
  const wu = detail?.wu ?? null;
  const error = detail?.error ?? '';
  // 归属解析：best-effort 子拉取（resolveWuPmo 内部全 catch 落 null），deps=[wu] 随主拉取级联
  const pmoQ = useAsyncData(async () => (wu ? resolveWuPmo(wu) : null), [wu]);
  const pmo = pmoQ.data;
  // #455：频道名读 rosterStore channels 切片（TTL + single-flight），不再每次进页直发 GET /channels
  const channels = useRosterStore((s) => s.channels);
  const [chainReqId, setChainReqId] = useState<string | null>(null);

  // 频道名经 rosterStore 切片解析（ensureFresh 永不 reject，TTL 内零重拉）
  useEffect(() => {
    if (wu?.channelId) void useRosterStore.getState().ensureFresh();
  }, [wu?.channelId]);

  const channelName = wu?.channelId
    ? (channels.find(c => c.id === wu.channelId)?.name ?? null)
    : null;

  // M2：标题/依赖/验收标准/巡检机会一律读 typed 公开读模型（task/analysis 分区，
  // REST/SSE snapshotToData 统一投影），不再解析原始 metadata
  const task = wu?.task;
  // #116：依赖（blockedBy）与验收标准（ac）展示数据
  const blockedByIds = task?.blockedBy ?? [];
  const acList = task?.ac ?? [];
  const opportunities = wu?.analysis?.opportunities && wu.analysis.opportunities.length > 0
    ? wu.analysis.opportunities
    : null;
  // #163 T8-E2: 采纳/忽略机会后重拉 WU（走与首屏相同的 detail slice REST 打底路径，只刷新 wu 本体）
  const reloadWu = () => {
    if (!id) return;
    void useWorkUnitStore.getState().loadWorkUnitDetail(id);
  };
  const title = wu ? (task?.title || wu.scope) : '';

  /** E2-4：闸门动作 = 共享 WuGateActions（与列表行/抽屉同一组件，文案视觉唯一）；
   *  写路径 #545 起内建于组件（gateWriter 双写落点 detail slice 就地更新，#549），
   *  无需 onUpdated sink（与抽屉同口径）；BlockedActions 状态处置仍走 reload 重拉 */
  const reloadOnGate = () => {
    if (!id) return;
    void useWorkUnitStore.getState().loadWorkUnitDetail(id);
  };
  // 批次 E-2：错误条「重试」——重拉 detail slice（保留旧数据语义，404/notFound 友好态由 store 承接）
  const retryLoad = () => {
    if (!id) return;
    void useWorkUnitStore.getState().loadWorkUnitDetail(id);
  };
  // F6 派生（铁律：徽章/证据判断一律过 deriveDisplayState，typed approval/delivery 读模型）
  const derived = wu ? deriveDisplayState({ status: wu.status, approval: wu.approval, delivery: wu.delivery }) : null;
  const attestations = wu ? wu.approval?.attestations : undefined;
  const life = wu && derived ? buildLifecycle(wu, derived, attestations) : null;
  const hasGate = wu !== null && (wu.status === 'pending' || wu.status === 'in_review' || wu.status === 'blocked');

  return (
    <div className="wu-detail">
      {/* Header：← 返回（§4.4 统一组件）+ 类型/状态徽章 + 标题 */}
      <div className="wu-detail-header">
        <div className="wu-detail-header-back"><BackButton fallback="/workunits" /></div>
        <div className="flex items-center gap-2 min-w-0">
          {wu && derived && (
            <>
              <span className="text-xs px-2 py-0.5 rounded u-surface-2 u-text-2 flex-shrink-0">
                {WU_TYPE_LABELS[wu.type] ?? wu.type}
              </span>
              <span className={`text-xs px-2 py-0.5 rounded flex-shrink-0 ${WU_STATUS_COLORS[derived.column] || 'u-surface-2 u-text-3'}`}>
                {WU_STATUS_LABELS[derived.column] ?? derived.column}
              </span>
              <DeliveryBadge delivery={derived.delivery} />
              <SelfReviewBadge wu={wu} />
              <StaleSleepBadge wu={wu} />
            </>
          )}
          <h1 className="page-title truncate">{wu ? title : '任务详情'}</h1>
        </div>
      </div>

      {/* 批次 E-3：meta strip + stepper 槽位恒渲染（.wu-detail-headslot min-height 占位）——
          徽章/stepper 条件内容出现时不推挤下方内容，缓解首屏布局跳变 */}
      <div className="wu-detail-headslot">
        {/* #440 Phase 3：标题下 meta strip（涉及角色 / AC 数 / 当前阶段；缺项不占位） */}
        {wu && derived && (
          <MetaStrip
            className="wu-detail-meta"
            items={[
              { key: 'role', label: '涉及角色', value: wu.assigneeId ? <AssigneeLabel assigneeId={wu.assigneeId} assigneeRoleId={wu.assigneeRoleId} className="u-hover-accent" /> : null },
              { key: 'ac', label: 'AC 数', value: acList.length > 0 ? acList.length : null },
              { key: 'stage', label: '当前阶段', value: WU_STATUS_LABELS[derived.column] ?? derived.column },
            ]}
          />
        )}

        {/* 四站 stepper 全页共享定位条 + 生命周期关键事件 chip 行（无事件不占行） */}
        {life && (
          <div className="wu-detail-stepperwrap">
            <StationStepper stations={life.stations} />
            <LifecycleEventChips events={life.events} />
          </div>
        )}
      </div>

      {error ? (
        <div className="wu-detail-body-single">
          {/* 批次 E-2：抄 PMOPage 错误条模式（红条 + 重试） */}
          <div className="p-3 rounded u-err-dim u-err text-sm flex items-center justify-between">
            <span>加载失败: {error}</span>
            <button onClick={retryLoad} className="btn btn-secondary btn-sm">重试</button>
          </div>
        </div>
      ) : detail?.notFound ? (
        // M4：removed 事件即时置位 notFound——整页详情与抽屉同款友好态（不整屏骨架等 REST 404）
        <div className="wu-detail-body-single">
          <div className="p-3 rounded u-surface-2 u-text-2 text-sm">该任务不存在或已被清理（id：{id}）</div>
        </div>
      ) : !wu || !derived || !life ? (
        // 批次 E-2：静态骨架占位（标题行 + 卡片块，贴近首屏布局）
        <div className="wu-detail-body-single">
          <SkeletonText lines={1} widths={['40%']} className="mb-4" />
          <SkeletonCard height={200} />
        </div>
      ) : (
        <div className="wu-detail-body">
          {/* 左栏 260px = 判断/操作的输入 */}
          <aside className="wu-detail-rail">
            <section className="wu-detail-sec">
              <h3 className="wu-detail-sec-title">关键事实</h3>
              <div className="wu-detail-card">
                <div className="wu-detail-facts">
                  {pmo && (
                    <FactRow k="PMO">
                      <Link to={`/pmo/project/${pmo.id}`} className="u-accent" title={`所属 PMO 项目：${pmo.title}`}>
                        {pmo.pmoNumber}
                      </Link>
                    </FactRow>
                  )}
                  {wu.reqId && (
                    <FactRow k="需求">
                      <button className="u-accent wu-detail-fact-btn" title="查看需求全链路" onClick={() => setChainReqId(wu.reqId ?? null)}>
                        {wu.reqId}
                      </button>
                    </FactRow>
                  )}
                  {wu.channelId && (
                    <FactRow k="频道">
                      <Link to={`/channels/${wu.channelId}`} className="u-text-2" title="所在频道">
                        {formatChannelName(channelName ?? `${wu.channelId.slice(0, 8)}...`)}
                      </Link>
                    </FactRow>
                  )}
                  {wu.assigneeId && (
                    <FactRow k="认领人">
                      <AssigneeLabel assigneeId={wu.assigneeId} assigneeRoleId={wu.assigneeRoleId} className="u-text-2" />
                    </FactRow>
                  )}
                  <FactRow k="创建"><span className="wu-detail-time">{formatShortTime(wu.createdAt)}</span></FactRow>
                  {wu.claimedAt && (
                    <FactRow k="认领"><span className="wu-detail-time">{formatShortTime(wu.claimedAt)}</span></FactRow>
                  )}
                  {wu.completedAt && (
                    <FactRow k="完成"><span className="wu-detail-time">{formatShortTime(wu.completedAt)}</span></FactRow>
                  )}
                  {wu.failureType && (
                    <FactRow k="失败类型"><span className="u-err">{wu.failureType}</span></FactRow>
                  )}
                  {/* §5.4：Token 行 = 图表面板入口（mono 总耗 + 迷你预算占比条，整行含行标可点） */}
                  <TreeTokenEntry workUnitId={wu.id} />
                </div>
              </div>
            </section>

            {/* F6 证据台账：L1/L2/L3 + 可选 merge receipt（drawer 紧凑变体；自带 mc-block-label 由 CSS 隐藏） */}
            <section className="wu-detail-sec">
              <h3 className="wu-detail-sec-title">证据台账</h3>
              <div className="wu-detail-card">
                <EvidenceLedger approval={wu.approval} delivery={wu.delivery} variant="drawer" />
              </div>
            </section>

            {/* #116：依赖与验收（blockedBy 依赖清单含各自状态 + ac 验收标准；两者皆无则不渲染） */}
            {(blockedByIds.length > 0 || acList.length > 0) && (
              <section className="wu-detail-sec">
                <h3 className="wu-detail-sec-title">依赖与验收</h3>
                <div className="wu-detail-card">
                  <BlockedByList blockedBy={blockedByIds} />
                  {acList.length > 0 && (
                    <div className={blockedByIds.length > 0 ? 'mt-2' : ''}>
                      <span className="text-xs u-text-2">验收标准（{acList.length}）</span>
                      <ul className="mt-1 space-y-1 text-xs u-text-3 list-disc pl-4">
                        {acList.map((ac, i) => <li key={i}>{ac}</li>)}
                      </ul>
                    </div>
                  )}
                </div>
              </section>
            )}

            {/* #163 T8-E2 巡检机会清单（analysis.opportunities 非空数组才渲染） */}
            {opportunities && (
              <section className="wu-detail-sec">
                <h3 className="wu-detail-sec-title">巡检机会</h3>
                <div className="wu-detail-card">
                  <OpportunitiesPanel workUnitId={wu.id} opportunities={opportunities} onChanged={reloadWu} />
                </div>
              </section>
            )}

            {/* 闸门动作（E2-4：pending 确认 / in_review 通过+拒绝 → 共享 WuGateActions；#185 blocked 处置 BlockedActions 自挂）——整节按状态条件渲染 */}
            {hasGate && (
              <section className="wu-detail-sec">
                <h3 className="wu-detail-sec-title">闸门动作</h3>
                <div className="wu-detail-card">
                  <WuGateActions wu={wu} />
                  <BlockedActions wu={wu} onChanged={reloadOnGate} />
                </div>
              </section>
            )}
          </aside>

          {/* 右栏 = 过程/记录纯叙事流：执行过程 → 会话原文 → 讨论区 */}
          <div className="wu-detail-content">
            <section className="wu-detail-sec">
              <h3 className="wu-detail-sec-title">执行过程</h3>
              <div className="wu-detail-card">
                <ExecutionFlow workUnitId={wu.id} wu={wu} />
              </div>
            </section>
            {/* 会话原文/讨论区：组件自带功能头（折叠 toggle / 讨论空间标题栏），不再叠区标题（§5.5 节容器规格由组件外壳承担） */}
            <section className="wu-detail-sec">
              <TranscriptViewer workUnitId={wu.id} />
            </section>
            <section className="wu-detail-sec">
              <DiscussionPanel workUnitId={wu.id} />
            </section>
          </div>
        </div>
      )}

      {/* REQ 全链路弹窗（复用 RequirementChainPanel） */}
      {chainReqId && <RequirementChainPanel reqId={chainReqId} onClose={() => setChainReqId(null)} />}
      {/* 闸门 analysis 确认弹窗 / 拒绝弹窗：E2-4 起由 WuGateActions 内部承载（三处同款） */}
    </div>
  );
}
