import type {
  MandateRecord,
  StepAcProgress,
  StepRecord,
  StepVerificationRecord,
  WorkUnitSnapshot,
} from './persistence-types.js';
import type { WorkUnitSnapshotReader } from './workunit-read-ports.js';
import { withDirectoryCapability } from '@dommaker/studio-shared/node';
import { execTrustedAgentGitAsync } from '../../core/exec-async.js';
import { verificationFromMetadata, type WorkUnitData } from './workunit-crud.js';
import { parseSnapshotMetadata } from './run-partitions.js';
import { currentWorktree } from './current-attempt.js';
import { consumeTranscript, parseTranscriptStepRef, reconcileTranscriptAssignments, transcriptStepRef } from '../transcripts/index.js';

export interface RecoveryRepositoryState {
  root: string;
  branch: string | null;
  commit: string | null;
  /** null = 本次无法读取，绝不能把旧摘要当作干净或 dirty 现状。 */
  dirty: boolean | null;
  readAt: string;
}

export interface RecoveryPacket {
  workUnitId: string;
  assignmentId: string | null;
  mandate: MandateRecord | null;
  acceptanceCriteria: StepAcProgress[];
  confirmedDecisions: string[];
  repository: RecoveryRepositoryState | null;
  unfinishedItems: string[];
  recentVerification: StepVerificationRecord | null;
  openQuestions: string[];
  transcriptRefs: string[];
  steps: StepRecord[];
  /** M3：转人工失败分类（wait.waitingReason；无结构化分类时为 null）。 */
  failureKind: string | null;
  /** M3：最近 StepRecord 检查点——StepRecord id + 步号 + 原始 transcript 引用，
   *  与 transcriptRefs 同一 committed 过滤口径，转人工现场定位入口。 */
  latestCheckpoint: { stepRecordId: string; step: number; transcriptRefs: string[] } | null;
}

/** 恢复时重新读取真实仓库；任何 Git 故障都保留 unknown/null。 */
export async function readRecoveryRepository(root: string): Promise<RecoveryRepositoryState> {
  const readAt = new Date().toISOString();
  try {
    return await withDirectoryCapability(root, async cwd => {
      try {
        const [branch, commit, status] = await Promise.all([
          execTrustedAgentGitAsync(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, timeout: 5000 }),
          execTrustedAgentGitAsync(['rev-parse', 'HEAD'], { cwd, timeout: 5000 }),
          execTrustedAgentGitAsync(['status', '--porcelain'], { cwd, timeout: 5000 }),
        ]);
        return {
          root,
          branch: branch.trim() || null,
          commit: commit.trim() || null,
          dirty: status.trim().length > 0,
          readAt,
        };
      } catch {
        return { root, branch: null, commit: null, dirty: null, readAt };
      }
    });
  } catch {
    return { root, branch: null, commit: null, dirty: null, readAt };
  }
}

const BLOCK_REASON_KIND = /^([a-z][a-z0-9-]*)(?:\s+x\d+)?\s*:/i;

/**
 * M3：转人工失败分类（结构化）。优先 wait.waitingReason（挂起类失败，如 malformed-output），
 * 否则取持久化 wait.blockReason 的类型前缀（stuck / verify-failed xN / merge-conflict 等，
 * 剥离 xN 计数），再回退 execution.errorType / snapshot.failureType；均无则 null。
 */
function failureKindOf(snapshot: WorkUnitSnapshot, metadata: ReturnType<typeof parseSnapshotMetadata>): string | null {
  if (metadata.waitingForInput && typeof metadata.waitingReason === 'string' && metadata.waitingReason.trim()) {
    return metadata.waitingReason.trim();
  }
  const blockReason = typeof metadata.blockReason === 'string' ? metadata.blockReason.trim() : '';
  const prefix = blockReason.match(BLOCK_REASON_KIND);
  if (prefix) return prefix[1].toLowerCase();
  if (typeof metadata.errorType === 'string' && metadata.errorType.trim()) return metadata.errorType.trim();
  if (typeof snapshot.failureType === 'string' && snapshot.failureType.trim()) return snapshot.failureType.trim();
  return null;
}

