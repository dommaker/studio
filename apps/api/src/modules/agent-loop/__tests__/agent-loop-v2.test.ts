/**
 * AC: ac-agent-loop-rewrite
 *
 * Contract tests for new Agent Loop functions:
 * - parseAgentOutput() — ACTION protocol parsing
 * - dynamicInterval() — result-based sleep intervals
 * - resolveTarget() — priority routing (pure logic)
 * - observe() — DB query structure
 * - recordResult() — monitoring + state transitions
 * （anchor 线程锚点用例已随锚点查找收敛迁至 workunit/__tests__/wu-messenger.test.ts）
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';
import type { ChannelMessageData } from '../../channels/persistence-types.js';
import type { WorkUnitData } from '../../workunit/workunit-crud.js';

// We'll import the actual functions once implemented
// For RED phase, these imports will fail until implementation exists
let parseAgentOutput: (text: string) => {
  action: 'progress' | 'complete' | 'need_input';
  summary: string;
  options?: { label: string; description?: string; value?: string }[];
};
let dynamicInterval: (result: { action: string }) => number;
let resolveTarget: (obs: {
  myActive: WorkUnitData[];
  unassigned: WorkUnitData[];
  newReplies: ChannelMessageData[];
}) => { workUnit: WorkUnitData; newReplies?: ChannelMessageData[] } | null;

// Dynamic import to handle RED phase (module doesn't exist yet)
beforeEach(async () => {
  try {
    const mod = await import('../agent-loop-parsers.js');
    parseAgentOutput = mod.parseAgentOutput;
    dynamicInterval = mod.dynamicInterval;
    resolveTarget = mod.resolveTarget;
  } catch {
    // RED phase: module not yet implemented
    parseAgentOutput = vi.fn() as any;
    dynamicInterval = vi.fn() as any;
    resolveTarget = vi.fn() as any;
  }
});

describe('parseAgentOutput()', () => {
  test('parses ACTION: PROGRESS:summary', () => {
    const result = parseAgentOutput('some output\nACTION: PROGRESS:completed step 1');
    expect(result.action).toBe('progress');
    expect(result.summary).toBe('completed step 1');
  });

  test('parses ACTION: COMPLETE:summary', () => {
    const result = parseAgentOutput('ACTION: COMPLETE:all done');
    expect(result.action).toBe('complete');
    expect(result.summary).toBe('all done');
  });

  test('parses ACTION: NEED_INPUT:question', () => {
    const result = parseAgentOutput('ACTION: NEED_INPUT:need clarification on API design');
    expect(result.action).toBe('need_input');
    expect(result.summary).toBe('need clarification on API design');
  });

  test('falls back to progress when no ACTION pattern found', () => {
    const result = parseAgentOutput('just some text without action protocol');
    expect(result.action).toBe('progress');
    expect(result.summary).toContain('just some text');
  });

  test('handles empty input gracefully', () => {
    const result = parseAgentOutput('');
    expect(result.action).toBe('progress');
  });

  test('picks last ACTION line when multiple present', () => {
    const result = parseAgentOutput('ACTION: PROGRESS:step 1\nmore work\nACTION: COMPLETE:done');
    expect(result.action).toBe('complete');
    expect(result.summary).toBe('done');
  });

  // #279（决策 #250 D3）：NEED_INPUT 下一行可选携带 OPTIONS: JSON 选项数组
  test('parses OPTIONS line following NEED_INPUT', () => {
    const result = parseAgentOutput(
      'ACTION: NEED_INPUT:选哪个方案？\nOPTIONS: [{"label":"方案 A","description":"说明","value":"a"},{"label":"方案 B"}]',
    );
    expect(result.action).toBe('need_input');
    expect(result.summary).toBe('选哪个方案？');
    expect(result.options).toEqual([
      { label: '方案 A', description: '说明', value: 'a' },
      { label: '方案 B' },
    ]);
  });

  test('ignores broken OPTIONS JSON without affecting NEED_INPUT parsing', () => {
    const result = parseAgentOutput('ACTION: NEED_INPUT:选哪个方案？\nOPTIONS: [{bad json');
    expect(result.action).toBe('need_input');
    expect(result.summary).toBe('选哪个方案？');
    expect(result.options).toBeUndefined();
  });

  test('does not parse OPTIONS after PROGRESS', () => {
    const result = parseAgentOutput('ACTION: PROGRESS:step 1\nOPTIONS: [{"label":"x"}]');
    expect(result.action).toBe('progress');
    expect(result.summary).toBe('step 1');
    expect(result.options).toBeUndefined();
  });

  test('filters OPTIONS elements without a string label, drops non-string description/value', () => {
    const result = parseAgentOutput(
      'ACTION: NEED_INPUT:选哪个？\nOPTIONS: [{"description":"no label"},{"label":"ok","value":1},{"label":"ok2"}]',
    );
    expect(result.options).toEqual([{ label: 'ok' }, { label: 'ok2' }]);
  });
});

describe('dynamicInterval()', () => {
  test('returns 500 for progress（2026-09 收紧：唤醒可中断，空睡即白等）', () => {
    expect(dynamicInterval({ action: 'progress' })).toBe(500);
  });

  test('returns 500 for delegate', () => {
    expect(dynamicInterval({ action: 'delegate' })).toBe(500);
  });

  test('returns 3000 for complete', () => {
    expect(dynamicInterval({ action: 'complete' })).toBe(3_000);
  });

  test('returns 30000 for need_input', () => {
    expect(dynamicInterval({ action: 'need_input' })).toBe(30_000);
  });

  test('returns 15000 for unknown action', () => {
    expect(dynamicInterval({ action: 'something_else' })).toBe(15_000);
  });
});

describe('resolveTarget()', () => {
  const makeWU = (overrides: Partial<WorkUnitData>): WorkUnitData => ({
    id: 'wu-default',
    parentId: null,
    type: 'task',
    scope: 'test',
    assigneeId: 'agent-1',
    status: 'active',
    failureType: null,
    retryCount: 0,
    timeoutAt: null,
    channelId: 'ch-1',
    projectPath: null,
    metadata: null,
    claimedAt: null,
    completedAt: null,
    createdAt: new Date('2026-07-02T10:00:00Z'),
    updatedAt: new Date('2026-07-02T10:00:00Z'),
    ...overrides,
  });

  const makeMsg = (overrides: Partial<ChannelMessageData>): ChannelMessageData => ({
    id: 'msg-default',
    channelId: 'ch-1',
    authorType: 'human',
    agentName: null,
    content: 'feedback',
    replyToId: null,
    meta: '{}',
    workUnitId: 'wu-1',
    createdAt: new Date().toISOString(),
    ...overrides,
  });

  test('priority 1: returns WorkUnit with human reply (including blocked)', () => {
    const wu = makeWU({ id: 'wu-1', status: 'blocked' });
    const msg = makeMsg({ workUnitId: 'wu-1' });
    const obs = {
      myActive: [wu],
      unassigned: [],
      newReplies: [msg],
    };
    const target = resolveTarget(obs);
    expect(target).not.toBeNull();
    expect(target!.workUnit.id).toBe('wu-1');
    expect(target!.newReplies).toEqual([msg]);
  });

  test('priority 2: returns active WorkUnit when no replies', () => {
    const wu = makeWU({ id: 'wu-1', status: 'active' });
    const obs = {
      myActive: [wu],
      unassigned: [],
      newReplies: [],
    };
    const target = resolveTarget(obs);
    expect(target).not.toBeNull();
    expect(target!.workUnit.id).toBe('wu-1');
    expect(target!.newReplies).toBeUndefined();
  });

  test('priority 3: returns earliest unassigned WorkUnit when idle', () => {
    const wu1 = makeWU({ id: 'wu-1', status: 'unassigned', createdAt: new Date('2026-07-02T10:00:00Z') });
    const wu2 = makeWU({ id: 'wu-2', status: 'unassigned', createdAt: new Date('2026-07-02T11:00:00Z') });
    const obs = {
      myActive: [],
      unassigned: [wu2, wu1], // out of order, but already sorted by caller
      newReplies: [],
    };
    // resolveTarget expects pre-sorted input (observe sorts by createdAt asc)
    // But tests may pass unsorted — take first element
    const target = resolveTarget(obs);
    expect(target).not.toBeNull();
    // Takes first from the array (caller responsible for sorting)
    expect(target!.workUnit.id).toBe('wu-2');
  });

  test('returns null when no target available', () => {
    const obs = { myActive: [], unassigned: [], newReplies: [] };
    const target = resolveTarget(obs);
    expect(target).toBeNull();
  });

  test('skips blocked WorkUnits for priority 2 (only active continues)', () => {
    const blockedWu = makeWU({ id: 'wu-blocked', status: 'blocked' });
    const obs = {
      myActive: [blockedWu],
      unassigned: [],
      newReplies: [],
    };
    // blocked WU with no replies → no active WU → check unassigned → null
    const target = resolveTarget(obs);
    expect(target).toBeNull();
  });
});

