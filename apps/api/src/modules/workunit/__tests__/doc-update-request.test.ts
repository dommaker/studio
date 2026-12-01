import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { FileStore } from '@dommaker/studio-shared';
import { getChannelConfigStore, getChannelMessageStore, getWorkUnitStore, initStore } from '../../../core/store.js';
import { WorkUnitService } from '../index.js';
import { requestDocUpdate, type DocUpdateFinding } from '../doc-update-request.js';

let tmpDir: string;
let fileStore: FileStore;
let workUnits: WorkUnitService;
let channelId: string;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-update-request-'));
  fileStore = initStore(tmpDir);
  workUnits = new WorkUnitService(fileStore);
  channelId = 'ch-docs';
  const now = new Date().toISOString();
  await getChannelConfigStore().create({
    id: channelId, name: '#docs', type: 'rnd', defaultPath: null,
    discordChannelId: null, discordWebhookUrl: null, members: '[]',
    createdAt: now, updatedAt: now,
  });
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function finding(overrides: Partial<DocUpdateFinding> = {}): DocUpdateFinding {
  return {
    repository: '/repo/studio',
    directory: 'apps/api/src/modules/triggers',
    problem: '触发器公共出口已变化',
    channelId,
    mode: 'update',
    documents: [{
      path: 'apps/api/src/modules/triggers/CONTEXT.md',
      currentClaim: '公共出口只有调度器',
      codeActual: '公共出口还包含文档申请服务',
      evidence: ['apps/api/src/modules/triggers/index.ts', '#767'],
    }],
    exclusions: ['不修改其他模块文档', '不调整 required_dirs'],
    ...overrides,
  };
}

describe('requestDocUpdate', () => {
  it('创建不可认领 pending 单，并在频道逐项说明原因、证据和准确范围', async () => {
    const result = await requestDocUpdate(finding(), fileStore);

    expect(result.outcome).toBe('created');
    const wu = await workUnits.getById(result.workUnitId!);
    expect(wu).not.toBeNull();
    expect(wu!.status).toBe('pending');
    await expect(workUnits.claim(wu!.id, 'instance-1')).rejects.toThrow();

    const metadata = JSON.parse(wu!.metadata!);
    expect(metadata.docUpdateRequest).toEqual(expect.objectContaining({
      repository: '/repo/studio',
      directory: 'apps/api/src/modules/triggers',
      mode: 'update',
      documents: finding().documents,
      exclusions: finding().exclusions,
    }));
    expect(metadata.workspaceRoot).toBe('/repo/studio');
    expect(metadata.ac).toEqual(expect.arrayContaining([expect.stringContaining('只能修改')]));

    const messages = await getChannelMessageStore().queryMessages(channelId, { workUnitId: wu!.id });
    expect(messages).toHaveLength(1);
    const content = messages[0].content;
    expect(content).toContain('文档更新申请');
    expect(content).toContain('apps/api/src/modules/triggers/CONTEXT.md');
    expect(content).toContain('文档当前说法：公共出口只有调度器');
    expect(content).toContain('代码实际情况：公共出口还包含文档申请服务');
    expect(content).toContain('证据：apps/api/src/modules/triggers/index.ts；#767');
    expect(content).toContain('本次不包含');
    expect(content).toContain('不修改其他模块文档');
    expect(content).toContain('不调整 required_dirs');
    expect(content).toContain('批准后才会开放认领');
  });

  it('缺少具体原因或证据时不建单、不发消息', async () => {
    const input = finding();
    input.documents[0].evidence = [];
    const result = await requestDocUpdate(input, fileStore);

    expect(result).toEqual({ outcome: 'invalid', errors: ['文档 1缺少可核对证据'] });
    expect(await getWorkUnitStore().getIndex()).toHaveLength(0);
    expect(await getChannelMessageStore().queryMessages(channelId)).toHaveLength(0);
  });

  it('弱信号只申请复核，不断言必须修改', async () => {
    const input = finding({
      mode: 'review',
      problem: 'CONTEXT 工单号密度偏高，需要人工判断是否仍有价值',
    });
    const result = await requestDocUpdate(input, fileStore);

    expect(result.outcome).toBe('created');
    const wu = await workUnits.getById(result.workUnitId!);
    expect(wu!.type).toBe('analysis');
    expect(JSON.parse(wu!.metadata!).ac).toEqual(expect.arrayContaining([expect.stringContaining('只能复核')]));
    const messages = await getChannelMessageStore().queryMessages(channelId, { workUnitId: result.workUnitId! });
    expect(messages[0].content).toContain('文档复核申请');
    expect(messages[0].content).not.toContain('文档更新申请');
  });

  it('同仓库、目录和问题的在途单去重；批准后也不重复发消息', async () => {
    const first = await requestDocUpdate(finding(), fileStore);
    const second = await requestDocUpdate(finding(), fileStore);
    expect(second).toEqual({ outcome: 'duplicate', workUnitId: first.workUnitId! });

    await workUnits.transitionStatus(first.workUnitId!, 'unassigned');
    const third = await requestDocUpdate(finding(), fileStore);
    expect(third).toEqual({ outcome: 'duplicate', workUnitId: first.workUnitId! });
    expect(await getWorkUnitStore().getIndex()).toHaveLength(1);
    expect(await getChannelMessageStore().queryMessages(channelId)).toHaveLength(1);
  });

  it('文档更新完成后的同指纹复检不重复建单', async () => {
    const first = await requestDocUpdate(finding(), fileStore);
    await workUnits.transitionStatus(first.workUnitId!, 'unassigned');
    await workUnits.claim(first.workUnitId!, 'instance-1');
    await workUnits.transitionStatus(first.workUnitId!, 'in_review');
    await workUnits.reviewPassed(first.workUnitId!);
    expect((await workUnits.getById(first.workUnitId!))!.status).toBe('done');

    expect(await requestDocUpdate(finding(), fileStore)).toEqual({
      outcome: 'duplicate', workUnitId: first.workUnitId!,
    });
    expect(await getWorkUnitStore().getIndex()).toHaveLength(1);
    expect(await getChannelMessageStore().queryMessages(channelId)).toHaveLength(1);
  });

  it('拒绝后的同指纹复检不重建；证据变化才允许新申请', async () => {
    const first = await requestDocUpdate(finding(), fileStore);
    await workUnits.transitionStatus(first.workUnitId!, 'closed');
    await expect(workUnits.claim(first.workUnitId!, 'instance-1')).rejects.toThrow();
    expect(await requestDocUpdate(finding(), fileStore)).toEqual({
      outcome: 'duplicate', workUnitId: first.workUnitId!,
    });

    const changed = finding();
    changed.documents[0].codeActual = '代码实际情况已有新的提交证据';
    changed.documents[0].evidence.push('commit:abc123');
    const next = await requestDocUpdate(changed, fileStore);
    expect(next.outcome).toBe('created');
    expect(next.workUnitId).not.toBe(first.workUnitId);
    expect(await getWorkUnitStore().getIndex()).toHaveLength(2);
  });
});
