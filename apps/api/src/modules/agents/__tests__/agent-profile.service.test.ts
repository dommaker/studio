/**
 * AgentProfile CRUD 测试 — AS-025 Phase 2
 * Storage: AgentStore（迁移自 Prisma）
 */
import { describe, it, expect, vi, afterAll, beforeAll, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { FileStore, eventBus } from '@dommaker/studio-shared';
import { AgentProfileService, ensureStudioProfile, listRolePresets, STUDIO_ROLE_DESCRIPTION, STUDIO_ROLE_DEFAULT_PROVIDER, STUDIO_ROLE_LEGACY_DESCRIPTION } from '../agent-profile.service.js';
import { isSystemRole } from '../../../core/system-role.js';
import { getAgentStore, getChannelConfigStore, initStore } from '../../../core/store.js';

// F1: provider 缺省打戳的扫描结果 mock 为固定 'claude'（真机扫描结果随机器漂移，测试要确定）
// 2026-10-03：角色创建路径换 resolveDefaultProviderAsync（async 变体），mock 出口同步换名
vi.mock('../default-provider.js', () => ({
  resolveDefaultProviderAsync: vi.fn(async () => 'claude'),
}));

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-profile-test-'));
}

describe('AgentProfile CRUD', () => {
  let tmpDir: string;
  let fileStore: FileStore;
  let service: AgentProfileService;
  const testProfileIds: string[] = [];

  beforeAll(() => {
    tmpDir = createTempDir();
    fileStore = initStore(tmpDir);
    service = new AgentProfileService(fileStore, getAgentStore());
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('create with minimal fields', async () => {
    const profile = await service.create({ name: 'test-pm' });
    testProfileIds.push(profile.id);

    expect(profile.id).toBeDefined();
    expect(profile.name).toBe('test-pm');
    expect(profile.description).toBeNull();
    expect(profile.channels).toBe('[]');
    expect(profile.status).toBe('active');
  });

  it('create 忽略输入 channels（M3 停写：成员关系唯一事实源 = channel.members）', async () => {
    const profile = await service.create({
      name: 'test-engineer',
      description: 'Writes code',
      channels: ['ch-1', 'ch-2'], // 兼容窗口内字段仍被接受，service 必须忽略
    });
    testProfileIds.push(profile.id);

    expect(profile.name).toBe('test-engineer');
    expect(profile.description).toBe('Writes code');
    expect(profile.channels).toBe('[]');
    const onDisk = await service.getById(profile.id);
    expect(onDisk!.channels).toBe('[]');
  });

  it('create duplicate name throws', async () => {
    await service.create({ name: 'test-dup' });
    await expect(service.create({ name: 'test-dup' })).rejects.toThrow();
  });

  it('get by id', async () => {
    const created = await service.create({ name: 'test-get' });
    testProfileIds.push(created.id);

    const found = await service.getById(created.id);
    expect(found).not.toBeNull();
    expect(found!.name).toBe('test-get');
  });

  it('get nonexistent returns null', async () => {
    const found = await service.getById('nonexistent');
    expect(found).toBeNull();
  });

  it('list with filter', async () => {
    await service.create({ name: 'test-list-active', status: 'active' });
    await service.create({ name: 'test-list-inactive', status: 'inactive' });

    const active = await service.list({ status: 'active' });
    expect(active.data.every(p => p.status === 'active')).toBe(true);
  });

  it('update 忽略输入 channels（M3 停写）', async () => {
    const created = await service.create({ name: 'test-update' });
    testProfileIds.push(created.id);

    const updated = await service.update(created.id, {
      description: 'Updated description',
      channels: ['ch-new'],
    });

    expect(updated.description).toBe('Updated description');
    expect(updated.channels).toBe('[]');
  });

  // ── M3：channels 输入停写（兼容窗口内接受但忽略，存量磁盘值不动不迁移） ──

  it('create 忽略旧客户端发来的字符串编码 channels 输入', async () => {
    const profile = await service.create({
      name: 'test-ignore-legacy-create',
      // 旧 web 客户端会发送已 JSON 编码的字符串（而非数组）——停写阶段整体忽略
      channels: JSON.stringify(['ch-1']) as unknown as string[],
    });
    testProfileIds.push(profile.id);
    expect(profile.channels).toBe('[]');
    const onDisk = await service.getById(profile.id);
    expect(onDisk!.channels).toBe('[]');
  });

  it('update 忽略双重编码 channels 输入（#696 解码容错退役后输入链整体停写）', async () => {
    const created = await service.create({ name: 'test-ignore-legacy-update' });
    testProfileIds.push(created.id);

    const updated = await service.update(created.id, {
      channels: JSON.stringify(JSON.stringify(['ch-2'])) as unknown as string[],
    });
    expect(updated.channels).toBe('[]');
  });

  it('update 其他字段不动存量 channels 磁盘值（不做迁移/清空）', async () => {
    const now = new Date().toISOString();
    await getAgentStore().createProfile({
      id: 'legacy-channels-profile', name: 'legacy-channels', description: null,
      channels: '["legacy-ch"]', provider: 'claude', status: 'active',
      createdAt: now, updatedAt: now,
    });

    const updated = await service.update('legacy-channels-profile', { description: '改名描述' });
    expect(updated.description).toBe('改名描述');
    expect(updated.channels).toBe('["legacy-ch"]');
    const onDisk = await getAgentStore().getProfile('legacy-channels-profile');
    expect(onDisk!.channels).toBe('["legacy-ch"]');
  });

  it('delete', async () => {
    const created = await service.create({ name: 'test-delete' });
    await service.delete(created.id);

    const found = await service.getById(created.id);
    expect(found).toBeNull();
  });

  // ── AC Group 1: provider field ──

  it('create with provider field', async () => {
    const profile = await service.create({
      name: 'test-provider-claude',
      provider: 'claude',
    });
    testProfileIds.push(profile.id);
    expect(profile.provider).toBe('claude');
  });

  it('create without provider 打戳为扫描到的默认 provider（F1，不再留 null 靠运行时隐式兜底）', async () => {
    const profile = await service.create({ name: 'test-no-provider' });
    testProfileIds.push(profile.id);
    expect(profile.provider).toBe('claude'); // default-provider mock 固定 'claude'
  });

  it('update provider field', async () => {
    const created = await service.create({ name: 'test-update-provider' });
    testProfileIds.push(created.id);

    const updated = await service.update(created.id, { provider: 'codex' });
    expect(updated.provider).toBe('codex');
  });

  it('update provider to null clears it', async () => {
    const created = await service.create({ name: 'test-clear-provider', provider: 'claude' });
    testProfileIds.push(created.id);

    const updated = await service.update(created.id, { provider: null });
    expect(updated.provider).toBeNull();
  });

  it('list with provider filter', async () => {
    const c1 = await service.create({ name: 'test-list-provider-1', provider: 'claude' });
    const c2 = await service.create({ name: 'test-list-provider-2', provider: 'codex' });
    const c3 = await service.create({ name: 'test-list-provider-3' }); // F1: 缺省打戳 'claude'
    testProfileIds.push(c1.id, c2.id, c3.id);

    const claudeOnly = await service.list({ provider: 'claude' });
    const claudeIds = claudeOnly.data.map(p => p.id);
    expect(claudeIds).toContain(c1.id);
    expect(claudeIds).not.toContain(c2.id);
    expect(claudeIds).toContain(c3.id);
  });

  it('list with provider=null returns only null-provider profiles', async () => {
    const withProvider = await service.create({ name: 'test-provider-filter', provider: 'claude' });
    // F1: create 缺省会打戳，null 态只能经 update 到达
    const cleared = await service.create({ name: 'test-null-provider-filter', provider: 'claude' });
    await service.update(cleared.id, { provider: null });
    testProfileIds.push(withProvider.id, cleared.id);

    const result = await service.list({ provider: null });
    const ids = result.data.map(p => p.id);
    expect(ids).toContain(cleared.id);
    expect(ids).not.toContain(withProvider.id);
  });
});

// ── AC-A2: listAgents online status + channelId filter ──

describe('AC-A2: listAgents online status + channelId filter', () => {
  let tmpDir: string;
  let fileStore: FileStore;
  let service: AgentProfileService;
  const testProfileIds: string[] = [];
  const runtimeIds: string[] = [];

  beforeAll(() => {
    tmpDir = createTempDir();
    fileStore = initStore(tmpDir);
    service = new AgentProfileService(fileStore, getAgentStore());
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    testProfileIds.length = 0;
    runtimeIds.length = 0;
  });

  it('list() returns results with isOnline field', async () => {
    const profile = await service.create({ name: 'online-test-1' });
    testProfileIds.push(profile.id);

    const result = await service.list({ status: 'active' });
    const found = result.data.find(p => p.id === profile.id);
    expect(found).toBeDefined();
    expect(found).toHaveProperty('isOnline');
  });

  it('isOnline=true when RuntimeState status=active exists', async () => {
    const now = new Date().toISOString();
    const profile = await service.create({ name: 'online-test-2' });
    testProfileIds.push(profile.id);
    const stateId = `ri-${profile.id}`;
    await getAgentStore().createState(stateId, {
      id: stateId, roleId: profile.id, sessionId: null, status: 'active',
      currentWorkUnitId: null, startedAt: now, terminatedAt: null,
      lastHeartbeat: null, metadata: null,
    });
    runtimeIds.push(stateId);

    const result = await service.list({ status: 'active' });
    const found = result.data.find(p => p.id === profile.id);
    expect(found!.isOnline).toBe(true);
  });

  it('isOnline=false when no RuntimeState exists', async () => {
    const profile = await service.create({ name: 'online-test-3' });
    testProfileIds.push(profile.id);

    const result = await service.list({ status: 'active' });
    const found = result.data.find(p => p.id === profile.id);
    expect(found!.isOnline).toBe(false);
  });

  it('isOnline=true when RuntimeState status=idle with fresh heartbeat (idle loop is alive)', async () => {
    const now = new Date().toISOString();
    const profile = await service.create({ name: 'online-test-4' });
    testProfileIds.push(profile.id);
    const stateId = `ri-${profile.id}`;
    await getAgentStore().createState(stateId, {
      id: stateId, roleId: profile.id, sessionId: null, status: 'idle',
      currentWorkUnitId: null, startedAt: now, terminatedAt: null,
      lastHeartbeat: now, metadata: null,
    });
    runtimeIds.push(stateId);

    const result = await service.list({ status: 'active' });
    const found = result.data.find(p => p.id === profile.id);
    expect(found!.isOnline).toBe(true);
  });

  it('isOnline=false when heartbeat is stale (loop considered dead)', async () => {
    const old = new Date(Date.now() - 10 * 60 * 1000).toISOString(); // 10 分钟前，超过 5 分钟阈值
    const profile = await service.create({ name: 'online-test-5' });
    testProfileIds.push(profile.id);
    const stateId = `ri-${profile.id}`;
    await getAgentStore().createState(stateId, {
      id: stateId, roleId: profile.id, sessionId: null, status: 'idle',
      currentWorkUnitId: null, startedAt: old, terminatedAt: null,
      lastHeartbeat: old, metadata: null,
    });
    runtimeIds.push(stateId);

    const result = await service.list({ status: 'active' });
    const found = result.data.find(p => p.id === profile.id);
    expect(found!.isOnline).toBe(false);
  });

  it('list({ channelId }) filters agents by Channel.members', async () => {
    const agent1 = await service.create({ name: 'channel-agent-1' });
    const agent2 = await service.create({ name: 'channel-agent-2', channels: [] });
    testProfileIds.push(agent1.id, agent2.id);

    // Set Channel.members to include agent1 (canonical source)
    const ch1Id = `ch-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const now = new Date().toISOString();
    await getChannelConfigStore().create({
      id: ch1Id, name: `#test-ac-a2-${Date.now()}`, type: 'rnd',
       defaultPath: null,
      discordChannelId: null, discordWebhookUrl: null,
      members: JSON.stringify([agent1.id]),
      createdAt: now, updatedAt: now,
    });

    const result = await service.list({ channelId: ch1Id });
    const ids = result.data.map(p => p.id);
    expect(ids).toContain(agent1.id);
    expect(ids).not.toContain(agent2.id);

    await getChannelConfigStore().delete(ch1Id);
  });

  it('#699: list({ channelId }) returns no agents when Channel.members=[]', async () => {
    const ch2Id = `ch-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const now = new Date().toISOString();
    await getChannelConfigStore().create({
      id: ch2Id, name: `#test-ac-a2-empty-${Date.now()}`, type: 'rnd',
       defaultPath: null,
      discordChannelId: null, discordWebhookUrl: null,
      members: '[]',
      createdAt: now, updatedAt: now,
    });
    const agent3 = await service.create({ name: 'channel-agent-3' });
    testProfileIds.push(agent3.id);

    const result = await service.list({ channelId: ch2Id });
    expect(result.data).toEqual([]);
    expect(result.total).toBe(0);

    await getChannelConfigStore().delete(ch2Id);
  });
});

