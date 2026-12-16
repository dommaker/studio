import { describe, expect, it } from 'vitest';
import type { AssignmentRecord, WorkUnitSnapshot } from '../persistence-types.js';
import {
  LEGACY_ATTEMPT_HOT_KEYS,
  currentSessionMeta,
  currentWorktree,
  extractAttemptHotPatch,
  getCurrentAttempt,
  updateCurrentAttempt,
} from '../current-attempt.js';

const NOW = '2026-12-11T00:00:00.000Z';

function assignment(id: string, attempt: number, patch: Partial<AssignmentRecord> = {}): AssignmentRecord {
  return {
    id,
    workUnitId: 'wu-1',
    attempt,
    previousAssignmentId: null,
    status: 'running',
    reason: 'retry',
    createdAt: NOW,
    updatedAt: NOW,
    ...patch,
  };
}

function snapshot(
  assignments: AssignmentRecord[],
  currentAssignmentId: string | null,
  metadata: Record<string, unknown> | null = null,
): WorkUnitSnapshot {
  return {
    id: 'wu-1', parentId: null, type: 'task', scope: 'attempt 正本', assigneeId: null, status: 'active',
    failureType: null, retryCount: 0, timeoutAt: null, channelId: null, projectPath: null,
    metadata: metadata ? JSON.stringify(metadata) : null,
    createdAt: NOW, updatedAt: NOW, claimedAt: null, completedAt: null,
    assignments,
    currentAssignmentId: currentAssignmentId ?? undefined,
  };
}

describe('M5-2 current Attempt 热数据访问器', () => {
  it.each([null, '', 'missing'])('currentAssignmentId=%s 时 fail-closed，不猜最后一个 Attempt', currentId => {
    const s = snapshot([assignment('a-1', 1, { sessionId: 'sess-1', worktreePath: '/wt-1' })], currentId as string | null);
    expect(getCurrentAttempt(s)).toBeNull();
    expect(currentSessionMeta(s).sessionId).toBeUndefined();
    expect(currentWorktree(s).worktreePath).toBeUndefined();
  });

  it('新 Attempt 覆盖旧 Attempt：访问器只返回当前 Attempt，旧 Attempt 的迟到写被 fence', () => {
    const s = snapshot([
      assignment('a-1', 1, { sessionId: 'sess-old', cliSessionId: 'cli-old', worktreePath: '/old/wt', worktreeBranch: 'old' }),
      assignment('a-2', 2, { sessionId: 'sess-new', cliSessionId: 'cli-new', worktreePath: '/new/wt', worktreeBranch: 'new' }),
    ], 'a-2');
    expect(getCurrentAttempt(s)?.id).toBe('a-2');
    expect(currentSessionMeta(s)).toMatchObject({ sessionId: 'sess-new', cliSessionId: 'cli-new' });
    expect(currentWorktree(s)).toMatchObject({ worktreePath: '/new/wt', worktreeBranch: 'new' });

    const stale = updateCurrentAttempt(s, 'a-1', { sessionId: 'late-write', worktreePath: '/late/wt' });
    expect(stale).toBeNull();
    expect(currentSessionMeta(s).sessionId).toBe('sess-new');
    expect(currentWorktree(s).worktreePath).toBe('/new/wt');
  });

  it('updateCurrentAttempt 只改当前 Attempt 的热字段，其他 Assignment 保持原引用', () => {
    const first = assignment('a-1', 1, { sessionId: 'sess-old' });
    const current = assignment('a-2', 2, { sessionId: 'sess-new' });
    const s = snapshot([first, current], 'a-2');
    const next = updateCurrentAttempt(s, 'a-2', {
      sessionId: 'sess-next', worktreePath: '/next/wt', worktreeBaseBranch: 'main', worktreeBaseRepo: '/repo',
    });
    expect(next).not.toBeNull();
    expect(next!.assignments![0]).toBe(first);
    expect(getCurrentAttempt(next!)).toMatchObject({
      sessionId: 'sess-next', worktreePath: '/next/wt', worktreeBaseBranch: 'main', worktreeBaseRepo: '/repo',
    });
    expect(s.assignments![1].sessionId).toBe('sess-new');
  });

  it('旧快照无 Assignments 时访问器只读回退 legacy execution/metadata', () => {
    const legacy = {
      ...snapshot([], null, { sessionId: 'meta-session', worktreeBranch: 'meta-branch' }),
      execution: { stepCount: 2, sessionId: 'exec-session', worktreePath: '/exec/wt' },
    };
    expect(currentSessionMeta(legacy).sessionId).toBe('exec-session');
    expect(currentWorktree(legacy)).toEqual({ worktreePath: '/exec/wt', worktreeBranch: 'meta-branch' });

    const metaOnly = snapshot([], null, { cliSessionId: 'cli-meta', worktreeBaseBranch: 'main', worktreeBaseRepo: '/repo' });
    expect(currentSessionMeta(metaOnly).cliSessionId).toBe('cli-meta');
    expect(currentWorktree(metaOnly)).toEqual({ worktreeBaseBranch: 'main', worktreeBaseRepo: '/repo' });
  });

  it('extractAttemptHotPatch 把 6 个旧热键转成 Assignment patch，其余字段留给 metadata', () => {
    const { assignmentPatch, rest } = extractAttemptHotPatch({
      sessionId: 'sess-1', worktreePath: '/wt', worktreeBaseRepo: '/repo', stepCount: 3, progressLog: [],
    });
    expect(assignmentPatch).toEqual({ sessionId: 'sess-1', worktreePath: '/wt', worktreeBaseRepo: '/repo' });
    expect(rest).toEqual({ stepCount: 3, progressLog: [] });
    expect([...LEGACY_ATTEMPT_HOT_KEYS]).toHaveLength(6);
  });
});
