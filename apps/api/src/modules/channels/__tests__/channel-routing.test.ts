/**
 * #466: ChannelData.routing 字段（吞并 AC-6.1 的 defaultPipeline 字段测试）
 *
 * routing = { plan?, implement?, review? } —— profile ID；undefined = 未配置。
 * 字段级 round-trip；PATCH 校验逻辑见 routing.test.ts 的 validateRouting 用例。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { getChannelConfigStore, initStore } from '../../../core/store.js';

describe('#466: ChannelData.routing field', () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-routing-test-'));
    initStore(tmpDir);
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('createChannel with routing persists field', async () => {
    const now = new Date().toISOString();
    const id = `ch-routing-${Date.now()}`;
    await getChannelConfigStore().create({
      id, name: `#test-routing-${Date.now()}`, type: 'rnd',
       defaultPath: null,
      discordChannelId: null, discordWebhookUrl: null,
      members: '[]', routing: { plan: 'p-1', implement: 'p-2', review: null },
      createdAt: now, updatedAt: now,
    });
    const stored = await getChannelConfigStore().get(id);
    expect(stored?.routing).toEqual({ plan: 'p-1', implement: 'p-2', review: null });
  });

  it('createChannel without routing -> field undefined', async () => {
    const now = new Date().toISOString();
    const id = `ch-norouting-${Date.now()}`;
    await getChannelConfigStore().create({
      id, name: `#test-norouting-${Date.now()}`, type: 'rnd',
       defaultPath: null,
      discordChannelId: null, discordWebhookUrl: null,
      members: '[]',
      createdAt: now, updatedAt: now,
    });
    const stored = await getChannelConfigStore().get(id);
    expect(stored?.routing).toBeUndefined();
  });

  it('updateChannel with routing updates field', async () => {
    const now = new Date().toISOString();
    const id = `ch-updrouting-${Date.now()}`;
    await getChannelConfigStore().create({
      id, name: `#test-updrouting-${Date.now()}`, type: 'rnd',
       defaultPath: null,
      discordChannelId: null, discordWebhookUrl: null,
      members: '[]', routing: { plan: 'p-1' },
      createdAt: now, updatedAt: now,
    });
    await getChannelConfigStore().update(id, { routing: { plan: null, review: 'p-3' } });
    const stored = await getChannelConfigStore().get(id);
    expect(stored?.routing).toEqual({ plan: null, review: 'p-3' });
  });
});