// ── AC Group 1: 内置 studio 角色 ──

describe('AC Group 1: studio role', () => {
  let tmpDir: string;
  let fileStore: FileStore;
  let service: AgentProfileService;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-role-test-'));
    fileStore = initStore(tmpDir);
    service = new AgentProfileService(fileStore, getAgentStore());
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('ensureStudioProfile', () => {
    it('首次调用创建 name=studio 的 profile，provider=缺省值（L2）', async () => {
      const profile = await ensureStudioProfile(getAgentStore());
      expect(profile.name).toBe('studio');
      expect(profile.provider).toBe(STUDIO_ROLE_DEFAULT_PROVIDER);
      expect(profile.status).toBe('active');
      expect(profile.channels).toBe('[]');
      // B4a: studio 定位描述随种子写入
      expect(profile.description).toBe(STUDIO_ROLE_DESCRIPTION);
    });

    it('存量 studio provider 为空（未配置）时回填缺省 provider（L2）', async () => {
      const now = new Date().toISOString();
      await getAgentStore().createProfile({
        id: 'studio-noprovider', name: 'studio', description: STUDIO_ROLE_DESCRIPTION,
        channels: '[]', provider: null, status: 'active',
        createdAt: now, updatedAt: now,
      });

      const profile = await ensureStudioProfile(getAgentStore());
      expect(profile.id).toBe('studio-noprovider');
      expect(profile.provider).toBe(STUDIO_ROLE_DEFAULT_PROVIDER);
      // 落盘确认 + 幂等（第二次调用结果不变）
      const onDisk = await getAgentStore().getProfile('studio-noprovider');
      expect(onDisk!.provider).toBe(STUDIO_ROLE_DEFAULT_PROVIDER);
      const again = await ensureStudioProfile(getAgentStore());
      expect(again.provider).toBe(STUDIO_ROLE_DEFAULT_PROVIDER);
    });

    it('存量 studio provider 为用户显式配置时不覆盖（L2）', async () => {
      const now = new Date().toISOString();
      await getAgentStore().createProfile({
        id: 'studio-custom-provider', name: 'studio', description: STUDIO_ROLE_DESCRIPTION,
        channels: '[]', provider: 'kimi', status: 'active',
        createdAt: now, updatedAt: now,
      });

      const profile = await ensureStudioProfile(getAgentStore());
      expect(profile.provider).toBe('kimi');
      const onDisk = await getAgentStore().getProfile('studio-custom-provider');
      expect(onDisk!.provider).toBe('kimi');
    });

    it('存量 studio description 与 provider 同时为空时一并回填', async () => {
      const now = new Date().toISOString();
      await getAgentStore().createProfile({
        id: 'studio-legacy-both', name: 'studio', description: null,
        channels: '[]', provider: null, status: 'active',
        createdAt: now, updatedAt: now,
      });

      const profile = await ensureStudioProfile(getAgentStore());
      expect(profile.description).toBe(STUDIO_ROLE_DESCRIPTION);
      expect(profile.provider).toBe(STUDIO_ROLE_DEFAULT_PROVIDER);
      const onDisk = await getAgentStore().getProfile('studio-legacy-both');
      expect(onDisk!.description).toBe(STUDIO_ROLE_DESCRIPTION);
      expect(onDisk!.provider).toBe(STUDIO_ROLE_DEFAULT_PROVIDER);
    });

    it('存量 studio description 为空（旧默认）时回填定位描述', async () => {
      const now = new Date().toISOString();
      await getAgentStore().createProfile({
        id: 'studio-legacy', name: 'studio', description: null,
        channels: '[]', provider: null, status: 'active',
        createdAt: now, updatedAt: now,
      });

      const profile = await ensureStudioProfile(getAgentStore());
      expect(profile.id).toBe('studio-legacy');
      expect(profile.description).toBe(STUDIO_ROLE_DESCRIPTION);
      // 落盘确认 + 幂等（第二次调用结果不变）
      const onDisk = await getAgentStore().getProfile('studio-legacy');
      expect(onDisk!.description).toBe(STUDIO_ROLE_DESCRIPTION);
      const again = await ensureStudioProfile(getAgentStore());
      expect(again.description).toBe(STUDIO_ROLE_DESCRIPTION);
    });

    it('存量 studio description 为用户自定义时不覆盖', async () => {
      const now = new Date().toISOString();
      await getAgentStore().createProfile({
        id: 'studio-custom', name: 'studio', description: '用户自定义的系统角色说明',
        channels: '[]', provider: null, status: 'active',
        createdAt: now, updatedAt: now,
      });

      const profile = await ensureStudioProfile(getAgentStore());
      expect(profile.description).toBe('用户自定义的系统角色说明');
      const onDisk = await getAgentStore().getProfile('studio-custom');
      expect(onDisk!.description).toBe('用户自定义的系统角色说明');
    });

    it('已存在时跳过创建（幂等）', async () => {
      const first = await ensureStudioProfile(getAgentStore());
      const second = await ensureStudioProfile(getAgentStore());
      expect(second.id).toBe(first.id);
    });

    it('不发 agent-profile.created 事件（避免触发 mount）', async () => {
      const events: string[] = [];
      const handler = () => events.push('created');
      eventBus.subscribe('agent-profile.created', handler);
      try {
        await ensureStudioProfile(getAgentStore());
        expect(events).toHaveLength(0);
      } finally {
        eventBus.unsubscribe('agent-profile.created', handler);
      }
    });

    it('ensureStudioProfile 后 list 默认不含 studio（includeSystem=false）', async () => {
      await ensureStudioProfile(getAgentStore());
      const result = await service.list();
      expect(result.data.find(p => isSystemRole(p))).toBeUndefined();
    });
  });

  describe('create rejects studio name', () => {
    it('create name=studio 拒绝', async () => {
      await expect(service.create({ name: 'studio' })).rejects.toThrow(/studio.*reserved|reserved.*studio/i);
    });

    it('create name=Studio（大小写变体）允许（不保留）', async () => {
      // 只有精确 'studio' 保留，大小写变体不保留
      const profile = await service.create({ name: 'Studio' });
      expect(profile.name).toBe('Studio');
    });
  });

  describe('update rejects rename to studio', () => {
    it('update 改名到 studio 拒绝', async () => {
      const created = await service.create({ name: 'some-role' });
      await expect(service.update(created.id, { name: 'studio' })).rejects.toThrow(/studio.*reserved|reserved.*studio/i);
    });
  });

  describe('list includeSystem', () => {
    it('list({ includeSystem: true }) 包含 studio 角色', async () => {
      await ensureStudioProfile(getAgentStore());
      const result = await service.list({ includeSystem: true });
      expect(result.data.find(p => isSystemRole(p))).toBeDefined();
    });

    it('list 默认排除 studio 角色', async () => {
      await ensureStudioProfile(getAgentStore());
      const result = await service.list();
      expect(result.data.find(p => isSystemRole(p))).toBeUndefined();
    });
  });

  describe('delete rejects studio', () => {
    it('delete studio 角色拒绝', async () => {
      const studio = await ensureStudioProfile(getAgentStore());
      await expect(service.delete(studio.id)).rejects.toThrow(/studio.*cannot be deleted|cannot delete.*studio/i);
    });
  });

  // 2026-09-10 设计修正：studio 从「署名身份」转为系统维护任务的执行角色（挂 loop），
  // 停用它 = 系统任务死单生产线复活，故保留名保护扩展到停用
  describe('update rejects deactivating studio', () => {
    it('update studio 的 status 置非 active 拒绝', async () => {
      const studio = await ensureStudioProfile(getAgentStore());
      await expect(service.update(studio.id, { status: 'inactive' })).rejects.toThrow(/studio.*cannot be deactivated|deactivat.*studio/i);
    });

    it('update studio 的其他字段（provider 杠杆）放行', async () => {
      const studio = await ensureStudioProfile(getAgentStore());
      const updated = await service.update(studio.id, { provider: 'kimi' });
      expect(updated.provider).toBe('kimi');
    });
  });

  describe('ensureStudioProfile 描述迁移（2026-09-10）', () => {
    it('存量 description 为旧默认文案（不执行任务）时迁移为新文案', async () => {
      const now = new Date().toISOString();
      await getAgentStore().createProfile({
        id: 'studio-legacy-desc', name: 'studio', description: STUDIO_ROLE_LEGACY_DESCRIPTION,
        channels: '[]', provider: 'claude', status: 'active',
        createdAt: now, updatedAt: now,
      });

      const profile = await ensureStudioProfile(getAgentStore());
      expect(profile.description).toBe(STUDIO_ROLE_DESCRIPTION);
      const onDisk = await getAgentStore().getProfile('studio-legacy-desc');
      expect(onDisk!.description).toBe(STUDIO_ROLE_DESCRIPTION);
    });

    it('存量 description 为用户自定义时不覆盖', async () => {
      const now = new Date().toISOString();
      await getAgentStore().createProfile({
        id: 'studio-custom-desc', name: 'studio', description: '我自己的备注',
        channels: '[]', provider: 'claude', status: 'active',
        createdAt: now, updatedAt: now,
      });

      const profile = await ensureStudioProfile(getAgentStore());
      expect(profile.description).toBe('我自己的备注');
    });
  });
});

