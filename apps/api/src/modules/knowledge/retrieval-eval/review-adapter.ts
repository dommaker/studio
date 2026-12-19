import type { FileStore } from '@dommaker/studio-shared';
import type { KnowledgeStore } from '@dommaker/harness';
import { studioPath } from '@dommaker/studio-shared/studio-dir';
import {
  createJsonlReviewAdapter,
  getReviewProposalAdapter,
  type ApproveOutcome,
  type ReviewProposalAdapter,
  type ReviewProposalBase,
  type ReviewProposalRecord,
} from '../../review-proposal/index.js';
import { sharedStore } from '../knowledge-singletons.js';
import {
  parseRetrievalEvalCandidates,
  type RetrievalEvalCandidate,
} from './candidates.js';
import {
  mergeApprovedRetrievalEvalCandidates,
  RetrievalEvalCaseConflictError,
  StaleRetrievalEvalCandidateError,
} from './case-store.js';

export const RETRIEVAL_EVAL_REVIEW_KIND = 'knowledge-retrieval-eval';
export const RETRIEVAL_EVAL_CARD_TYPE = 'knowledge_retrieval_eval_proposal';

export interface RetrievalEvalReviewProposal extends ReviewProposalBase {
  candidates: RetrievalEvalCandidate[];
}

export interface RetrievalEvalReviewAdapterDeps {
  fileStore?: FileStore;
  dataDir?: string;
  store?: KnowledgeStore;
}

function renderCardContent(proposal: RetrievalEvalReviewProposal): {
  content: string;
  cardData: Record<string, unknown>;
} {
  const content = [
    '## 知识检索评测候选 — 待人工审核',
    '',
    ...proposal.candidates.map((candidate, index) =>
      `${index + 1}. ${candidate.kind === 'search' ? '搜索' : '注入'}：${candidate.entryId}（版本 ${candidate.contentVersionHash.slice(0, 12)}）`),
    '',
    '批准后仅加入正式检索考卷；不会修改知识条目成熟度。',
  ].join('\n');
  return { content, cardData: { proposalId: proposal.id, candidates: proposal.candidates } };
}

async function approve(
  proposal: ReviewProposalRecord<RetrievalEvalReviewProposal>,
  fileStore: FileStore,
  dataDir: string,
  store: KnowledgeStore,
): Promise<ApproveOutcome> {
  let candidates: RetrievalEvalCandidate[];
  try {
    candidates = parseRetrievalEvalCandidates(proposal.candidates);
  } catch (error) {
    return { status: 'failed', error: error instanceof Error ? error.message : String(error) };
  }
  try {
    const result = await mergeApprovedRetrievalEvalCandidates({ fileStore, dataDir, store, candidates });
    return { status: 'executed', data: result };
  } catch (error) {
    if (error instanceof StaleRetrievalEvalCandidateError || error instanceof RetrievalEvalCaseConflictError) {
      return { status: 'failed', error: error.message };
    }
    return { status: 'aborted', error: error instanceof Error ? error.message : String(error) };
  }
}

function createKit(store: KnowledgeStore, dataDir: string) {
  return createJsonlReviewAdapter<RetrievalEvalReviewProposal>({
    kind: RETRIEVAL_EVAL_REVIEW_KIND,
    cardType: RETRIEVAL_EVAL_CARD_TYPE,
    storeNamespace: 'proposals',
    renderCardContent,
    onApprove: (proposal, ctx) => approve(proposal, ctx.fileStore, dataDir, store),
  });
}

/** 显式装配；自定义 dataDir/store 同时被审批闭包继承，避免测试或本地根目录漂移。 */
export function registerRetrievalEvalReviewAdapter(
  deps: RetrievalEvalReviewAdapterDeps = {},
): ReviewProposalAdapter<RetrievalEvalReviewProposal> {
  const dataDir = deps.dataDir ?? studioPath('retrieval-evals');
  return createKit(deps.store ?? sharedStore, dataDir).register({
    fileStore: deps.fileStore,
    dataDir,
  });
}

export function getRetrievalEvalReviewAdapter(): ReviewProposalAdapter<RetrievalEvalReviewProposal> {
  return getReviewProposalAdapter<RetrievalEvalReviewProposal>(RETRIEVAL_EVAL_REVIEW_KIND)
    ?? registerRetrievalEvalReviewAdapter();
}

export async function submitRetrievalEvalProposal(
  input: RetrievalEvalCandidate[],
  deps?: RetrievalEvalReviewAdapterDeps,
): Promise<{ proposalId: string; posted: boolean }> {
  if (input.length === 0) return { proposalId: '', posted: false };
  const candidates = parseRetrievalEvalCandidates(input);
  if (deps) {
    const dataDir = deps.dataDir ?? studioPath('retrieval-evals');
    return createKit(deps.store ?? sharedStore, dataDir).submit(
      { candidates },
      { fileStore: deps.fileStore, dataDir },
    );
  }
  const adapter = getRetrievalEvalReviewAdapter();
  return createKit(sharedStore, adapter.dataDir).submit({ candidates });
}
