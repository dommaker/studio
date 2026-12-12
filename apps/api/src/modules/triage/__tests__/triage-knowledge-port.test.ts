/**
 * M4 T2：triage→knowledge 出口缝（triage-knowledge-port.ts）行为测试
 *
 * 覆盖（docs/plans/2026-12-public-contract-and-module-dependency-refactor.md M4 第二票）：
 * - 注册后四路委托：recordPattern / createResolution / matchResolutions / verifyResolution
 * - 未注册：warn 一次；match 返回 []；recordPattern/createResolution/verifyResolution 不抛
 * - 实现失败：全部 best-effort 吞掉，match 返回 []
 * - TriageService 装配级走查（handleAlert 真实链路）：
 *   minor 事件 resolve → recordPattern（fix 模式）+ createResolution（triage_fix 回写）
 *   ACT 阶段 → matchResolutions 命中 → act 日志带 [Resolution: …] 提示 + verifyResolution 回执
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// In-memory incident store for mock FileStore（同 triage-agent.test.ts 口径）
const incidentStore: any[] = [];

const mockFileStore = {
  appendJsonl: vi.fn((_path: string, data: any) => {
    incidentStore.push(data);
    return Promise.resolve();
  }),
  readJsonl: vi.fn(() => Promise.resolve(incidentStore)),
  getIndex: vi.fn().mockResolvedValue([]),
  readJson: vi.fn().mockResolvedValue(null),
  writeJson: vi.fn().mockResolvedValue(undefined),
};

vi.mock('fs', async () => {
  const actual = await vi.importActual('fs') as any;
  return {
    ...actual,
    promises: {
      ...actual.promises,
      writeFile: vi.fn().mockResolvedValue(undefined),
      mkdir: vi.fn().mockResolvedValue(undefined),
    },
  };
});

vi.mock('@dommaker/studio-shared', async (importOriginal) => {
  const actual = await importOriginal() as any;
  return {
    ...actual,
    FileStore: vi.fn().mockImplementation(function () { return mockFileStore; }),
  };
});

import {
  registerTriageKnowledgePort,
  triageRecordPattern,
  triageCreateResolution,
  triageMatchResolutions,
  triageVerifyResolution,
} from '../triage-knowledge-port';
import { getTriageService } from '../triage.service.js';
import { foldIncidentRows } from '../incident-store.js';
import { logger } from '@dommaker/studio-shared/node';

const makePort = (overrides: Record<string, unknown> = {}) => ({
  recordPattern: vi.fn().mockResolvedValue(undefined),
  createResolution: vi.fn().mockResolvedValue(undefined),
  matchResolutions: vi.fn().mockResolvedValue([]),
  verifyResolution: vi.fn().mockResolvedValue(undefined),
  ...overrides,
});

function findIncident(id: string): any {
  return foldIncidentRows(incidentStore).get(id) || null;
}

describe('triage-knowledge-port（M4 T2 出口缝）', () => {
  beforeEach(() => {
    incidentStore.length = 0;
    vi.clearAllMocks();
  });

  afterEach(() => {
    registerTriageKnowledgePort(null);
  });

  it('注册后四路原样委托到注入实现', async () => {
    const port = makePort({
      matchResolutions: vi.fn().mockResolvedValue([{ id: 'res-1', title: '重启服务', fix: 'systemctl restart studio' }]),
    });
    registerTriageKnowledgePort(port);

    triageRecordPattern({ type: 'fix', title: 'T', content: 'C', tags: ['triage'] });
    await triageCreateResolution({
      pattern: 'p', errorClass: 'triage_fix', layer: 'project', title: 'T', fix: 'F', tags: ['triage'],
    });
    const matched = await triageMatchResolutions({ errorMessage: 'boom' });
    await triageVerifyResolution('res-1');

    expect(port.recordPattern).toHaveBeenCalledWith({ type: 'fix', title: 'T', content: 'C', tags: ['triage'] });
    expect(port.createResolution).toHaveBeenCalledWith({
      pattern: 'p', errorClass: 'triage_fix', layer: 'project', title: 'T', fix: 'F', tags: ['triage'],
    });
    expect(port.matchResolutions).toHaveBeenCalledWith({ errorMessage: 'boom' });
    expect(matched).toEqual([{ id: 'res-1', title: '重启服务', fix: 'systemctl restart studio' }]);
    expect(port.verifyResolution).toHaveBeenCalledWith('res-1');
  });

  it('未注册：warn 一次 + match 返回 []，其余三路静默丢弃不抛', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    await expect(triageMatchResolutions({ errorMessage: 'x' })).resolves.toEqual([]);
    expect(() => triageRecordPattern({ type: 'fix', title: 'T', content: 'C', tags: [] })).not.toThrow();
    await expect(triageCreateResolution({
      pattern: 'p', errorClass: 'triage_fix', layer: 'project', title: 'T', fix: 'F', tags: [],
    })).resolves.toBeUndefined();
    await expect(triageVerifyResolution('res-9')).resolves.toBeUndefined();
    // 二次调用不再重复 warn（warn 一次语义）
    await triageMatchResolutions({ errorMessage: 'y' });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('TriageKnowledgePort 未注册'));
    warn.mockRestore();
  });

  it('实现失败：全部 best-effort 吞掉只记日志，match 返回 []', async () => {
    const port = makePort({
      recordPattern: vi.fn().mockRejectedValue(new Error('kb down')),
      createResolution: vi.fn().mockRejectedValue(new Error('kb down')),
      matchResolutions: vi.fn().mockRejectedValue(new Error('kb down')),
      verifyResolution: vi.fn().mockRejectedValue(new Error('kb down')),
    });
    registerTriageKnowledgePort(port);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    await expect(triageMatchResolutions({ errorMessage: 'x' })).resolves.toEqual([]);
    expect(() => triageRecordPattern({ type: 'fix', title: 'T', content: 'C', tags: [] })).not.toThrow();
    await triageCreateResolution({
      pattern: 'p', errorClass: 'triage_fix', layer: 'project', title: 'T', fix: 'F', tags: [],
    });
    await triageVerifyResolution('res-1');

    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('TriageService resolve 路径：recordPattern（fix 模式）+ createResolution（triage_fix 回写）', async () => {
    const port = makePort();
    registerTriageKnowledgePort(port);

    const result = await getTriageService().handleAlert({
      type: 'resource_critical',
      severity: 'warning',
      message: 'Test: disk at 90%',
    });
    expect(result.resolved).toBe(true);

    expect(port.recordPattern).toHaveBeenCalledWith(expect.objectContaining({
      type: 'fix',
      title: expect.stringContaining('[Triage Fix]'),
      content: expect.stringContaining(result.incidentId),
      tags: ['triage'],
    }));
    expect(port.createResolution).toHaveBeenCalledWith(expect.objectContaining({
      errorClass: 'triage_fix',
      layer: 'project',
      fix: expect.any(String),
      tags: ['triage', 'auto-resolved', 'L3_tool_behavior'],
    }));
  }, 30000);

  it('TriageService ACT 路径：match 命中 → act 日志带 Resolution 提示 + verifyResolution 回执', async () => {
    const port = makePort({
      matchResolutions: vi.fn().mockResolvedValue([{ id: 'res-42', title: '清 stuck 会话', fix: 'kill stuck tmux' }]),
    });
    registerTriageKnowledgePort(port);

    const result = await getTriageService().handleAlert({
      type: 'execution_stuck',
      severity: 'critical',
      message: 'Test: execution stuck 40min',
      details: { executionId: 'exec-port-1', monitorSource: 'test' },
    });

    const incident = findIncident(result.incidentId);
    expect(incident).not.toBeNull();
    const logs = typeof incident.triageLog === 'string' ? JSON.parse(incident.triageLog) : incident.triageLog;
    const act = logs.find((l: any) => l.phase === 'act');
    expect(act).toBeTruthy();
    expect(act.action).toContain('[Resolution: kill stuck tmux]');
    expect(port.matchResolutions).toHaveBeenCalledWith({ errorMessage: 'Test: execution stuck 40min' });
    expect(port.verifyResolution).toHaveBeenCalledWith('res-42');
  }, 30000);

  it('TriageService 未注册：整条处置链路照常走完（best-effort 不阻断）', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    const result = await getTriageService().handleAlert({
      type: 'resource_critical',
      severity: 'warning',
      message: 'Test: port unregistered',
    });
    expect(result.resolved).toBe(true);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  }, 30000);
});