// ── 决策 9: create preset 从 .agents/roles/*.yaml 预填 ──

describe('决策 9: create preset 预填（.agents/roles/*.yaml）', () => {
  let tmpDir: string;
  let rolesDir: string;
  let fileStore: FileStore;
  let service: AgentProfileService;
  let savedRolesDir: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-preset-test-'));
    rolesDir = path.join(tmpDir, 'roles');
    fs.mkdirSync(rolesDir, { recursive: true });
    fs.writeFileSync(
      path.join(rolesDir, 'developer.yaml'),
      [
        'id: developer',
        'name: Developer',
        'description: 代码实现、TDD 流程',
        'acceptedTypes: [implement]',
        'skills: [tdd-implement, to-tickets]',
        'tools: [read, write]',
        'constraints:',
        '  max_concurrent_tasks: 2',
        '  can_delegate: false',
        'persona: |',
        '  你是开发者。遵循 TDD 流程。',
        '',
      ].join('\n'),
      'utf-8',
    );
    fileStore = initStore(tmpDir);
    service = new AgentProfileService(fileStore, getAgentStore());
    savedRolesDir = process.env.STUDIO_ROLES_DIR;
    process.env.STUDIO_ROLES_DIR = rolesDir;
  });

  afterEach(() => {
    if (savedRolesDir === undefined) delete process.env.STUDIO_ROLES_DIR;
    else process.env.STUDIO_ROLES_DIR = savedRolesDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('preset 带入 description/persona/acceptedTypes', async () => {
    const profile = await service.create({ name: 'dev-1', preset: 'developer' });

    expect(profile.description).toBe('代码实现、TDD 流程');
    expect(profile.persona).toBe('你是开发者。遵循 TDD 流程。\n');
    expect(profile.acceptedTypes).toEqual(['implement']);
    // 落盘后可回读
    const onDisk = await service.getById(profile.id);
    expect(onDisk!.acceptedTypes).toEqual(['implement']);
    expect(onDisk!.persona).toContain('你是开发者');
  });

  it('显式传入字段优先于预设', async () => {
    const profile = await service.create({
      name: 'dev-2',
      preset: 'developer',
      description: '显式描述',
      persona: '显式 persona',
      acceptedTypes: ['review'],
    });

    expect(profile.description).toBe('显式描述');
    expect(profile.persona).toBe('显式 persona');
    expect(profile.acceptedTypes).toEqual(['review']);
  });

  it('显式传入 persona/acceptedTypes（无 preset）', async () => {
    const profile = await service.create({
      name: 'dev-3',
      persona: '直接给的 persona',
      acceptedTypes: ['test', 'review'],
    });

    expect(profile.persona).toBe('直接给的 persona');
    expect(profile.acceptedTypes).toEqual(['test', 'review']);
  });

  it('未知 preset 拒绝创建（防手误静默丢配置）', async () => {
    await expect(service.create({ name: 'dev-4', preset: 'no-such-role' }))
      .rejects.toThrow(/preset not found|not found.*preset/i);
  });

  it('含路径字符的 preset 拒绝创建（防目录穿越）', async () => {
    await expect(service.create({ name: 'dev-5', preset: '../../etc/passwd' }))
      .rejects.toThrow(/preset not found|not found.*preset/i);
  });

  it('无 preset 时行为不变（persona/acceptedTypes 不落盘）', async () => {
    const profile = await service.create({ name: 'dev-6' });

    expect(profile.description).toBeNull();
    expect(profile.persona).toBeUndefined();
    expect(profile.acceptedTypes).toBeUndefined();
  });

  it('#91: preset 带入 skills/tools/constraints 并落盘可回读（prompt 组装消费链不再断）', async () => {
    const profile = await service.create({ name: 'dev-7', preset: 'developer' });

    expect(profile.skills).toEqual(['tdd-implement', 'to-tickets']);
    expect(profile.tools).toEqual(['read', 'write']);
    expect(profile.constraints).toEqual({ max_concurrent_tasks: 2, can_delegate: false });
    const onDisk = await service.getById(profile.id);
    expect(onDisk!.skills).toEqual(['tdd-implement', 'to-tickets']);
    expect(onDisk!.tools).toEqual(['read', 'write']);
    expect(onDisk!.constraints).toEqual({ max_concurrent_tasks: 2, can_delegate: false });
  });
});

