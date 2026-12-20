// REQ 全链路面板（vision §5.3）— #412 起链路读 requirementChainStore
// （同 chain 与右栏/抽屉/项目页共享单份缓存；workunit.status_changed 就地更新，重开弹窗 TTL 内零重拉）
import { useEffect } from 'react';
import { deriveDisplayState, WU_STATUS_LABELS, WU_STATUS_COLORS } from '@dommaker/studio-shared/web';
import { Modal } from '../ui/Modal';
import { SkeletonText } from '../ui';
import { useRequirementChainStore } from '../../stores/requirementChainStore';
import { formatFullTime } from '../../utils/datetime';
import { AssigneeLabel } from '../workunit/AssigneeLabel';

/** REQ 状态词表唯一出口（批次 D-2 项5 起 PMOPage 需求 tab 同源消费） */
export const REQ_STATUS_LABELS: Record<string, string> = {
  open: '未开始',
  'in-progress': '进行中',
  done: '已完成',
  archived: '已归档',
};

interface Props {
  reqId: string | null;
  onClose: () => void;
}

export function RequirementChainPanel({ reqId, onClose }: Props) {
  // #412：selector 按 reqId 取数，切换弹窗对象即换键（旧链路不残留，无需渲染期重置）
  const chain = useRequirementChainStore((s) => (reqId ? s.chains[reqId] : undefined));
  const error = useRequirementChainStore((s) => (reqId ? s.errors[reqId] : undefined));

  useEffect(() => {
    if (!reqId) return;
    const release = useRequirementChainStore.getState().subscribeChain(reqId);
    void useRequirementChainStore.getState().ensureChain(reqId);
    return release;
  }, [reqId]);

  if (!reqId) return null;

  const req = chain?.requirement;

  return (
    <Modal open onClose={onClose} title={`需求全链路 · ${reqId}`}>
      {error && <div className="text-sm u-err">加载失败: {error}</div>}
      {!chain && !error && <SkeletonText lines={3} className="space-y-2" />}
      {chain && req && (
        <div className="space-y-4">
          {/* Requirement 信息 */}
          <div>
            <div className="flex items-center gap-2">
              <span className="font-medium u-text">{req.title}</span>
              <span className="text-xs px-2 py-0.5 rounded u-accent-dim u-accent">
                {REQ_STATUS_LABELS[req.status] ?? req.status}
              </span>
            </div>
            <div className="text-xs u-text-3 mt-1">
              <span className="font-mono">{req.id}</span> · 创建于 <span className="font-mono">{formatFullTime(req.createdAt)}</span> · 来源 {req.createdBy}
            </div>
            {req.description && <p className="text-sm u-text-2 mt-2">{req.description}</p>}
            {req.docs && req.docs.length > 0 && (
              <div className="mt-2">
                <div className="text-xs u-text-3 mb-1">关联文档</div>
                <ul className="text-xs u-accent space-y-0.5">
                  {req.docs.map(d => <li key={d} className="truncate">{d}</li>)}
                </ul>
              </div>
            )}
          </div>

          {/* 任务列表 */}
          <div>
            <div className="text-xs u-text-3 mb-2">任务（{chain.workunits.length}）</div>
            {chain.workunits.length === 0 ? (
              <div className="text-sm u-text-3">暂无关联任务</div>
            ) : (
              <ul className="space-y-1.5">
                {chain.workunits.map(wu => {
                  // F6-b：徽章走派生列（唯一口径）；M2 起 typed approval/delivery 读模型，不解析 metadata
                  const column = deriveDisplayState({ status: wu.status, approval: wu.approval, delivery: wu.delivery }).column;
                  return (
                  <li key={wu.id} className="flex items-center gap-2 text-sm">
                    <span className={`text-xs px-2 py-0.5 rounded flex-shrink-0 ${WU_STATUS_COLORS[column] ?? 'u-surface-2 u-text-3'}`}>
                      {WU_STATUS_LABELS[column] ?? column}
                    </span>
                    <span className="truncate u-text">{wu.title}</span>
                    {wu.assigneeId && (
                      <AssigneeLabel assigneeId={wu.assigneeId} assigneeRoleId={wu.assigneeRoleId} className="text-xs u-text-3 flex-shrink-0" />
                    )}
                  </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}