/** 只从 typed StepRecord 与当前快照派生，不消费 sessionSummary/progressLog。 */
export function createRecoveryPacket(
  snapshot: WorkUnitSnapshot,
  repository: RecoveryRepositoryState | null,
): RecoveryPacket {
  const metadata = parseSnapshotMetadata(snapshot);
  const steps = snapshot.stepRecords ?? [];
  const latestAc = new Map<string, StepAcProgress>();
  for (const step of steps) {
    for (const progress of step.acProgress ?? []) latestAc.set(progress.ac, progress);
  }
  const acNames = [...(metadata.ac ?? [])];
  for (const ac of latestAc.keys()) if (!acNames.includes(ac)) acNames.push(ac);
  const acceptanceCriteria = acNames.map(ac => latestAc.get(ac) ?? { ac, status: 'pending' as const });

  const confirmedDecisions = unique(steps.flatMap(step => step.decisions ?? []));
  const latestNextStep = [...steps].reverse().find(step => step.nextStep?.trim())?.nextStep?.trim();
  const unfinishedItems = unique([
    ...acceptanceCriteria.filter(item => item.status !== 'completed').map(item => item.ac),
    ...(latestNextStep ? [latestNextStep] : []),
  ]);

  const recentVerification = [...steps].reverse().find(step => step.verification)?.verification
    ?? verificationFromMetadata(metadata);

  const openQuestions = metadata.waitingForInput && metadata.waitingQuestion?.trim()
    ? [metadata.waitingQuestion.trim()]
    : [];

  const latestStep = steps.length > 0 ? steps[steps.length - 1] : null;

  return {
    workUnitId: snapshot.id,
    assignmentId: snapshot.currentAssignmentId ?? null,
    mandate: snapshot.mandate ?? null,
    acceptanceCriteria,
    confirmedDecisions,
    repository,
    unfinishedItems,
    recentVerification,
    openQuestions,
    transcriptRefs: unique(steps.flatMap(step => step.transcriptRefs ?? [])),
    steps,
    failureKind: failureKindOf(snapshot, metadata),
    latestCheckpoint: latestStep
      ? { stepRecordId: latestStep.id, step: latestStep.step, transcriptRefs: latestStep.transcriptRefs ?? [] }
      : null,
  };
}

/** 新会话恢复入口：重读当前 WU 快照和实时 Git，不信任调用方持有的旧摘要。 */
export async function loadRecoveryPacket(
  reader: WorkUnitSnapshotReader,
  wu: WorkUnitData,
): Promise<RecoveryPacket | null> {
  const snapshot = (await reader.list({ id: wu.id }))[0];
  if (!snapshot) return null;
  const metadata = parseSnapshotMetadata(snapshot);
  const worktree = currentWorktree(snapshot);
  const root = worktree.worktreePath
    ?? metadata.workspaceRoot
    ?? snapshot.projectPath;
  const repository = root ? await readRecoveryRepository(root) : null;
  await reconcileTranscriptAssignments(snapshot);
  const result = await consumeTranscript(snapshot.id, 'recovery', async entries => {
    const committedRefs = new Set(entries.map(entry => transcriptStepRef(snapshot.id, entry.step)));
    const packet = createRecoveryPacket(snapshot, repository);
    // 外部引用原样保留；本归档的引用必须能定位到 committed step/terminal。
    packet.transcriptRefs = packet.transcriptRefs.filter(ref =>
      parseTranscriptStepRef(snapshot.id, ref) === null || committedRefs.has(ref));
    if (packet.latestCheckpoint) {
      packet.latestCheckpoint = {
        ...packet.latestCheckpoint,
        transcriptRefs: packet.latestCheckpoint.transcriptRefs.filter(ref =>
          parseTranscriptStepRef(snapshot.id, ref) === null || committedRefs.has(ref)),
      };
    }
    return packet;
  }, { replay: true });
  return result.value;
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(value => value.trim().length > 0))];
}