// ── #462: role.skills 显式声明可经 create/update 写入（UI 多选数据源；注入索引消费见 skill-selector） ──

describe('#462: role.skills create/update 写入', () => {
  let tmpDir: string;
  let rolesDir: string;
  let fileStore: FileStore;
  let service: AgentProfileService;
  let savedRolesDir: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-skills-test-'));
    rolesDir = path.join(tmpDir, 'roles');
    fs.mkdirSync(rolesDir, { recursive: true });
    fs.writeFileSync(
      path.join(rolesDir, 'developer.yaml'),
      ['description: 开发者', 'skills: [tdd-implement]', ''].join('\n'),
      'utf-8',
    );
    fileStore = initStore(tmpDir);
    service = new AgentProfileService(fileStore, getAgentStore());
    savedRolesDir = process.env.STUDIO_ROLES_DIR;
    process.env.STUDIO_ROLES_DIR = rolesDir;
  });

  afterEach(() => {
    if (savedRolesDir === undefined) delete process.env.STUDIO_ROLES_DIR;
    else process.env.STUDIO_ROLES_DIR = savedRolesDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('create 显式 skills（无 preset）落盘可回读', async () => {
    const profile = await service.create({ name: 'sk-1', skills: ['requirement-clarify'] });

    expect(profile.skills).toEqual(['requirement-clarify']);
    const onDisk = await service.getById(profile.id);
    expect(onDisk!.skills).toEqual(['requirement-clarify']);
  });

  it('create 显式 skills 优先于 preset skills', async () => {
    const profile = await service.create({ name: 'sk-2', preset: 'developer', skills: ['code-review'] });

    expect(profile.skills).toEqual(['code-review']);
  });

  it('create 未传 skills 时仍吃 preset skills（兼容）', async () => {
    const profile = await service.create({ name: 'sk-3', preset: 'developer' });

    expect(profile.skills).toEqual(['tdd-implement']);
  });

  it('update 设置 skills 落盘可回读', async () => {
    const profile = await service.create({ name: 'sk-4' });

    const updated = await service.update(profile.id, { skills: ['tdd-implement', 'to-tickets'] });

    expect(updated.skills).toEqual(['tdd-implement', 'to-tickets']);
    const onDisk = await service.getById(profile.id);
    expect(onDisk!.skills).toEqual(['tdd-implement', 'to-tickets']);
  });

  it('update skills: [] 清空既有声明', async () => {
    const profile = await service.create({ name: 'sk-5', skills: ['tdd-implement'] });

    const updated = await service.update(profile.id, { skills: [] });

    expect(updated.skills).toEqual([]);
  });

  it('update 未传 skills 不动既有值', async () => {
    const profile = await service.create({ name: 'sk-6', skills: ['tdd-implement'] });

    const updated = await service.update(profile.id, { description: '改描述' });

    expect(updated.skills).toEqual(['tdd-implement']);
  });
});

