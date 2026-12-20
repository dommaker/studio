// M3 执行输出协议收紧垂直切片（parseAgentOutput → 执行段畸形计数 → recordResult 落档
// → 恢复包现场定位）：显式 ACTION 与合法裸文本不被误杀；连续畸形输出有限重试
// （默认 3，STUDIO_MALFORMED_OUTPUT_LIMIT 覆盖）后 NEED_INPUT 转人工，结构化留痕
// failureKind（wait.waitingReason='malformed-output' + execution.errorType）+ 原始
// transcript 引用（StepRecord.transcriptRefs）+ 最近 StepRecord 检查点（恢复包
// latestCheckpoint）；人工回复复活时计数清零。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FileStore } from '@dommaker/studio-shared';
import { WorkUnitService } from '../../workunit/workunit-review.js';
import { resumeWaitingWorkUnit } from '../../workunit/waiting-input.js';
import { loadRecoveryPacket } from '../../workunit/recovery.js';
import { workUnitSnapshotReader, parseSnapshotMetadata } from '../../workunit/index.js';
import { initStore } from '../../../core/store.js';
import { parseAgentOutput, malformedOutputLimit } from '../agent-loop-parsers.js';
import type { Executor } from '../executor.js';

vi.mock('../../knowledge/index', () => {
  const knowledgeService = {
    injectContext: vi.fn().mockResolvedValue({ prompt: '', injectedIds: [] }),
    recordOutcome: vi.fn().mockResolvedValue(undefined),
    extractFromExecution: vi.fn().mockResolvedValue(undefined),
    extractFromConversation: vi.fn().mockResolvedValue(undefined),
  };
  return {
    knowledgeService,
    recordStepLearning: vi.fn().mockResolvedValue(undefined),
  };
});

import { AgentLoop } from '../agent-loop.js';

const role = {
  id: 'role-output-protocol', name: 'protocol-agent', description: 'output protocol test', channels: '[]',
  status: 'active', provider: 'claude', createdAt: new Date(), updatedAt: new Date(),
};

let tmpDir: string;
let store: FileStore;
let service: WorkUnitService;
let loop: AgentLoop;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'output-protocol-'));
  store = initStore(tmpDir);
  service = new WorkUnitService(store);
});

