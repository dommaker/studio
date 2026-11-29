/**
 * Agents 域 persistence 回归：Profile/RuntimeState 共享 agents/<id>/ 命名空间。
 * 直接验证 AgentStore，保持旧 FileStore 的路径、错误、删除与缓存语义。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { FileStore } from '@dommaker/studio-shared';
import { createFileStoreCore, type FileStoreCore } from '@dommaker/studio-shared/file-io';
import { AgentStore } from '../persistence.js';
import type { AgentProfileData, RuntimeStateData } from '../persistence-types.js';

function makeProfile(id: string, overrides: Partial<AgentProfileData> = {}): AgentProfileData {
  return {
    id,
    name: id,
    description: null,
    channels: '[]',
    status: 'active',
    provider: 'claude',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeState(id: string, overrides: Partial<RuntimeStateData> = {}): RuntimeStateData {
  return {
    id,
    roleId: 'role-1',
    sessionId: null,
    status: 'idle',
    currentWorkUnitId: null,
    startedAt: '2026-11-01T00:00:00.000Z',
    terminatedAt: null,
    lastHeartbeat: null,
    metadata: null,
    ...overrides,
  };
}

describe('AgentStore persistence', () => {
  let tmpDir: string;
  let core: FileStoreCore;
  let store: AgentStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'agents-persistence-'));
    core = createFileStoreCore(tmpDir);
    store = new AgentStore(core);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('creates, reads and shallow-updates profiles with a forced updatedAt', async () => {
    const profile = makeProfile('agent-1', { persona: 'before' });
    await store.createProfile(profile);
    await expect(store.getProfile('agent-1')).resolves.toEqual(profile);
    await expect(store.getProfile('missing')).resolves.toBeNull();

    await store.updateProfile('agent-1', { description: 'after', updatedAt: '2000-01-01T00:00:00.000Z' });
    const updated = await store.getProfile('agent-1');
    expect(updated).toMatchObject({ ...profile, updatedAt: expect.any(String), description: 'after' });
    expect(updated?.updatedAt).not.toBe('2000-01-01T00:00:00.000Z');
    expect(Date.parse(updated!.updatedAt)).toBeGreaterThan(Date.parse(profile.updatedAt));
  });

  it('returns null for missing/corrupt profiles and lists only direct child directories', async () => {
    await store.createProfile(makeProfile('active'));
    await store.createProfile(makeProfile('inactive', { status: 'inactive' }));
    const agentsDir = path.join(tmpDir, 'agents');
    fs.mkdirSync(path.join(agentsDir, 'broken'), { recursive: true });
    fs.writeFileSync(path.join(agentsDir, 'broken', 'profile.json'), '{bad', 'utf8');
    fs.mkdirSync(path.join(agentsDir, 'nested', 'inner'), { recursive: true });
    fs.writeFileSync(path.join(agentsDir, 'nested', 'inner', 'profile.json'), JSON.stringify(makeProfile('inner')), 'utf8');
    fs.writeFileSync(path.join(agentsDir, 'loose.json'), JSON.stringify(makeProfile('loose')), 'utf8');

    await expect(store.getProfile('broken')).resolves.toBeNull();
    expect((await store.listProfiles()).map(profile => profile.id).sort()).toEqual(['active', 'inactive']);
    expect((await store.listProfiles({ status: 'active' })).map(profile => profile.id)).toEqual(['active']);
    expect((await store.listProfiles({ status: 'missing' }))).toEqual([]);
  });

  it('keeps exact profile duplicate/not-found errors and deletes the whole profile directory', async () => {
    await store.createProfile(makeProfile('agent-1'));
    await expect(store.createProfile(makeProfile('agent-1')))
      .rejects.toThrow('AgentProfile already exists: agent-1');
    await expect(store.updateProfile('missing', { description: 'x' }))
      .rejects.toThrow('AgentProfile not found: missing');
    // rm(recursive, force) 的旧语义：Profile 删除缺失目录也幂等成功。
    await expect(store.deleteProfile('missing')).resolves.toBeUndefined();

    const agentDir = path.join(tmpDir, 'agents', 'agent-1');
    fs.writeFileSync(path.join(agentDir, 'state.json'), JSON.stringify(makeState('instance-1')), 'utf8');
    fs.writeFileSync(path.join(agentDir, 'misc.txt'), 'keep only until profile deletion', 'utf8');
    await store.deleteProfile('agent-1');
    expect(fs.existsSync(agentDir)).toBe(false);
  });

  it('uses the explicit agentId as the state directory key, not data.id', async () => {
    const state = makeState('instance-1', { roleId: 'agent-1' });
    await store.createState('agent-1', state);

    await expect(store.getState('agent-1')).resolves.toEqual(state);
    await expect(store.getState('instance-1')).resolves.toBeNull();
    expect(fs.existsSync(path.join(tmpDir, 'agents', 'agent-1', 'state.json'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, 'agents', 'instance-1'))).toBe(false);
    expect((await store.listStates()).map(item => item.id)).toEqual(['instance-1']);
  });

  it('preserves state CRUD errors, corrupt/missing reads and forced updatedAt', async () => {
    const state = makeState('instance-1');
    await store.createState('agent-1', state);
    await expect(store.createState('agent-1', state))
      .rejects.toThrow('RuntimeState already exists for agent: agent-1');
    await expect(store.updateState('missing', { status: 'active' }))
      .rejects.toThrow('RuntimeState not found for agent: missing');
    await expect(store.deleteState('missing')).rejects.toThrow('RuntimeState not found for agent: missing');

    await store.updateState('agent-1', { status: 'active', updatedAt: '2000-01-01T00:00:00.000Z' });
    const updated = await store.getState('agent-1');
    expect(updated).toMatchObject({ ...state, status: 'active' });
    expect(updated?.updatedAt).not.toBe('2000-01-01T00:00:00.000Z');

    fs.mkdirSync(path.join(tmpDir, 'agents', 'bad'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'agents', 'bad', 'state.json'), '{bad', { encoding: 'utf8', flag: 'w' });
    await expect(store.getState('bad')).resolves.toBeNull();
    expect((await store.listStates()).map(item => item.id)).toEqual(['instance-1']);
  });

  it('deletes only state.json, preserves profile/misc files and reclaims only empty directories', async () => {
    await store.createProfile(makeProfile('agent-1'));
    await store.createState('agent-1', makeState('instance-1'));
    await store.deleteState('agent-1');
    expect(fs.existsSync(path.join(tmpDir, 'agents', 'agent-1', 'profile.json'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, 'agents', 'agent-1', 'state.json'))).toBe(false);

    await store.createState('agent-2', makeState('instance-2'));
    fs.writeFileSync(path.join(tmpDir, 'agents', 'agent-2', 'misc.txt'), 'prevent cleanup', 'utf8');
    await store.deleteState('agent-2');
    expect(fs.existsSync(path.join(tmpDir, 'agents', 'agent-2'))).toBe(true);

    await store.createState('agent-3', makeState('instance-3'));
    await store.deleteState('agent-3');
    expect(fs.existsSync(path.join(tmpDir, 'agents', 'agent-3'))).toBe(false);
  });

  it('sweeps empty agent directories idempotently and tolerates a missing agents root', async () => {
    await expect(store.sweepEmptyAgentDirs()).resolves.toEqual({ removed: 0 });
    const agentsDir = path.join(tmpDir, 'agents');
    fs.mkdirSync(path.join(agentsDir, 'empty-1'), { recursive: true });
    fs.mkdirSync(path.join(agentsDir, 'empty-2'), { recursive: true });
    fs.mkdirSync(path.join(agentsDir, 'nonempty'), { recursive: true });
    fs.writeFileSync(path.join(agentsDir, 'nonempty', 'misc.txt'), 'keep', 'utf8');
    fs.writeFileSync(path.join(agentsDir, 'loose.txt'), 'keep', 'utf8');

    await expect(store.sweepEmptyAgentDirs()).resolves.toEqual({ removed: 2 });
    await expect(store.sweepEmptyAgentDirs()).resolves.toEqual({ removed: 0 });
    expect(fs.existsSync(path.join(agentsDir, 'nonempty'))).toBe(true);
    expect(fs.existsSync(path.join(agentsDir, 'loose.txt'))).toBe(true);
  });

  it('shares visibility and precise cache invalidation with the legacy FileStore on the same core', async () => {
    const legacy = new FileStore(tmpDir, undefined, core);
    await legacy.createProfile(makeProfile('agent-1'));
    await expect(store.getProfile('agent-1')).resolves.toMatchObject({ id: 'agent-1' });
    await store.updateProfile('agent-1', { description: 'from-new' });
    await expect(legacy.getProfile('agent-1')).resolves.toMatchObject({ description: 'from-new' });

    await legacy.updateProfile('agent-1', { description: 'from-old' });
    await expect(store.getProfile('agent-1')).resolves.toMatchObject({ description: 'from-old' });

    await store.createState('agent-1', makeState('instance-1'));
    await expect(legacy.getState('agent-1')).resolves.toMatchObject({ id: 'instance-1' });
    await legacy.updateState('agent-1', { status: 'active' });
    await expect(store.getState('agent-1')).resolves.toMatchObject({ status: 'active' });

    await store.listProfiles();
    await store.deleteProfile('agent-1');
    await expect(legacy.getProfile('agent-1')).resolves.toBeNull();
    await expect(legacy.listProfiles()).resolves.toEqual([]);
  });
});
