import { knowledgeApi } from '../../../api/knowledge';
import { entryRowCls, proposalExec, type ProposalCardConfig } from './shared';

interface Candidate {
  id: string;
  kind: 'search' | 'injection';
  entryId: string;
  generatedAt: string;
  contentVersionSchema: string;
  contentVersionHash: string;
  reason: string;
  expectedEntryIds: string[];
  query?: string;
  grepPatterns?: string[];
  agentType?: string;
  scope?: Record<string, unknown>;
  maxTokens?: number;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(item => typeof item === 'string' && item.length > 0);
}

function isCandidate(value: unknown): value is Candidate {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<Candidate>;
  const base = typeof candidate.id === 'string' && candidate.id.length > 0
    && typeof candidate.entryId === 'string' && candidate.entryId.length > 0
    && typeof candidate.generatedAt === 'string' && candidate.generatedAt.length > 0
    && candidate.contentVersionSchema === 'knowledge-retrieval-eval-content-v1'
    && typeof candidate.contentVersionHash === 'string' && /^[a-f0-9]{64}$/.test(candidate.contentVersionHash)
    && typeof candidate.reason === 'string' && candidate.reason.length > 0
    && isStringArray(candidate.expectedEntryIds);
  if (!base) return false;
  if (candidate.kind === 'search') {
    return typeof candidate.query === 'string' && candidate.query.length > 0 && isStringArray(candidate.grepPatterns);
  }
  if (candidate.kind === 'injection') {
    return typeof candidate.agentType === 'string' && candidate.agentType.length > 0
      && (candidate.maxTokens === undefined || Number.isInteger(candidate.maxTokens) && candidate.maxTokens > 0)
      && (candidate.scope === undefined || typeof candidate.scope === 'object' && candidate.scope !== null && !Array.isArray(candidate.scope));
  }
  return false;
}

function validCardData(cardData: Record<string, unknown> | null | undefined): cardData is {
  proposalId: string;
  candidates: Candidate[];
} {
  return typeof cardData?.proposalId === 'string' && cardData.proposalId.length > 0
    && Array.isArray(cardData.candidates) && cardData.candidates.length > 0
    && cardData.candidates.every(isCandidate);
}

const exec = proposalExec(
  'proposalId',
  knowledgeApi.approveRetrievalEvalProposal,
  knowledgeApi.rejectRetrievalEvalProposal,
);

export const retrievalEvalProposalConfig: ProposalCardConfig = {
  cardType: 'knowledge_retrieval_eval_proposal',
  kind: 'knowledge-retrieval-eval',
  approveAction: 'knowledge_retrieval_eval_proposal_approve',
  rejectAction: 'knowledge_retrieval_eval_proposal_reject',
  approvedState: 'executed',
  validateCardData: cardData => validCardData(cardData) ? null : '候选数据损坏，不可批准',
  exec: async (cardData, decision) => {
    if (decision === 'approve' && !validCardData(cardData)) return false;
    return exec(cardData, decision);
  },
  fetchReviewed: async cardData => {
    if (typeof cardData?.proposalId !== 'string' || !cardData.proposalId) return null;
    const { data } = await knowledgeApi.retrievalEvalProposalStatus(cardData.proposalId);
    const status = data?.data?.status;
    return status === 'executed' || status === 'rejected' || status === 'failed' ? status : null;
  },
  reviewedTitle: '知识检索评测候选',
  reviewLabels: {
    executed: { text: '已批准入卷', cls: 'mc-status-done' },
    rejected: { text: '已拒绝', cls: 'mc-status-error' },
    failed: { text: '入卷失败', cls: 'mc-status-error' },
  },
  pendingTitle: '知识检索评测候选 — 待确认',
  countText: cardData => `${Array.isArray(cardData?.candidates) ? cardData.candidates.length : 0} 条候选`,
  approveLabel: '批准入卷',
  rejectLabel: '拒绝',
  renderContent: cardData => {
    if (!validCardData(cardData)) return null;
    return <div>{cardData.candidates.map(candidate => (
      <div className={entryRowCls} key={candidate.id}>
        <div className="font-semibold">{candidate.kind === 'search' ? '搜索题' : '注入题'}</div>
        {candidate.kind === 'search' ? <>
          <div>{candidate.query}</div>
          <div className="mc-card-dim">Grep：{candidate.grepPatterns?.join(' / ')}</div>
        </> : <>
          <div>Agent：{candidate.agentType}</div>
          <div className="mc-card-dim">Scope：{JSON.stringify(candidate.scope ?? {})}；maxTokens：{candidate.maxTokens ?? '默认'}</div>
        </>}
        <div>预期条目：{candidate.expectedEntryIds.map(id => <code key={id}>{id}</code>)}</div>
        <div className="mc-card-dim">推荐理由：{candidate.reason}</div>
        <div className="mc-card-dim">内容版本：<code>{candidate.contentVersionHash}</code></div>
      </div>
    ))}</div>;
  },
};
