/**
 * REQ 绑定测试（vision §5.3）— @mention 派发 / convert-to-task
 *
 * 覆盖：
 * - @mention 派发自动创建需求（REQ-XXXX，in-progress，channelId 落档，标题取消息）
 * - #REQ-XXXX token 解析（大小写不敏感）+ 存在性校验
 * - 绑定优先级：显式 reqId > #REQ-XXXX token > 自动新建
 * - best-effort：需求创建失败不阻断 WorkUnit 创建（log + 不带 reqId 继续）
 * - convert-to-task 同样绑定（token / 自动新建）
 * - parseReqToken / normalizeReqId 纯函数
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { FileStore } from '@dommaker/studio-shared';
import { routeMessage } from '../../channels/message-routing.js';
import { getChannelMessageService } from '../../channels/channel-message.service.js';
import { ConvertToTaskService } from '../../channels/convert-to-task.service.js';
import { workUnitSnapshotReader } from '../../workunit/index.js';
import { RequirementService, type RequirementWithProject } from '../requirement.service.js';
import { deriveChannelReqPmo } from '../channel-req-pmo.js';
import { parseReqToken, normalizeReqId, resolveReqIdForDispatch } from '../req-binding.js';
import { getChannelConfigStore, getChannelMessageStore, getRequirementStore, initStore, resetStoreForTesting } from '../../../core/store.js';
import type { RequirementData } from '../persistence-types.js';

let tmpDir: string;
let fileStore: FileStore;
let reqService: RequirementService;
const channelId = 'req-binding-ch';

async function findWuByMessage(workUnitId: string | null | undefined) {
  const snapshots = await (await workUnitSnapshotReader()).list();
  return snapshots.find(s => s.id === workUnitId) ?? null;
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'req-binding-test-'));
  fileStore = initStore(tmpDir);
  // 中性化 PMO 依赖（默认实现绑模块级 projectService，读 #219 隔离根 projects/——与本文件 tmpDir store 不同源）
  reqService = new RequirementService(fileStore, {
    getProjectByAlias: async () => null,
    findChoreProject: async () => null,
    listAliasProjects: async () => [],
    getProjectByPmoNumber: async () => null,
  });
  await getChannelConfigStore().create({
    id: channelId, name: '#req-binding', type: 'rnd',
     defaultPath: null,
    discordChannelId: null, discordWebhookUrl: null, members: '[]',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  getChannelMessageService().setFileStore(fileStore, getChannelConfigStore(), getChannelMessageStore());
  // B3a：线程回复触发归属解析时会查 project-discovery —— 指向空 tmp 目录保持隔离
  process.env.STUDIO_PROJECTS_ROOT = tmpDir;
});

afterEach(() => {
  delete process.env.STUDIO_PROJECTS_ROOT;
  resetStoreForTesting();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('parseReqToken / normalizeReqId', () => {
  it('parses #REQ-XXXX token case-insensitively and normalizes padding', () => {
    expect(parseReqToken('做这个 #REQ-0042 谢谢')).toBe('REQ-0042');
    expect(parseReqToken('做这个 #req-7')).toBe('REQ-0007');
    expect(parseReqToken('#Req-123')).toBe('REQ-0123');
    expect(parseReqToken('没有 token')).toBeNull();
    expect(parseReqToken('#REQUEST-1 不算')).toBeNull();
  });

  it('normalizeReqId accepts REQ-42 / req-0042, rejects garbage', () => {
    expect(normalizeReqId('REQ-42')).toBe('REQ-0042');
    expect(normalizeReqId('req-0042')).toBe('REQ-0042');
    expect(normalizeReqId(' REQ-9 ')).toBe('REQ-0009');
    expect(normalizeReqId('REQ-0')).toBeNull();
    expect(normalizeReqId('hello')).toBeNull();
  });
});

describe('@mention 派发 → REQ 自动绑定（vision §5.3）', () => {
  it('auto-creates a requirement on first @mention dispatch', async () => {
    const result = await routeMessage(channelId, '@Agent 实现登录功能', undefined, { fs: fileStore });

    const wu = await findWuByMessage(result.workUnitId);
    expect(wu).not.toBeNull();
    expect(wu!.reqId).toBe('REQ-0001');

    const req = await reqService.get('REQ-0001');
    expect(req).not.toBeNull();
    expect(req!.status).toBe('in-progress');
    expect(req!.channelId).toBe(channelId);
    expect(req!.createdBy).toBe('mention');
    expect(req!.title).toContain('实现登录功能');
  });

  it('auto-creates a NEW requirement per dispatch (REQ-0002, REQ-0003, ...)', async () => {
    const r1 = await routeMessage(channelId, '@Agent 任务一', undefined, { fs: fileStore });
    const r2 = await routeMessage(channelId, '@Agent 任务二', undefined, { fs: fileStore });

    expect((await findWuByMessage(r1.workUnitId))!.reqId).toBe('REQ-0001');
    expect((await findWuByMessage(r2.workUnitId))!.reqId).toBe('REQ-0002');
    expect((await reqService.list()).length).toBe(2);
  });

  it('binds to existing requirement via #REQ-XXXX token (no new requirement)', async () => {
    const existing = await reqService.create({ title: '已有需求', channelId });

    const result = await routeMessage(channelId, `@Agent 继续 #${existing.id} 的剩余工作`, undefined, { fs: fileStore });

    const wu = await findWuByMessage(result.workUnitId);
    expect(wu!.reqId).toBe(existing.id);
    expect((await reqService.list()).length).toBe(1); // 未新建
  });

  it('token for non-existent REQ falls through to auto-create', async () => {
    const result = await routeMessage(channelId, '@Agent 做 #REQ-0999 的事', undefined, { fs: fileStore });

    const wu = await findWuByMessage(result.workUnitId);
    expect(wu!.reqId).toBe('REQ-0001'); // 新建的，不是 REQ-0999
    expect(await reqService.get('REQ-0999')).toBeNull();
  });

  it('explicit reqId wins over #REQ-XXXX token', async () => {
    const explicit = await reqService.create({ title: '显式需求', channelId });
    const token = await reqService.create({ title: 'token 需求', channelId });

    const result = await routeMessage(
      channelId,
      `@Agent 做 #REQ-${String(token.seq).padStart(4, '0')} 的事`,
      undefined,
      { fs: fileStore, reqId: explicit.id },
    );

    const wu = await findWuByMessage(result.workUnitId);
    expect(wu!.reqId).toBe(explicit.id);
  });

  it('explicit reqId that does not exist falls through to token / auto-create', async () => {
    const result = await routeMessage(channelId, '@Agent 任务', undefined, { fs: fileStore, reqId: 'REQ-0999' });

    const wu = await findWuByMessage(result.workUnitId);
    expect(wu!.reqId).toBe('REQ-0001'); // 自动新建
  });

  it('best-effort: requirement creation failure does not break WorkUnit creation', async () => {
    // 制造存储层故障：requirements 路径被同名文件占用 → mkdir lock 失败
    fs.writeFileSync(path.join(tmpDir, 'requirements'), 'block-dir', 'utf-8');

    const result = await routeMessage(channelId, '@Agent 容错任务', undefined, { fs: fileStore });

    const wu = await findWuByMessage(result.workUnitId);
    expect(wu).not.toBeNull();          // WorkUnit 照常创建
    expect(wu!.reqId ?? null).toBeNull(); // 仅无 reqId
    expect(result.workUnitId).toBe(wu!.id);
  });

  it('reply (replyToId) path does NOT create requirements', async () => {
    const first = await routeMessage(channelId, '@Agent 主任务', undefined, { fs: fileStore });
    const before = (await reqService.list()).length;

    await routeMessage(channelId, '跟进一下', first.id, { fs: fileStore });

    expect((await reqService.list()).length).toBe(before);
  });
});

describe('convert-to-task → REQ 绑定（vision §5.3）', () => {
  async function createSourceMessage(content: string): Promise<string> {
    const msg = await getChannelMessageService().createHumanMessage(channelId, content);
    return msg.id;
  }

  it('auto-creates a requirement when converting a plain message', async () => {
    const msgId = await createSourceMessage('把这句话转成任务');
    const service = new ConvertToTaskService(fileStore);

    const wu = await service.convert(channelId, msgId, {});

    expect(wu.reqId).toBe('REQ-0001');
    const req = await reqService.get('REQ-0001');
    expect(req!.createdBy).toBe('convert');
    expect(req!.status).toBe('in-progress');
    expect(req!.channelId).toBe(channelId);
  });

  it('binds existing requirement via token in source message', async () => {
    const existing = await reqService.create({ title: '转换目标需求', channelId });
    const msgId = await createSourceMessage(`这个属于 #req-${existing.seq}`);
    const service = new ConvertToTaskService(fileStore);

    const wu = await service.convert(channelId, msgId, {});

    expect(wu.reqId).toBe(existing.id);
    expect((await reqService.list()).length).toBe(1);
  });

  it('explicit reqId wins over token', async () => {
    const token = await reqService.create({ title: 'token 需求', channelId });
    const explicit = await reqService.create({ title: '显式需求', channelId });
    const msgId = await createSourceMessage(`这个属于 #REQ-${String(token.seq).padStart(4, '0')}`);
    const service = new ConvertToTaskService(fileStore);

    const wu = await service.convert(channelId, msgId, { reqId: explicit.id });

    expect(wu.reqId).toBe(explicit.id);
  });

  it('best-effort: requirement failure does not break conversion', async () => {
    const msgId = await createSourceMessage('容错转换');
    fs.writeFileSync(path.join(tmpDir, 'requirements'), 'block-dir', 'utf-8');
    const service = new ConvertToTaskService(fileStore);

    const wu = await service.convert(channelId, msgId, {});

    expect(wu).toBeTruthy();
    expect(wu.reqId ?? null).toBeNull();
  });
});

describe('resolveReqIdForDispatch', () => {
  it('returns null-safe ids per precedence', async () => {
    const existing = await reqService.create({ title: '目标', channelId });

    // 显式优先
    expect(await resolveReqIdForDispatch({
      explicitReqId: existing.id, content: '任意', channelId, createdBy: 'mention', fileStore,
    })).toBe(existing.id);

    // token 次之
    expect(await resolveReqIdForDispatch({
      content: `做 #req-${existing.seq}`, channelId, createdBy: 'mention', fileStore,
    })).toBe(existing.id);

    // 否则自动新建
    const autoId = await resolveReqIdForDispatch({
      content: '全新任务', channelId, createdBy: 'mention', fileStore,
    });
    expect(autoId).toMatch(/^REQ-\d{4}$/);
    expect(autoId).not.toBe(existing.id);
  });

  it('决策 4：#PMO-n token 经别名层解析（命中统一编号 PMO → 绑其 REQ 别名）', async () => {
    const deps = {
      getProjectByAlias: async () => null,
      findChoreProject: async () => null,
      listAliasProjects: async () => [],
      getProjectByPmoNumber: async (n: string) => n === 'PMO-11'
        ? { id: 'proj-11', pmoNumber: 'PMO-11', reqAlias: 'REQ-0011' } as never
        : null,
    };
    expect(await resolveReqIdForDispatch({
      content: '做 #PMO-11 的下一步', channelId, createdBy: 'mention', fileStore, deps,
    })).toBe('REQ-0011');
    // 大小写不敏感 + PM-n 同号归一
    expect(await resolveReqIdForDispatch({
      content: '继续 #pm-011', channelId, createdBy: 'mention', fileStore,
      deps: {
        ...deps,
        getProjectByPmoNumber: async () => ({ id: 'proj-11', pmoNumber: 'PMO-11', reqAlias: 'REQ-0011' }) as never,
      },
    })).toBe('REQ-0011');
  });

  it('决策 4：#PMO-n 命中无别名存量项目 → 拒绝歧义，降级自动新建', async () => {
    const deps = {
      getProjectByAlias: async () => null,
      findChoreProject: async () => null,
      listAliasProjects: async () => [],
      getProjectByPmoNumber: async () => ({ id: 'proj-old', pmoNumber: 'PM-001', reqAlias: null }) as never,
    };
    const id = await resolveReqIdForDispatch({
      content: '做 #PM-001 相关', channelId, createdBy: 'mention', fileStore, deps,
    });
    expect(id).toMatch(/^REQ-\d{4}$/); // legacy 自动新建（tmp FileStore）
  });
});

describe('#636 无 token 派单挂频道当前 PMO（A′ 裁决）', () => {
  const projA = { id: 'proj-a', pmoNumber: 'PMO-1', title: '项目 A', status: 'active' } as never;
  const neutralDeps = {
    getProjectByAlias: async () => null,
    findChoreProject: async () => null,
    listAliasProjects: async () => [],
    getProjectByPmoNumber: async () => null,
    projectExists: async () => true,
  };

  async function seedAttachedReq(id: string, seq: number, projectId: string) {
    await getRequirementStore().create({
      id, seq, title: id, status: 'in-progress',
      channelId, createdAt: new Date().toISOString(), createdBy: 'mention', projectId,
    } as RequirementData & { projectId: string });
  }

  /** 真实派生查询（tmp FileStore + getProject 中性桩），非全桩替身 */
  const realDerivation = () => (ch: string) =>
    deriveChannelReqPmo(ch, { fileStore, getProject: async () => projA });

  it('无 token 派单：最近挂接 REQ 属于非杂务 PMO → 新 REQ projectId = 该项目', async () => {
    await seedAttachedReq('REQ-0001', 1, 'proj-a');
    const id = await resolveReqIdForDispatch({
      content: '无 token 新需求', channelId, createdBy: 'mention', fileStore,
      deps: { ...neutralDeps, deriveChannelProject: realDerivation() },
    });
    expect(id).toBe('REQ-0002');
    const req = (await reqService.get('REQ-0002')) as RequirementWithProject;
    expect(req.projectId).toBe('proj-a');
    expect(req.status).toBe('in-progress');
  });

  it('显式 reqId / #REQ-n token 命中时优先级不变（不触发派生查询）', async () => {
    await seedAttachedReq('REQ-0001', 1, 'proj-a');
    const spy = vi.fn().mockResolvedValue(projA);
    const deps = { ...neutralDeps, deriveChannelProject: spy };
    expect(await resolveReqIdForDispatch({
      explicitReqId: 'REQ-0001', content: '任意', channelId, createdBy: 'mention', fileStore, deps,
    })).toBe('REQ-0001');
    expect(await resolveReqIdForDispatch({
      content: '继续 #REQ-0001', channelId, createdBy: 'mention', fileStore, deps,
    })).toBe('REQ-0001');
    expect(spy).not.toHaveBeenCalled();
  });

  it('convert-to-task 入口同生效（同一绑定链，createdBy=convert）', async () => {
    await seedAttachedReq('REQ-0001', 1, 'proj-a');
    const id = await resolveReqIdForDispatch({
      content: '把这条消息转成任务', channelId, createdBy: 'convert', fileStore,
      deps: { ...neutralDeps, deriveChannelProject: realDerivation() },
    });
    const req = (await reqService.get(id!)) as RequirementWithProject;
    expect(req.projectId).toBe('proj-a');
    expect(req.createdBy).toBe('convert');
  });

  it('派生查询抛错 → 降级现有路径且派单不被阻断', async () => {
    const deps = {
      ...neutralDeps,
      deriveChannelProject: async () => { throw new Error('derive boom'); },
    };
    const id = await resolveReqIdForDispatch({
      content: '降级派单', channelId, createdBy: 'mention', fileStore, deps,
    });
    expect(id).toBe('REQ-0001');
    const req = (await reqService.get('REQ-0001')) as RequirementWithProject;
    expect(req.projectId ?? null).toBeNull();
  });
});