afterEach(() => {
  loop?.stopLease();
  vi.unstubAllEnvs();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function createLoop(execute: Executor['execute']): AgentLoop {
  return new AgentLoop(role, store, {
    executor: { execute },
    instance: {
      id: 'instance-1', roleId: role.id, sessionId: null, status: 'active', currentWorkUnitId: null,
      startedAt: new Date().toISOString(), terminatedAt: null, metadata: null, lastHeartbeat: null,
    },
  });
}

function execResult(outputText: string) {
  // rawOutput 非空才会挂 transcriptRefs/追加归档（与真实 runner 输出形态一致）
  return { success: true as const, outputText, rawOutput: outputText, totalDurationMs: 1 };
}

/** 走完整一步：agentStep（解析+畸形计数）→ recordResult（落档）。 */
async function runStep(wuId: string) {
  const fresh = (await service.getById(wuId))!;
  const result = await loop.agentStep({ workUnit: fresh });
  await loop.recordResult({ workUnit: fresh }, result);
  return result;
}

describe('parseAgentOutput 输出协议分类（M3）', () => {
  it('显式 ACTION（PROGRESS/COMPLETE/NEED_INPUT/DELEGATE）→ outputProtocol=action', () => {
    expect(parseAgentOutput('做了一些\nACTION: PROGRESS:完成一步').outputProtocol).toBe('action');
    expect(parseAgentOutput('ACTION: COMPLETE:全部完成').outputProtocol).toBe('action');
    expect(parseAgentOutput('ACTION: NEED_INPUT:怎么选？').outputProtocol).toBe('action');
    expect(parseAgentOutput('ACTION: DELEGATE:@AgentB:复核').outputProtocol).toBe('action');
  });

  it('无 ACTION 的实质裸文本 → outputProtocol=default-progress（合法回落，不被误杀）', () => {
    const result = parseAgentOutput('改完了登录接口，继续处理鉴权');
    expect(result.action).toBe('progress');
    expect(result.outputProtocol).toBe('default-progress');
  });

  it('含 ACTION 意图行但无法解析 → outputProtocol=malformed（保持 progress 容差）', () => {
    const result = parseAgentOutput('思考过程\nACTION: FOO:unknown verb');
    expect(result.action).toBe('progress');
    expect(result.outputProtocol).toBe('malformed');
    // DELEGATE 形坏（scope 为空）同理
    expect(parseAgentOutput('ACTION: DELEGATE:@AgentB:').outputProtocol).toBe('malformed');
  });

  it('空白/空输出 → outputProtocol=malformed', () => {
    expect(parseAgentOutput('').outputProtocol).toBe('malformed');
    expect(parseAgentOutput('   \n  ').outputProtocol).toBe('malformed');
  });

  it('正文中的 ACTION 文本不参与协议判定：畸形不计 malformed、合法不算 action（统一行首锚定）', () => {
    const malformedInBody = parseAgentOutput('讨论格式：ACTION: FOO:示例\n继续正常推进');
    expect(malformedInBody.action).toBe('progress');
    expect(malformedInBody.outputProtocol).toBe('default-progress');
    const actionInBody = parseAgentOutput('示例：ACTION: PROGRESS:不是真的结论\n继续推进');
    expect(actionInBody.action).toBe('progress');
    expect(actionInBody.outputProtocol).toBe('default-progress');
  });

  it('合法 ACTION 与疑似 ACTION 文本同现：合法行优先，不误判 malformed', () => {
    const text = '代码示例：\nACTION: PROGRESS: not real\n真实结论\nACTION: PROGRESS:完成';
    expect(parseAgentOutput(text).outputProtocol).toBe('action');
  });
});

describe('malformedOutputLimit', () => {
  it('默认 3；STUDIO_MALFORMED_OUTPUT_LIMIT 合法正整数可覆盖；非法值回落 3', () => {
    expect(malformedOutputLimit({} as NodeJS.ProcessEnv)).toBe(3);
    expect(malformedOutputLimit({ STUDIO_MALFORMED_OUTPUT_LIMIT: '5' } as NodeJS.ProcessEnv)).toBe(5);
    expect(malformedOutputLimit({ STUDIO_MALFORMED_OUTPUT_LIMIT: '0' } as NodeJS.ProcessEnv)).toBe(3);
    expect(malformedOutputLimit({ STUDIO_MALFORMED_OUTPUT_LIMIT: 'abc' } as NodeJS.ProcessEnv)).toBe(3);
  });
});

describe('AgentLoop 畸形输出有限重试 → NEED_INPUT 转人工（M3）', () => {
  it('第 1/2 次畸形输出按默认 progress 容差并累计计数，合法裸文本复位计数', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce(execResult('ACTION: FOO:garbage'))
      .mockResolvedValueOnce(execResult('改完了第一步，继续'))
      .mockResolvedValueOnce(execResult('   '));
    loop = createLoop(execute);
    const created = await service.create({ scope: '输出协议', type: 'task', status: 'unassigned' });
    const claimed = await service.claim(created.id, 'instance-1');
    loop.ensureLease(claimed);

    const first = await runStep(claimed.id);
    expect(first.action).toBe('progress');
    expect(first.outputProtocol).toBe('malformed');
    let meta = parseSnapshotMetadata(
      (await (await workUnitSnapshotReader()).list({ id: claimed.id }))[0]);
    expect(meta.malformedOutputCount).toBe(1);
    expect((await service.getById(claimed.id))!.status).toBe('active');

    const second = await runStep(claimed.id);
    expect(second.outputProtocol).toBe('default-progress');
    meta = parseSnapshotMetadata(
      (await (await workUnitSnapshotReader()).list({ id: claimed.id }))[0]);
    expect(meta.malformedOutputCount).toBeUndefined();

    const third = await runStep(claimed.id);
    expect(third.outputProtocol).toBe('malformed');
    meta = parseSnapshotMetadata(
      (await (await workUnitSnapshotReader()).list({ id: claimed.id }))[0]);
    expect(meta.malformedOutputCount).toBe(1);
  });

  it('正文中的畸形 ACTION 不计 malformed/不累计；行首畸形 ACTION 计数', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce(execResult('讨论格式：ACTION: FOO:garbage'))
      .mockResolvedValueOnce(execResult('ACTION: FOO:garbage'));
    loop = createLoop(execute);
    const created = await service.create({ scope: '输出协议', type: 'task', status: 'unassigned' });
    const claimed = await service.claim(created.id, 'instance-1');
    loop.ensureLease(claimed);

    const first = await runStep(claimed.id);
    expect(first.action).toBe('progress');
    expect(first.outputProtocol).toBe('default-progress');
    let meta = parseSnapshotMetadata(
      (await (await workUnitSnapshotReader()).list({ id: claimed.id }))[0]);
    expect(meta.malformedOutputCount).toBeUndefined();

    const second = await runStep(claimed.id);
    expect(second.action).toBe('progress');
    expect(second.outputProtocol).toBe('malformed');
    meta = parseSnapshotMetadata(
      (await (await workUnitSnapshotReader()).list({ id: claimed.id }))[0]);
    expect(meta.malformedOutputCount).toBe(1);
  });

  it('连续 3 次畸形输出 → need_input 挂起转人工，结构化留痕 failureKind + transcript 引用', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce(execResult('ACTION: FOO:garbage'))
      .mockResolvedValueOnce(execResult('ACTION: FOO:garbage'))
      .mockResolvedValueOnce(execResult('ACTION: FOO:garbage'));
    loop = createLoop(execute);
    const created = await service.create({ scope: '输出协议', type: 'task', status: 'unassigned' });
    const claimed = await service.claim(created.id, 'instance-1');
    loop.ensureLease(claimed);

    await runStep(claimed.id);
    await runStep(claimed.id);
    const third = await runStep(claimed.id);

    expect(third.action).toBe('need_input');
    expect(third.summary).toContain('无法解析');
    expect(third.metadataUpdates?.waitingReason).toBe('malformed-output');
    expect(third.metadataUpdates?.errorType).toBe('malformed_output');
    expect(third.metadataUpdates?.malformedOutputCount).toBe(3);

    const snapshot = (await (await workUnitSnapshotReader()).list({ id: claimed.id }))[0];
    const meta = parseSnapshotMetadata(snapshot);
    expect(meta.malformedOutputCount).toBe(3);
    expect(meta.errorType).toBe('malformed_output');
    // F5 挂起事实
    expect(meta.waitingForInput).toBe(true);
    expect(meta.waitingReason).toBe('malformed-output');
    expect((await service.getById(claimed.id))!.status).toBe('blocked');

    // 本步 StepRecord 即检查点：action 已归一为 need_input，且带原始 transcript 引用
    const lastRecord = snapshot.stepRecords!.at(-1)!;
    expect(lastRecord.action).toBe('need_input');
    expect(lastRecord.transcriptRefs.length).toBeGreaterThan(0);
    expect(lastRecord.transcriptRefs[0]).toContain('#step=3');
  });

  it('STUDIO_MALFORMED_OUTPUT_LIMIT=1：首次畸形输出即转人工', async () => {
    vi.stubEnv('STUDIO_MALFORMED_OUTPUT_LIMIT', '1');
    const execute = vi.fn().mockResolvedValueOnce(execResult(''));
    loop = createLoop(execute);
    const created = await service.create({ scope: '输出协议', type: 'task', status: 'unassigned' });
    const claimed = await service.claim(created.id, 'instance-1');
    loop.ensureLease(claimed);

    const first = await runStep(claimed.id);
    expect(first.action).toBe('need_input');
    expect(first.metadataUpdates?.waitingReason).toBe('malformed-output');
  });

  it('人工回复复活：清挂起同时清零畸形计数，恢复后可再重试', async () => {
    vi.stubEnv('STUDIO_MALFORMED_OUTPUT_LIMIT', '1');
    const execute = vi.fn()
      .mockResolvedValueOnce(execResult(''))
      .mockResolvedValueOnce(execResult('ACTION: PROGRESS:恢复正常'));
    loop = createLoop(execute);
    const created = await service.create({ scope: '输出协议', type: 'task', status: 'unassigned' });
    const claimed = await service.claim(created.id, 'instance-1');
    loop.ensureLease(claimed);

    await runStep(claimed.id);
    expect((await service.getById(claimed.id))!.status).toBe('blocked');

    await resumeWaitingWorkUnit(claimed.id, '人工已检查，请继续', store);
    const resumed = (await service.getById(claimed.id))!;
    expect(resumed.status).toBe('active');
    const resumedMeta = parseSnapshotMetadata(
      (await (await workUnitSnapshotReader()).list({ id: claimed.id }))[0]);
    expect(resumedMeta.malformedOutputCount).toBeUndefined();
    expect(resumedMeta.waitingReason).toBeUndefined();

    const next = await runStep(claimed.id);
    expect(next.action).toBe('progress');
    expect(next.outputProtocol).toBe('action');
  });

  it('转人工后恢复包可定位现场：failureKind + 最近 StepRecord 检查点 + transcript 引用', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce(execResult('ACTION: PROGRESS:正常一步'))
      .mockResolvedValueOnce(execResult('ACTION: FOO:garbage'))
      .mockResolvedValueOnce(execResult('ACTION: FOO:garbage'))
      .mockResolvedValueOnce(execResult('ACTION: FOO:garbage'));
    loop = createLoop(execute);
    const created = await service.create({ scope: '输出协议', type: 'task', status: 'unassigned' });
    const claimed = await service.claim(created.id, 'instance-1');
    loop.ensureLease(claimed);

    for (let i = 0; i < 4; i++) await runStep(claimed.id);

    const snapshot = (await (await workUnitSnapshotReader()).list({ id: claimed.id }))[0];
    const packet = await loadRecoveryPacket(
      await workUnitSnapshotReader(),
      (await service.getById(claimed.id))!,
    );
    expect(packet).not.toBeNull();
    expect(packet!.failureKind).toBe('malformed-output');
    const lastRecord = snapshot.stepRecords!.at(-1)!;
    expect(packet!.latestCheckpoint).toEqual({
      stepRecordId: lastRecord.id,
      step: 4,
      transcriptRefs: lastRecord.transcriptRefs,
    });
    expect(packet!.latestCheckpoint!.transcriptRefs.length).toBeGreaterThan(0);
  });
});
