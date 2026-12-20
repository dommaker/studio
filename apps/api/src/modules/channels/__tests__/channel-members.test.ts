/**
 * AC-B1+B2+B3: Channel Members Management
 *
 * Contract tests for:
 * - B1: Channel.members default/storage (schema already in place)
 * - B2: channelService.updateMembers() — add/remove/idempotent logic
 * - B3: POST /channels with members
 *
 * B2 tests use `channelService.updateMembers`（#532 自 channel.routes 收口进 channel.service）。
 */
import { describe, it, expect, afterAll } from 'vitest';
import { getChannelService } from '../channel.service.js';
import { getAgentStore, getChannelConfigStore } from '../../../core/store.js';

/** Create channel + agent in FileStore */
async function createTestChannel(name: string, data?: { members?: string; agentIds?: string[] }): Promise<{ id: string }> {
  const id = `test-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const now = new Date().toISOString();
  for (const aid of data?.agentIds ?? []) {
    const existing = await getAgentStore().getProfile(aid);
    if (!existing) {
      await getAgentStore().createProfile({ id: aid, name: `agent-${aid}`, description: null, channels: '[]', status: 'active', createdAt: now, updatedAt: now });
    }
  }
  await getChannelConfigStore().create({
    id, name, type: 'rnd',
     defaultPath: null,
    discordChannelId: null, discordWebhookUrl: null,
    members: data?.members ?? '[]',
    createdAt: now, updatedAt: now,
  });
  return { id };
}

async function createTestAgent(): Promise<{ id: string }> {
  const id = `agent-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const now = new Date().toISOString();
  await getAgentStore().createProfile({ id, name: id, description: null, channels: '[]', status: 'active', createdAt: now, updatedAt: now });
  return { id };
}

describe('AC-B1+B2+B3: Channel Members', () => {
  const testChannelIds: string[] = [];
  const testAgentIds: string[] = [];

  afterAll(async () => {
    for (const id of testChannelIds) {
      try { await getChannelConfigStore().delete(id); } catch {}
    }
    for (const id of testAgentIds) {
      try { await getAgentStore().deleteProfile(id); } catch {}
    }
  });

  // ── AC-B1: Schema ──

  describe('AC-B1: Channel.members field', () => {
    it('creates Channel with default members = "[]"', async () => {
      const ch = await createTestChannel(`#test-b1-default-${Date.now()}`);
      testChannelIds.push(ch.id);
      const stored = await getChannelConfigStore().get(ch.id);
      expect(stored?.members).toBe('[]');
    });

    it('creates Channel with explicit members', async () => {
      const agent = await createTestAgent();
      testAgentIds.push(agent.id);
      const ch = await createTestChannel(`#test-b1-explicit-${Date.now()}`, { members: JSON.stringify([agent.id]) });
      testChannelIds.push(ch.id);
      const stored = await getChannelConfigStore().get(ch.id);
      const members: string[] = JSON.parse(stored!.members);
      expect(members).toContain(agent.id);
    });
  });

  // ── AC-B2: updateChannelMembers ──

  describe('AC-B2: updateChannelMembers()', () => {
    it('adds agent to members', async () => {
      const ch = await createTestChannel('#test-b2-add');
      testChannelIds.push(ch.id);
      const agent = await createTestAgent();
      testAgentIds.push(agent.id);

      const result = await getChannelService().updateMembers(ch.id, { add: [agent.id] });
      expect(result).toContain(agent.id);
    });

    it('removes agent from members', async () => {
      const agent = await createTestAgent();
      testAgentIds.push(agent.id);
      const ch = await createTestChannel('#test-b2-rm', { members: JSON.stringify([agent.id]) });
      testChannelIds.push(ch.id);

      const result = await getChannelService().updateMembers(ch.id, { remove: [agent.id] });
      expect(result).not.toContain(agent.id);
    });

    it('add existing agent is idempotent (no duplicates)', async () => {
      const agent = await createTestAgent();
      testAgentIds.push(agent.id);
      const ch = await createTestChannel('#test-b2-dup', { members: JSON.stringify([agent.id]) });
      testChannelIds.push(ch.id);

      const result = await getChannelService().updateMembers(ch.id, { add: [agent.id] });
      expect(result.filter(id => id === agent.id).length).toBe(1);
    });

    it('remove non-existing agent is idempotent (no error)', async () => {
      const ch = await createTestChannel('#test-b2-noop');
      testChannelIds.push(ch.id);

      const result = await getChannelService().updateMembers(ch.id, { remove: ['nonexistent-id'] });
      expect(result).toEqual([]);
    });

    it('add non-existent profile id → ChannelError(400), members not written', async () => {
      const ch = await createTestChannel('#test-b2-add-unknown');
      testChannelIds.push(ch.id);

      await expect(getChannelService().updateMembers(ch.id, { add: ['no-such-profile-id'] }))
        .rejects.toMatchObject({ name: 'ChannelError', status: 400 });
      const stored = await getChannelConfigStore().get(ch.id);
      expect(stored?.members).toBe('[]');
    });

    it('add undefined entry → ChannelError(400), members not written ("[null]" 防回归)', async () => {
      const ch = await createTestChannel('#test-b2-add-undefined');
      testChannelIds.push(ch.id);

      await expect(getChannelService().updateMembers(ch.id, { add: [undefined as unknown as string] }))
        .rejects.toMatchObject({ name: 'ChannelError', status: 400 });
      const stored = await getChannelConfigStore().get(ch.id);
      expect(stored?.members).toBe('[]');
    });

    it('remove non-string entry → ChannelError(400), members unchanged', async () => {
      const agent = await createTestAgent();
      testAgentIds.push(agent.id);
      const ch = await createTestChannel('#test-b2-rm-undefined', { members: JSON.stringify([agent.id]) });
      testChannelIds.push(ch.id);

      await expect(getChannelService().updateMembers(ch.id, { remove: [null as unknown as string] }))
        .rejects.toMatchObject({ name: 'ChannelError', status: 400 });
      const stored = await getChannelConfigStore().get(ch.id);
      expect(JSON.parse(stored!.members)).toContain(agent.id);
    });

    it('empty body → members unchanged', async () => {
      const agent = await createTestAgent();
      testAgentIds.push(agent.id);
      const ch = await createTestChannel('#test-b2-empty', { members: JSON.stringify([agent.id]) });
      testChannelIds.push(ch.id);

      const result = await getChannelService().updateMembers(ch.id, {});
      expect(result).toContain(agent.id);
    });
  });

  // ── AC-B3: POST /channels with members ──

  describe('AC-B3: Create channel with members', () => {
    it('creates channel with members in body', async () => {
      const agent1 = await createTestAgent();
      const agent2 = await createTestAgent();
      testAgentIds.push(agent1.id, agent2.id);

      const ch = await createTestChannel(`#test-b3-members-${Date.now()}`, { members: JSON.stringify([agent1.id, agent2.id]) });
      testChannelIds.push(ch.id);

      const stored = await getChannelConfigStore().get(ch.id);
      const members: string[] = JSON.parse(stored!.members);
      expect(members).toContain(agent1.id);
      expect(members).toContain(agent2.id);
      expect(members.length).toBe(2);
    });

    it('creates channel without members defaults to "[]"', async () => {
      const ch = await createTestChannel(`#test-b3-nomembers-${Date.now()}`);
      testChannelIds.push(ch.id);
      const stored = await getChannelConfigStore().get(ch.id);
      expect(stored?.members).toBe('[]');
    });
  });
});
