import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { findSemanticWriteViolations } from './semantic-write-boundary-scanner.js';
import { findPhysicalStoreWriteViolations } from './run-command-boundary-scanner.js';
import { DOMAIN_METADATA_WRITE_FORBIDDEN, assertNoDomainMetadataKeys } from '../run-partitions.js';

const API_SRC = path.resolve(__dirname, '../../..');

function productionFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    const relative = path.relative(API_SRC, file).replaceAll('\\', '/');
    if (relative.startsWith('modules/workunit/persistence')) return [];
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : productionFiles(file);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [file] : [];
  });
}

describe('ARCH-03 写口检测夹具', () => {
  it.each([
    ['任意变量', 'store.updateMetadata(id, latest => latest)', 'updateMetadata'],
    ['可选调用', 'store?.updateMetadata?.(id, latest => latest)', 'updateMetadata'],
    ['解构别名', 'const { updateMetadata } = store; updateMetadata(id, latest => latest)', 'updateMetadata'],
    ['赋值别名', 'const write = store.updateMetadata; write(id, latest => latest)', 'updateMetadata'],
    ['解构重命名', 'const { updateMetadata: write } = store; write(id, latest => latest)', 'updateMetadata'],
    ['任意 mutator 变量', 'anything.updateMetadata(id, mutator)', 'updateMetadata'],
    ['断言后的 mutator', 'anything.updateMetadata(id, mutator as Mutator)', 'updateMetadata'],
    ['直接 repository.mutate', 'repository.mutate(id, latest => latest)', 'repository.mutate'],
    ['解构 mutate', 'const { mutate } = repository; mutate(id, latest => latest)', 'repository.mutate'],
    ['解构重命名 mutate', 'const { mutate: write } = repository; write(id, latest => latest)', 'repository.mutate'],
    ['直接 mutateSnapshot', 'store.mutateSnapshot(id, latest => latest)', 'repository.mutateSnapshot'],
    ['解构 mutateSnapshot', 'const { mutateSnapshot: write } = store; write(id, latest => latest)', 'mutateSnapshot'],
  ] as const)('%s 必须被检测', (_name, source, kind) => {
    expect(findSemanticWriteViolations(source, 'modules/channels/fake.ts')).toEqual([{ kind, line: 1 }]);
  });

  it.each([
    'svc.updateMetadata(id, { priority: "high" })',
    'getWorkUnitService().updateMetadata(id, { priority: "high" })',
    'workUnitService.updateMetadata(id, patch)',
    'getWorkUnitService().updateMetadata(id, metadata as WorkUnitMetadata)',
    'const serviceAlias = getWorkUnitService(); serviceAlias.updateMetadata(id, patch)',
    'const { updateMetadata } = getWorkUnitService(); updateMetadata(id, patch)',
  ])('WorkUnitService 语义 patch 不误报：%s', source => {
    expect(findSemanticWriteViolations(source, 'modules/discord/fake.ts')).toEqual([]);
  });

  it.each([
    'derivation-ledger.ts',
    'trace-link.ts',
    'trigger-extensions.ts',
  ])('仅业务标记语义命令允许开放 metadata mutator：%s', file => {
    const fileName = `modules/workunit/${file}`;
    expect(findSemanticWriteViolations('this.repository.mutate(id, latest => latest)', fileName)).toEqual([]);
  });

  it.each([
    'svc.updateMetadata(id, { waitingForInput: false })',
    'getWorkUnitService().updateMetadata(id, { mergeReceipt: receipt })',
    'workUnitService.updateMetadata(id, { attestations, stepCount: 2 })',
    'workUnitService.update(id, { metadata: { mergeReceipt: receipt } })',
    'applyMetadataToSnapshot(snapshot, { waitingForInput: true })',
  ])('开放 metadata 或分区 mutator 不能绕过领域状态机：%s', source => {
    expect(findSemanticWriteViolations(source, 'modules/channels/fake.ts').length).toBeGreaterThan(0);
  });

  it.each([
    'sessionId',
    'cliSessionId',
    'worktreePath',
    'worktreeBranch',
    'worktreeBaseBranch',
    'worktreeBaseRepo',
  ])('M5-2 旧 Attempt 热键 %s 是 legacy-only，开放 metadata 写入口拒绝', key => {
    expect(() => assertNoDomainMetadataKeys({ [key]: 'x' }, 'updateMetadata'))
      .toThrowError(expect.objectContaining({ code: DOMAIN_METADATA_WRITE_FORBIDDEN }));
  });
});

describe('M1 RunCommandHandler 物理写口边界', () => {
  it.each([
    'store.commitSnapshot(event, snapshot)',
    'store.commitRemoval(event, id)',
    'store.createSnapshotGuarded(snapshot, guard)',
    'store.claimWorkUnit(id, agentId)',
    'store.refreshWorkUnitLease(id, assigneeId, claimedAt, timeoutAt)',
    'store.reconcileIndex()',
  ])('绕过命令处理器的物理写必须被检测：%s', source => {
    expect(findPhysicalStoreWriteViolations(source, 'modules/workunit/workunit-crud.ts')).toHaveLength(1);
  });

  it.each([
    'const write = store.commitSnapshot; write(event, snapshot)',
    'const { commitSnapshot: write } = store; write(event, snapshot)',
    'other.execute({ commit: store => store.commitSnapshot(event, snapshot) })',
  ])('别名和普通 execute 不能绕过边界：%s', source => {
    expect(findPhysicalStoreWriteViolations(source, 'modules/workunit/workunit-crud.ts')).toHaveLength(1);
  });

  it('命名命令的提交函数可以调用现有 v11 物理原语', () => {
    const source = `commands.execute({
      type: 'create', runId: snapshot.id,
      commit: store => store.commitSnapshot(event, snapshot),
    })`;
    expect(findPhysicalStoreWriteViolations(source, 'modules/workunit/workunit-crud.ts')).toEqual([]);
  });
});

describe('ARCH-03 WorkUnit 语义写口边界', () => {
  it('普通生产流程不直接调用物理 Store，通用 mutator 只留在命名命令中', () => {
    const violations = productionFiles(API_SRC).flatMap(file => {
      const relative = path.relative(API_SRC, file).replaceAll('\\', '/');
      const source = fs.readFileSync(file, 'utf8');
      return [
        ...findSemanticWriteViolations(source, relative),
        ...findPhysicalStoreWriteViolations(source, relative),
      ].map(violation => `${relative}:${violation.line} ${violation.kind}`);
    });
    expect(violations).toEqual([]);
  });
});