// ── #633: update 开放 persona/acceptedTypes（创建后不再是死字段；清空语义与 skills [] 同口径） ──

describe('#633: update persona/acceptedTypes', () => {
  let tmpDir: string;
  let fileStore: FileStore;
  let service: AgentProfileService;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-persona-test-'));
    fileStore = initStore(tmpDir);
    service = new AgentProfileService(fileStore, getAgentStore());
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('update 设置 persona/acceptedTypes 落盘可回读（prompt「## 你的角色」段消费源）', async () => {
    const profile = await service.create({ name: 'pa-1' });

    const updated = await service.update(profile.id, {
      persona: '你是审查员，守住质量底线。',
      acceptedTypes: ['review'],
    });

    expect(updated.persona).toBe('你是审查员，守住质量底线。');
    expect(updated.acceptedTypes).toEqual(['review']);
    const onDisk = await service.getById(profile.id);
    expect(onDisk!.persona).toBe('你是审查员，守住质量底线。');
    expect(onDisk!.acceptedTypes).toEqual(['review']);
  });

  it('update persona: null / 空白串 清空既有 persona', async () => {
    const profile = await service.create({ name: 'pa-2', persona: '旧 persona' });

    const cleared = await service.update(profile.id, { persona: null });
    expect(cleared.persona).toBeUndefined();

    const again = await service.create({ name: 'pa-3', persona: '旧 persona' });
    const blank = await service.update(again.id, { persona: '   ' });
    expect(blank.persona).toBeUndefined();
  });

  it('update acceptedTypes: [] 清空既有声明', async () => {
    const profile = await service.create({ name: 'pa-4', acceptedTypes: ['implement'] });

    const updated = await service.update(profile.id, { acceptedTypes: [] });
    expect(updated.acceptedTypes).toEqual([]);
  });

  it('update 未传 persona/acceptedTypes 不动既有值', async () => {
    const profile = await service.create({
      name: 'pa-5',
      persona: '保持我',
      acceptedTypes: ['plan'],
    });

    const updated = await service.update(profile.id, { description: '改描述' });
    expect(updated.persona).toBe('保持我');
    expect(updated.acceptedTypes).toEqual(['plan']);
  });
});

