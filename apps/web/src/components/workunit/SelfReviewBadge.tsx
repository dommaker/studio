import { deriveDisplayState, type WuApprovalReadModel } from '@dommaker/studio-shared/web';

/**
 * F6（决策 5）自评标记：频道内除实现者外无人可评时，评审由实现者自评兜底。
 * 两种数据源（均走 typed 公开读模型 approval 分区，不解析原始 metadata）：
 *  - 评审 WU 自身：approval.selfReview === true（ReviewDispatcher 建单时落档）
 *  - 被评审的父 WU：台账 l2.selfReview（评审回传时写入，deriveDisplayState 透出）
 * 提醒人工复核，不阻断流程（自评保流转，提醒给人看）。
 */
export function SelfReviewBadge({ wu }: { wu: { status: string; type?: string; approval?: WuApprovalReadModel } }) {
  const isSelfReview =
    (wu.type === 'review' && wu.approval?.selfReview === true) ||
    deriveDisplayState({ status: wu.status, approval: wu.approval }).evidence.selfReview;
  if (!isSelfReview) return null;
  return (
    <span
      className="text-xs px-2 py-0.5 rounded u-warn-dim u-warn shrink-0 whitespace-nowrap"
      title="本任务由实现者自评（频道内无其他可评审成员）——建议人工复核"
    >
      自评
    </span>
  );
}
