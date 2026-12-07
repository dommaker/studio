import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { knowledgeApi } from '../../../api/knowledge';
import type { ChannelMessage } from '../../../api/channel';
import { ReviewProposalCard } from '../ReviewProposalCard';
import { PROPOSAL_CARD_CONFIGS } from '../proposalCardConfigs';

vi.mock('../../../api/knowledge', () => ({
  knowledgeApi: {
    approveRetrievalEvalProposal: vi.fn(),
    rejectRetrievalEvalProposal: vi.fn(),
    retrievalEvalProposalStatus: vi.fn(),
  },
}));

const validCandidate = {
  id: 'retrieval-search-demo',
  kind: 'search',
  entryId: 'demo-entry',
  generatedAt: '2026-01-01T00:00:00.000Z',
  contentVersionSchema: 'knowledge-retrieval-eval-content-v1',
  contentVersionHash: 'a'.repeat(64),
  reason: 'Fictional review reason',
  query: 'fictional nebula query',
  grepPatterns: ['nebula'],
  expectedEntryIds: ['demo-entry'],
};

const message: ChannelMessage = {
  id: 'message-retrieval-demo',
  channelId: 'channel-demo',
  workUnitId: null,
  authorType: 'agent',
  agentName: 'KK',
  content: 'retrieval eval proposal',
  replyToId: null,
  meta: {
    cardType: 'knowledge_retrieval_eval_proposal',
    cardData: { proposalId: 'proposal-demo', candidates: [validCandidate] },
  },
  createdAt: '2026-01-01T00:00:00.000Z',
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(knowledgeApi.retrievalEvalProposalStatus).mockResolvedValue({ data: { data: { status: 'pending' } } } as never);
});

describe('knowledge_retrieval_eval_proposal', () => {
  it('shows review fields and dispatches aggregate approval', async () => {
    const onAction = vi.fn().mockResolvedValue(true);
    render(<ReviewProposalCard message={message} meta={message.meta} onAction={onAction} />);

    expect(screen.getByText('搜索题')).toBeTruthy();
    expect(screen.getByText('fictional nebula query')).toBeTruthy();
    expect(screen.getByText('demo-entry')).toBeTruthy();
    expect(screen.getByText(/Fictional review reason/)).toBeTruthy();
    expect(screen.getByText('a'.repeat(64))).toBeTruthy();
    fireEvent.click(screen.getByText('批准入卷'));
    await waitFor(() => expect(onAction).toHaveBeenCalledWith(message.id, 'knowledge_retrieval_eval_proposal_approve'));
  });

  it('renders malformed candidates read-only and rejects approve execution', async () => {
    const corrupt = structuredClone(message);
    corrupt.meta = {
      cardType: 'knowledge_retrieval_eval_proposal',
      cardData: { proposalId: 'proposal-demo', candidates: [{ ...validCandidate, kind: 'unknown' }] },
    };
    const onAction = vi.fn();
    render(<ReviewProposalCard message={corrupt} meta={corrupt.meta} onAction={onAction} />);

    expect(screen.getByText('候选数据损坏，不可批准')).toBeTruthy();
    expect(screen.queryByText('批准入卷')).toBeNull();
    expect(screen.queryByText('拒绝')).toBeNull();
    await expect(PROPOSAL_CARD_CONFIGS.knowledge_retrieval_eval_proposal.exec(corrupt.meta.cardData as any, 'approve')).resolves.toBe(false);
    expect(knowledgeApi.approveRetrievalEvalProposal).not.toHaveBeenCalled();
  });
});
