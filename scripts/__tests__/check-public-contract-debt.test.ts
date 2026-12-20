import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkPublicContractDebt } from '../check-public-contract-debt.mjs';

const CLI = path.resolve(__dirname, '../check-public-contract-debt.mjs');

function makeFixture(files: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'public-contract-debt-'));
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return root;
}

describe('checkPublicContractDebt', () => {
  it('存量 parseWuMeta 消费者与基线一致时通过', () => {
    const root = makeFixture({
      'apps/web/src/components/Existing.tsx': `
        import { parseWuMeta } from '../utils/wuMeta';
        export const title = (wu) => parseWuMeta(wu.metadata).title;
      `,
    });
    const baseline = {
      'web-workunit-metadata': { 'apps/web/src/components/Existing.tsx': 1 },
    };

    expect(checkPublicContractDebt(root, baseline)).toEqual({ ok: true, violations: [] });
  });

  it('parseWuMeta 的函数定义本身不算消费者', () => {
    const root = makeFixture({
      'apps/web/src/utils/wuMeta.ts': `
        export function parseWuMeta(raw) { return JSON.parse(raw || '{}'); }
      `,
    });

    expect(checkPublicContractDebt(root, {})).toEqual({ ok: true, violations: [] });
  });

  it('命名空间下标调用 parseWuMeta 也算消费者', () => {
    const root = makeFixture({
      'apps/web/src/components/NamespaceConsumer.tsx': `
        export const title = (wu) => wuMeta['parseWuMeta'](wu.metadata).title;
      `,
    });

    expect(checkPublicContractDebt(root, {}).violations).toEqual([
      expect.objectContaining({
        rule: 'web-workunit-metadata',
        file: 'apps/web/src/components/NamespaceConsumer.tsx',
        actual: 1,
      }),
    ]);
  });

  it('M2：手工 JSON.parse(metadata) 与 parseBlockedBy 调用计为原始 metadata 消费', () => {
    const root = makeFixture({
      'apps/web/src/components/RawParse.tsx': `
        export const title = (wu) => JSON.parse(wu.metadata || '{}').title;
        export const deps = (wu) => parseBlockedBy(wu.metadata);
        export const safe = (raw) => JSON.parse(raw);
      `,
    });

    expect(checkPublicContractDebt(root, {}).violations).toEqual([
      {
        kind: 'new-consumer',
        rule: 'web-workunit-metadata',
        file: 'apps/web/src/components/RawParse.tsx',
        expected: 0,
        actual: 2,
      },
    ]);
  });

  it('删除存量消费者后要求同步回收基线', () => {
    const root = makeFixture({});
    const baseline = {
      'web-workunit-metadata': { 'apps/web/src/components/Removed.tsx': 2 },
    };

    expect(checkPublicContractDebt(root, baseline).violations).toEqual([
      {
        kind: 'stale-baseline',
        rule: 'web-workunit-metadata',
        file: 'apps/web/src/components/Removed.tsx',
        expected: 2,
        actual: 0,
      },
    ]);
  });

  it('新增 profile.channels 消费者失败，普通频道列表不误报', () => {
    const root = makeFixture({
      'apps/web/src/components/NewConsumer.tsx': `
        export const Profile = ({ profile, channels, formInput }) => profile.channels || formInput.channels || channels.map(channel => channel.id);
        export const save = () => other.updateProfile({ channels: ['ch-1'] });
        export const Role = ({ role }) => role['channels'];
        export const take = (profile) => { const { channels } = profile; return channels; };
      `,
    });

    expect(checkPublicContractDebt(root, {}).violations).toEqual([
      {
        kind: 'new-consumer',
        rule: 'agent-profile-channels',
        file: 'apps/web/src/components/NewConsumer.tsx',
        expected: 0,
        actual: 3,
      },
    ]);
  });

  it('冻结 AgentProfile 的写入参数和公开契约字段', () => {
    const root = makeFixture({
      'apps/web/src/components/NewWriter.tsx': `
        await channelApi.createAgent({ name: 'new', channels: ['ch-1'] });
      `,
      'apps/api/src/modules/agents/agent-profile.service.ts': `
        interface CreateAgentProfileInput { channels?: string[] }
      `,
      'packages/studio-contract/src/agent-profiles.ts': `
        export const schema = z.object({ channels: z.string() });
      `,
    });

    expect(checkPublicContractDebt(root, {}).violations).toEqual([
      expect.objectContaining({ rule: 'agent-profile-channels', file: 'apps/web/src/components/NewWriter.tsx', actual: 1 }),
      expect.objectContaining({ rule: 'agent-profile-channels', file: 'apps/api/src/modules/agents/agent-profile.service.ts', actual: 1 }),
      expect.objectContaining({ rule: 'agent-profile-channels', file: 'packages/studio-contract/src/agent-profiles.ts', actual: 1 }),
    ]);
  });

  it('域外新增开放 updateMetadata 写调用失败，域内实现和测试不误报', () => {
    const root = makeFixture({
      'apps/api/src/modules/triggers/new-action.ts': `
        await getWorkUnitService().updateMetadata(id, patch);
        const { updateMetadata } = getWorkUnitService();
        await updateMetadata(id, patch);
        await getWorkUnitService()['updateMetadata'](id, patch);
      `,
      'apps/api/src/modules/workunit/workunit-crud.ts': `
        await this.repository.updateMetadata(id, patch);
      `,
      'apps/api/src/modules/triggers/__tests__/new-action.test.ts': `
        await getWorkUnitService().updateMetadata(id, patch);
      `,
    });

    expect(checkPublicContractDebt(root, {}).violations).toEqual([
      {
        kind: 'new-consumer',
        rule: 'workunit-open-metadata-write',
        file: 'apps/api/src/modules/triggers/new-action.ts',
        expected: 0,
        actual: 3,
      },
    ]);
  });

  it('命令行对新增消费者返回失败并指出文件', () => {
    const root = makeFixture({
      'apps/web/src/components/NewConsumer.tsx': `
        import { parseWuMeta } from '../utils/wuMeta';
        export const title = (wu) => parseWuMeta(wu.metadata).title;
      `,
    });
    const baseline = path.join(root, 'baseline.json');
    fs.writeFileSync(baseline, JSON.stringify({}));

    const result = spawnSync(process.execPath, [CLI, '--root', root, '--baseline', baseline], { encoding: 'utf8' });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('new-consumer');
    expect(result.stderr).toContain('apps/web/src/components/NewConsumer.tsx');
  });
});