// ── #633: 角色 preset 清单（「从模板开始」入口数据源；目录新增 yaml 免改代码即出现） ──

describe('#633: listRolePresets 角色 preset 清单', () => {
  let tmpDir: string;
  let rolesDir: string;
  let savedRolesDir: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'role-presets-test-'));
    rolesDir = path.join(tmpDir, 'roles');
    fs.mkdirSync(rolesDir, { recursive: true });
    savedRolesDir = process.env.STUDIO_ROLES_DIR;
    process.env.STUDIO_ROLES_DIR = rolesDir;
  });

  afterEach(() => {
    if (savedRolesDir === undefined) delete process.env.STUDIO_ROLES_DIR;
    else process.env.STUDIO_ROLES_DIR = savedRolesDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('返回目录下 yaml 的名称 + description 摘要', () => {
    fs.writeFileSync(path.join(rolesDir, 'developer.yaml'), 'description: 代码实现\npersona: 你是开发者\n', 'utf-8');
    fs.writeFileSync(path.join(rolesDir, 'pm.yaml'), 'description: 任务分解\n', 'utf-8');

    const presets = listRolePresets();
    expect(presets).toEqual([
      { name: 'developer', description: '代码实现' },
      { name: 'pm', description: '任务分解' },
    ]);
  });

  it('新增 yaml 后无需改代码即出现在清单中', () => {
    fs.writeFileSync(path.join(rolesDir, 'pm.yaml'), 'description: 任务分解\n', 'utf-8');
    expect(listRolePresets().map(p => p.name)).toEqual(['pm']);

    fs.writeFileSync(path.join(rolesDir, 'reviewer.yaml'), 'description: 代码审查\n', 'utf-8');
    expect(listRolePresets().map(p => p.name)).toEqual(['pm', 'reviewer']);
  });

  it('description 缺失时只返回 name；templates/capabilities 等死字段不随清单返回', () => {
    fs.writeFileSync(
      path.join(rolesDir, 'bare.yaml'),
      ['persona: 无描述角色', 'capabilities: [x]', 'templates: [t.md]', ''].join('\n'),
      'utf-8',
    );

    const presets = listRolePresets();
    expect(presets).toEqual([{ name: 'bare' }]);
    expect('templates' in presets[0]).toBe(false);
    expect('capabilities' in presets[0]).toBe(false);
  });

  it('解析失败的 yaml 跳过（不拖垮整个清单）', () => {
    fs.writeFileSync(path.join(rolesDir, 'good.yaml'), 'description: 好的\n', 'utf-8');
    fs.writeFileSync(path.join(rolesDir, 'broken.yaml'), '- not\n- a\n- mapping-of-preset\n- ok: [', 'utf-8');

    expect(listRolePresets().map(p => p.name)).toEqual(['good']);
  });

  it('目录不存在返回空清单', () => {
    fs.rmSync(rolesDir, { recursive: true, force: true });
    expect(listRolePresets()).toEqual([]);
  });

  it('cwd 没有 .agents/roles 时回退到包内置角色', () => {
    const prevCwd = process.cwd();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'role-presets-fallback-test-'));
    delete process.env.STUDIO_ROLES_DIR;
    process.chdir(tmpDir);
    try {
      const names = listRolePresets().map(p => p.name);
      expect(names).toEqual(expect.arrayContaining(['developer', 'pm', 'reviewer']));
    } finally {
      process.chdir(prevCwd);
      process.env.STUDIO_ROLES_DIR = rolesDir;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('#298: update name uniqueness (与 create 同口径)', () => {
  let tmpDir: string;
  let fileStore: FileStore;
  let service: AgentProfileService;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-rename-test-'));
    fileStore = initStore(tmpDir);
    service = new AgentProfileService(fileStore, getAgentStore());
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('改名为其他 profile 已占用名 -> 抛错，profile 不变', async () => {
    const a = await service.create({ name: 'agent-a' });
    await service.create({ name: 'agent-b' });

    await expect(service.update(a.id, { name: 'agent-b' }))
      .rejects.toThrow(/already exists|Unique constraint/i);

    const unchanged = await service.getById(a.id);
    expect(unchanged!.name).toBe('agent-a');
  });

  it('改名为自己当前名 -> 成功（幂等）', async () => {
    const a = await service.create({ name: 'self-rename' });
    const updated = await service.update(a.id, { name: 'self-rename' });
    expect(updated.name).toBe('self-rename');
  });

  it('改名为 inactive profile 的名字 -> 同样拒绝（与 create 口径一致）', async () => {
    const a = await service.create({ name: 'rename-active' });
    const b = await service.create({ name: 'rename-inactive' });
    await service.update(b.id, { status: 'inactive' });

    await expect(service.update(a.id, { name: 'rename-inactive' }))
      .rejects.toThrow(/already exists|Unique constraint/i);

    const unchanged = await service.getById(a.id);
    expect(unchanged!.name).toBe('rename-active');
  });

  it('name 未传的 update 调用不受影响', async () => {
    const a = await service.create({ name: 'no-name-update', description: 'old' });
    const updated = await service.update(a.id, { description: 'new desc' });
    expect(updated.name).toBe('no-name-update');
    expect(updated.description).toBe('new desc');
  });

  it('create 重复名行为回归（与 update 同口径）', async () => {
    await service.create({ name: 'dup-name' });
    await expect(service.create({ name: 'dup-name' }))
      .rejects.toThrow(/already exists|Unique constraint/i);
  });
});

describe('#631: AgentProfile.kind 系统角色显式化', () => {
  let tmpDir: string;
  let fileStore: FileStore;
  let service: AgentProfileService;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-kind-test-'));
    fileStore = initStore(tmpDir);
    service = new AgentProfileService(fileStore, getAgentStore());
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('create 写入 kind=user', async () => {
    const profile = await service.create({ name: 'kind-user' });
    expect(profile.kind).toBe('user');
    const onDisk = await getAgentStore().getProfile(profile.id);
    expect(onDisk!.kind).toBe('user');
  });

  it('ensureStudioProfile 新建写入 kind=system', async () => {
    const profile = await ensureStudioProfile(getAgentStore());
    expect(profile.kind).toBe('system');
    const onDisk = await getAgentStore().getProfile(profile.id);
    expect(onDisk!.kind).toBe('system');
  });

  it('ensureStudioProfile 回填存量无 kind 记录的 studio 角色', async () => {
    const now = new Date().toISOString();
    await getAgentStore().createProfile({
      id: 'studio-no-kind', name: 'studio', description: STUDIO_ROLE_DESCRIPTION,
      channels: '[]', provider: 'claude', status: 'active',
      createdAt: now, updatedAt: now,
    });

    const profile = await ensureStudioProfile(getAgentStore());
    expect(profile.kind).toBe('system');
    const onDisk = await getAgentStore().getProfile('studio-no-kind');
    expect(onDisk!.kind).toBe('system');
  });

  it('list 默认按 kind 排除系统角色（kind=system 即使 name 不叫 studio）', async () => {
    const now = new Date().toISOString();
    await getAgentStore().createProfile({
      id: 'sys-other', name: 'ops-bot', kind: 'system', description: null,
      channels: '[]', provider: 'claude', status: 'active',
      createdAt: now, updatedAt: now,
    });
    await service.create({ name: 'normal-role' });

    const result = await service.list();
    expect(result.data.map(p => p.name)).toEqual(['normal-role']);

    const withSystem = await service.list({ includeSystem: true });
    expect(withSystem.data.map(p => p.name).sort()).toEqual(['normal-role', 'ops-bot']);
  });

  it('禁停用按 kind 判定：kind=system 的非 studio 名角色同样拒绝停用', async () => {
    const now = new Date().toISOString();
    await getAgentStore().createProfile({
      id: 'sys-guard', name: 'ops-bot', kind: 'system', description: null,
      channels: '[]', provider: 'claude', status: 'active',
      createdAt: now, updatedAt: now,
    });
    await expect(service.update('sys-guard', { status: 'inactive' })).rejects.toThrow(/cannot be deactivated/i);
  });

  it('禁删按 kind 判定：kind=system 的非 studio 名角色同样拒绝删除', async () => {
    const now = new Date().toISOString();
    await getAgentStore().createProfile({
      id: 'sys-guard-del', name: 'ops-bot', kind: 'system', description: null,
      channels: '[]', provider: 'claude', status: 'active',
      createdAt: now, updatedAt: now,
    });
    await expect(service.delete('sys-guard-del')).rejects.toThrow(/cannot be deleted/i);
  });
});

describe('#634: update 发布 agent-profile.updated（changedFields）', () => {
  let tmpDir: string;
  let fileStore: FileStore;
  let service: AgentProfileService;

  beforeEach(() => {
    tmpDir = createTempDir();
    fileStore = initStore(tmpDir);
    service = new AgentProfileService(fileStore, getAgentStore());
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function collectUpdated(): Array<{ profile: unknown; previousStatus?: string; changedFields?: string[] }> {
    const events: Array<{ profile: unknown; previousStatus?: string; changedFields?: string[] }> = [];
    const handler = (payload: { profile: unknown; previousStatus?: string; changedFields?: string[] }) => events.push(payload);
    eventBus.subscribe('agent-profile.updated', handler);
    return events;
  }

  it('provider 变更 → 发布事件且 changedFields 含 provider（registry 重挂的触发源）', async () => {
    const profile = await service.create({ name: 'evt-provider', provider: 'claude' });
    const events = collectUpdated();
    try {
      await service.update(profile.id, { provider: 'kimi' });
      expect(events).toHaveLength(1);
      expect(events[0].changedFields).toEqual(['provider']);
      expect(events[0].previousStatus).toBe('active');
      expect((events[0].profile as { provider: string }).provider).toBe('kimi');
    } finally {
      eventBus.clear();
    }
  });

  it('status 迁移 → 事件行为不变（previousStatus + changedFields 含 status）', async () => {
    const profile = await service.create({ name: 'evt-status' });
    const events = collectUpdated();
    try {
      await service.update(profile.id, { status: 'inactive' });
      expect(events).toHaveLength(1);
      expect(events[0].previousStatus).toBe('active');
      expect(events[0].changedFields).toContain('status');
      expect((events[0].profile as { status: string }).status).toBe('inactive');
    } finally {
      eventBus.clear();
    }
  });

  it('status 迁移 + provider 同 PATCH 变更 → changedFields 两者皆含', async () => {
    const profile = await service.create({ name: 'evt-both', provider: 'claude' });
    const events = collectUpdated();
    try {
      await service.update(profile.id, { status: 'inactive', provider: 'kimi' });
      expect(events).toHaveLength(1);
      expect(events[0].changedFields).toEqual(expect.arrayContaining(['status', 'provider']));
    } finally {
      eventBus.clear();
    }
  });

  it('值未实际变化的 update → 不发事件（幂等 PATCH 不触发重挂）', async () => {
    const profile = await service.create({ name: 'evt-noop', provider: 'claude' });
    const events = collectUpdated();
    try {
      await service.update(profile.id, { provider: 'claude' });
      expect(events).toHaveLength(0);
    } finally {
      eventBus.clear();
    }
  });

  it('update 只带 channels → 不发事件（M3：channels 退出 changedFields 追踪）', async () => {
    const profile = await service.create({ name: 'evt-channels-only' });
    const events = collectUpdated();
    try {
      await service.update(profile.id, { channels: ['ch-x'] });
      expect(events).toHaveLength(0);
    } finally {
      eventBus.clear();
    }
  });
});
