import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CURRENT_SCHEMA_VERSION,
  MIGRATIONS,
  MigrationError,
  MIN_SUPPORTED_SCHEMA_VERSION,
  readSchemaVersion,
  runMigrations,
  runMigrationsExplicitly,
} from '../index';

const V12_CHAIN = MIGRATIONS.filter(m => m.version <= 12);
const runV12 = (root: string) => runMigrations(root, { migrations: V12_CHAIN });
const runV12Explicitly = (root: string, opts: Parameters<typeof runMigrationsExplicitly>[1] = {}) =>
  runMigrationsExplicitly(root, { ...opts, migrations: V12_CHAIN });
import { RunStateStore, type RunSnapshotBase } from '../../run-state';

const REPO_ROOT = path.resolve(__dirname, '../../../../..');
const TSX_BIN = path.join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
const MIGRATIONS_ENTRY = pathToFileURL(path.resolve(__dirname, '..', 'index.ts')).href;
const FIXTURES = path.join(REPO_ROOT, 'apps/api/src/modules/workunit/__tests__/fixtures/legacy-v11');

interface ExpectedCorpus {
  schemaVersion: number;
  snapshots: RunSnapshotBase[];
  deletedIds: string[];
}

function byId<T extends { id: string }>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => a.id.localeCompare(b.id));
}

let roots: string[];

function mkRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-v12-migration-'));
  roots.push(root);
  return root;
}

function loadFixture(name: string): { root: string; expected: ExpectedCorpus } {
  const root = mkRoot();
  const fixture = path.join(FIXTURES, name);
  fs.cpSync(path.join(fixture, 'data'), path.join(root, 'data'), { recursive: true });
  const expected = JSON.parse(fs.readFileSync(path.join(fixture, 'expected.json'), 'utf8')) as ExpectedCorpus;
  return { root, expected };
}

function snapshotFiles(root: string): Record<string, string> {
  const runsDir = path.join(root, 'data', 'workunits', 'runs');
  if (!fs.existsSync(runsDir)) return {};
  const out: Record<string, string> = {};
  for (const id of fs.readdirSync(runsDir).sort()) {
    out[id] = fs.readFileSync(path.join(runsDir, id, 'state.json'), 'utf8');
  }
  return out;
}

beforeEach(() => {
  roots = [];
  vi.stubEnv('STUDIO_DATA_DIR', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

describe('v12 RunState 迁移', () => {
  it('全新数据区迁移到 v12：建立空 runs/ 目录，manifest 抬到 12', async () => {
    const root = mkRoot();
    const result = await runV12(root);
    expect(result.fromVersion).toBe(0);
    expect(result.toVersion).toBe(12);
    expect(result.applied).toContain('v12-workunit-run-state');
    expect(CURRENT_SCHEMA_VERSION).toBe(17);
    expect(await readSchemaVersion(root)).toBe(12);
    expect(fs.statSync(path.join(root, 'data', 'workunits', 'runs')).mode & 0o777).toBe(0o700);
  });

  it.each(['event-sourced', 'pending-index'])('legacy-v11 固定语料（%s）迁移前后语义等价，旧文件只读保留', async name => {
    const { root, expected } = loadFixture(name);
    const wuDir = path.join(root, 'data', 'workunits');
    const legacyBefore = Object.fromEntries(
      ['events.jsonl', 'index.json'].filter(f => fs.existsSync(path.join(wuDir, f)))
        .map(f => [f, fs.readFileSync(path.join(wuDir, f), 'utf8')]),
    );
    const pendingPath = path.join(wuDir, 'current', 'legacy-pending.json');
    const pendingBefore = fs.existsSync(pendingPath) ? fs.readFileSync(pendingPath, 'utf8') : null;

    const result = await runV12Explicitly(root);
    expect(result.toVersion).toBe(12);
    expect(result.backupPaths.some(p => path.basename(p).startsWith('data.bak-'))).toBe(true);

    const states = await new RunStateStore({ dataDir: path.join(root, 'data'), lockDir: false }).scan();
    expect(states.map(s => s.snapshot)).toEqual(byId(expected.snapshots));
    for (const id of expected.deletedIds) {
      expect(fs.existsSync(path.join(wuDir, 'runs', id, 'state.json'))).toBe(false);
    }
    for (const [file, content] of Object.entries(legacyBefore)) {
      expect(fs.readFileSync(path.join(wuDir, file), 'utf8')).toBe(content);
    }
    if (pendingBefore !== null) expect(fs.readFileSync(pendingPath, 'utf8')).toBe(pendingBefore);
  });

  it('重复迁移幂等：manifest 已为 v12 时 no-op，不重写 state、不新增备份、不产生重复状态/副作用', async () => {
    const { root } = loadFixture('event-sourced');
    await runV12Explicitly(root);
    const before = snapshotFiles(root);
    const entriesBefore = fs.readdirSync(root);
    const manifestBefore = fs.readFileSync(path.join(root, 'data', 'manifest.json'), 'utf8');

    // 重复走显式迁移入口（studio migrate 幂等重跑）与正常入口都必须零副作用
    const repeat = await runV12Explicitly(root);
    expect(repeat.applied).toEqual([]);
    expect(repeat.skipped).toEqual([]);
    expect(repeat.backupPaths).toEqual([]);
    expect(snapshotFiles(root)).toEqual(before);

    const second = await runV12Explicitly(root);
    expect(second.applied).toEqual([]);
    expect(second.backupPaths).toEqual([]);
    expect(snapshotFiles(root)).toEqual(before);
    expect(fs.readdirSync(root)).toEqual(entriesBefore);
    expect(fs.readFileSync(path.join(root, 'data', 'manifest.json'), 'utf8')).toBe(manifestBefore);

    // 无重复状态：Run 数不变、revision 不前进、outbox 仍为空（迁移不制造活动摘要）
    const states = await new RunStateStore({ dataDir: path.join(root, 'data'), lockDir: false }).scan();
    expect(states).toHaveLength(Object.keys(before).length);
    expect(states.every(s => s.revision === 1 && s.outbox.length === 0)).toBe(true);
  });

  it('可重入：manifest 停在 v11 且部分 state 已写时续跑，结果与一次性迁移字节一致', async () => {
    const clean = loadFixture('event-sourced');
    await runV12Explicitly(clean.root);
    const cleanFiles = snapshotFiles(clean.root);

    const interrupted = loadFixture('event-sourced');
    const runsDir = path.join(interrupted.root, 'data', 'workunits', 'runs');
    // 预置：一个与目标一致的 state、一个内容不同的旧残留、一个已删除 WU 的多余目录
    for (const [id, raw] of Object.entries(cleanFiles)) {
      const dir = path.join(runsDir, id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'state.json'), raw);
    }
    const tampered = path.join(runsDir, 'wu-done', 'state.json');
    const staleState = JSON.parse(fs.readFileSync(tampered, 'utf8'));
    staleState.revision = 9;
    staleState.snapshot.scope = 'stale-interrupted-write';
    fs.writeFileSync(tampered, JSON.stringify(staleState, null, 2));
    fs.rmSync(path.join(runsDir, 'wu-active'), { recursive: true, force: true });
    fs.mkdirSync(path.join(runsDir, 'wu-deleted'), { recursive: true });
    fs.writeFileSync(path.join(runsDir, 'wu-deleted', 'state.json'), cleanFiles['wu-active']);

    const resumed = await runV12Explicitly(interrupted.root);
    expect(resumed.applied).toEqual(['v12-workunit-run-state']);
    expect(snapshotFiles(interrupted.root)).toEqual(cleanFiles);
    expect(fs.existsSync(path.join(runsDir, 'wu-deleted'))).toBe(false);
  });

  it('events 尾部半行 fail-closed：拒绝迁移并报告备份位置，manifest 保持 11', async () => {
    const { root } = loadFixture('event-sourced');
    fs.appendFileSync(path.join(root, 'data', 'workunits', 'events.jsonl'), '{"type":"updated","wuId":"wu-active"');

    const err = await runV12Explicitly(root).catch(e => e);
    expect(err).toBeInstanceOf(MigrationError);
    expect(err.message).toContain('incomplete trailing line');
    expect(err.message).toContain('备份位置');
    expect(err.backupPaths.length).toBeGreaterThan(0);
    expect(await readSchemaVersion(root)).toBe(11);
  });

  it('缺失/损坏 projection 按可重建派生物处理，从 events 正本恢复迁移', async () => {
    const { root, expected } = loadFixture('event-sourced');
    const currentDir = path.join(root, 'data', 'workunits', 'current');
    fs.mkdirSync(currentDir, { recursive: true });
    fs.writeFileSync(path.join(currentDir, 'manifest.json'), '{corrupt');
    for (const file of fs.readdirSync(currentDir)) {
      if (file.endsWith('.json') && file !== 'manifest.json') fs.unlinkSync(path.join(currentDir, file));
    }

    await runV12Explicitly(root);
    const states = await new RunStateStore({ dataDir: path.join(root, 'data'), lockDir: false }).scan();
    expect(states.map(s => s.snapshot)).toEqual(byId(expected.snapshots));
  });

  it('index.json 损坏（无事件可兜底时）拒启，不静默当空迁移', async () => {
    const { root } = loadFixture('pending-index');
    fs.writeFileSync(path.join(root, 'data', 'workunits', 'index.json'), '{"scope":"missing-id"}\n');

    const err = await runV12Explicitly(root).catch(e => e);
    expect(err).toBeInstanceOf(MigrationError);
    expect(err.message).toContain('WorkUnit index corrupted');
    expect(await readSchemaVersion(root)).toBe(11);
  });

  it('对账拦截：写入后磁盘 state 被篡改时拒绝抬 manifest 到 v12', async () => {
    const { root } = loadFixture('event-sourced');
    let tampered = false;
    const err = await runV12Explicitly(root, {
      hooks: {
        state: {
          afterRename: filePath => {
            if (!tampered && filePath.endsWith(`${path.sep}wu-done${path.sep}state.json`)) {
              tampered = true;
              const state = JSON.parse(fs.readFileSync(filePath, 'utf8'));
              state.snapshot.status = 'closed';
              fs.writeFileSync(filePath, JSON.stringify(state));
            }
          },
        },
      },
    }).catch(e => e);

    expect(tampered).toBe(true);
    expect(err).toBeInstanceOf(MigrationError);
    expect(err.message).toContain('对账失败');
    expect(await readSchemaVersion(root)).toBe(11);
  });

  it.each(['afterTempWrite', 'afterFileSync', 'afterRename', 'afterDirSync'] as const)(
    'Run 写入故障点（%s）：抛 MigrationError、manifest 保持 11，故障解除后续跑成功',
    async point => {
      const { root, expected } = loadFixture('event-sourced');
      let fired = false;
      const err = await runV12Explicitly(root, {
        hooks: {
          state: {
            [point]: () => {
              if (!fired) { fired = true; throw new Error(`injected ${point}`); }
            },
          },
        },
      }).catch(e => e);

      expect(err).toBeInstanceOf(MigrationError);
      expect(err.message).toContain(`injected ${point}`);
      expect(await readSchemaVersion(root)).toBe(11);

      const retry = await runV12Explicitly(root);
      expect(retry.toVersion).toBe(12);
      const states = await new RunStateStore({ dataDir: path.join(root, 'data'), lockDir: false }).scan();
      expect(states.map(s => s.snapshot)).toEqual(byId(expected.snapshots));
    },
  );

  it('manifest 更新故障点（afterTempWrite）：全部 Run 已写但 manifest 保持 11，重跑幂等抬版', async () => {
    const { root, expected } = loadFixture('event-sourced');
    const err = await runV12Explicitly(root, {
      hooks: {
        manifest: {
          afterTempWrite: (_tmp, target) => { if (target.endsWith('manifest.json')) throw new Error('manifest boom'); },
        },
      },
    }).catch(e => e);

    expect(err).toBeInstanceOf(MigrationError);
    expect(err.message).toContain('manifest boom');
    expect(await readSchemaVersion(root)).toBe(11);
    expect(fs.readdirSync(path.join(root, 'data')).filter(f => f.includes('.tmp-'))).toEqual([]);

    const retry = await runV12Explicitly(root);
    expect(retry.toVersion).toBe(12);
    const states = await new RunStateStore({ dataDir: path.join(root, 'data'), lockDir: false }).scan();
    expect(states.map(s => s.snapshot)).toEqual(byId(expected.snapshots));
  });

  it('真实子进程 SIGKILL 中断迁移后重跑：幂等续跑完成 v12 且语义等价', async () => {
    const { root, expected } = loadFixture('event-sourced');
    const worker = path.join(root, 'migrate-worker.ts');
    fs.writeFileSync(worker, `
import fs from 'node:fs';
import { MIGRATIONS, runMigrationsExplicitly } from ${JSON.stringify(MIGRATIONS_ENTRY)};
const [root] = process.argv.slice(2);
let fired = false;
runMigrationsExplicitly(root, {
  migrations: MIGRATIONS.filter(m => m.version <= 12),
  hooks: {
    state: {
      afterFileSync: () => {
        if (!fired) {
          fired = true;
          fs.writeFileSync(root + '/killed.marker', '1');
          process.kill(process.pid, 'SIGKILL');
        }
      },
    },
  },
}).then(() => process.exit(2)).catch(() => process.exit(3));
`);
    await new Promise<void>((resolve, reject) => {
      const child = spawn(TSX_BIN, [worker, root], { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', chunk => { stderr += String(chunk); });
      child.on('error', reject);
      child.on('exit', (code, signal) => {
        if ((signal === 'SIGKILL' || code === 137) && fs.existsSync(path.join(root, 'killed.marker'))) resolve();
        else reject(new Error(`unexpected exit code=${code} signal=${signal}: ${stderr}`));
      });
    });
    expect(await readSchemaVersion(root)).toBe(11);

    const result = await runV12Explicitly(root);
    expect(result.toVersion).toBe(12);
    const states = await new RunStateStore({ dataDir: path.join(root, 'data'), lockDir: false }).scan();
    expect(states.map(s => s.snapshot)).toEqual(byId(expected.snapshots));
  }, 20_000);

  it('重入迁移遇到已存在但损坏的 state.json：fail-closed 拒启，manifest 保持 11 且原文件不被洗白', async () => {
    const { root } = loadFixture('event-sourced');
    const clean = mkRoot();
    fs.cpSync(path.join(FIXTURES, 'event-sourced', 'data'), path.join(clean, 'data'), { recursive: true });
    await runV12Explicitly(clean.root);
    const statePath = path.join(root, 'data', 'workunits', 'runs', 'wu-active', 'state.json');
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const corrupt = '{"schemaVersion":1,"runId":"wu-active","revision":';
    fs.writeFileSync(statePath, corrupt);

    const err = await runV12Explicitly(root).catch(e => e);
    expect(err).toBeInstanceOf(MigrationError);
    expect(err.message).toContain(statePath);
    expect(await readSchemaVersion(root)).toBe(11);
    expect(fs.readFileSync(statePath, 'utf8')).toBe(corrupt);
  });
});

function seedAgentRegistry(root: string): void {
  // v15 归属迁移按登记表把旧实例 id 映射回角色；固定语料里的旧 claim 用 instance-active
  const dir = path.join(root, 'data', 'agents');
  for (const id of ['instance-active', 'instance-done', 'instance-review', 'instance-waiting']) {
    fs.mkdirSync(path.join(dir, id), { recursive: true });
    fs.writeFileSync(path.join(dir, id, 'state.json'), JSON.stringify({ id, roleId: 'role-developer' }));
  }
  fs.mkdirSync(path.join(dir, 'role-developer'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'role-developer', 'profile.json'), JSON.stringify({ id: 'role-developer' }));
}

describe('M6 最低版本闸门（MIN_SUPPORTED_SCHEMA_VERSION）', () => {
  it('含 v11 代数据的数据区：正常路径 fail-closed 拒启并指向显式迁移，不备份、不动 manifest', async () => {
    const { root } = loadFixture('event-sourced');
    const manifestBefore = fs.readFileSync(path.join(root, 'data', 'manifest.json'), 'utf8');

    const err = await runV12(root).catch(e => e);
    expect(err).toBeInstanceOf(MigrationError);
    expect(err.message).toContain(`v${MIN_SUPPORTED_SCHEMA_VERSION}`);
    expect(err.message).toContain('只能显式迁移');
    expect(err.message).toContain('studio migrate');
    expect(err.backupPaths).toEqual([]);
    // 只读遗产与 manifest 原样，runs/ 目录不产生
    expect(fs.readFileSync(path.join(root, 'data', 'manifest.json'), 'utf8')).toBe(manifestBefore);
    expect(fs.existsSync(path.join(root, 'data', 'workunits', 'runs'))).toBe(false);
    expect(fs.readdirSync(root).some(e => e.includes('.bak-'))).toBe(false);
  });

  it('无 manifest 但含 v11 数据（v0 代数据区）同样 fail-closed，指向显式迁移', async () => {
    const { root } = loadFixture('event-sourced');
    fs.unlinkSync(path.join(root, 'data', 'manifest.json'));

    const err = await runV12(root).catch(e => e);
    expect(err).toBeInstanceOf(MigrationError);
    expect(err.message).toContain('只能显式迁移');
    expect(err.message).toContain('studio migrate');
  });

  it('已有旧 manifest 但无 WU 数据（纯非 WU 数据区）：同样拒启走显式迁移（v11 只能显式迁移）', async () => {
    // 兼容断面：旧 manifest 本身即「存量数据区」判据，不因探测不到 v11 文件就自动升级
    const root = mkRoot();
    fs.mkdirSync(path.join(root, 'data', 'channels'), { recursive: true });
    fs.writeFileSync(path.join(root, 'data', 'channels', 'c1.json'), '{}');
    fs.writeFileSync(path.join(root, 'data', 'manifest.json'), JSON.stringify({ schemaVersion: 11, updatedAt: '2026-12-01T00:00:00.000Z' }));

    const err = await runV12(root).catch(e => e);
    expect(err).toBeInstanceOf(MigrationError);
    expect(err.message).toContain('v11');
    expect(err.message).toContain('只能显式迁移');
    expect(err.message).toContain('studio migrate');
    expect(err.backupPaths).toEqual([]);
    // 不动 manifest、不建 v12 目录、不备份
    expect(await readSchemaVersion(root)).toBe(11);
    expect(fs.existsSync(path.join(root, 'data', 'workunits', 'runs'))).toBe(false);
    expect(fs.readdirSync(root).some(e => e.includes('.bak-'))).toBe(false);

    // 显式迁移入口放行：v11→当前版本建链，非 WU 数据原样保留
    const result = await runMigrationsExplicitly(root);
    expect(result.fromVersion).toBe(11);
    expect(result.toVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(await readSchemaVersion(root)).toBe(CURRENT_SCHEMA_VERSION);
    expect(fs.existsSync(path.join(root, 'data', 'channels', 'c1.json'))).toBe(true);
  });

  it('已迁移到当前版本（v17）的根不被闸门误伤：正常路径 no-op', async () => {
    const { root } = loadFixture('event-sourced');
    seedAgentRegistry(root);
    await runMigrationsExplicitly(root);

    const result = await runMigrations(root);
    expect(result.fromVersion).toBe(17);
    expect(result.toVersion).toBe(17);
    expect(result.applied).toEqual([]);
  });

  it('全新数据区（无 v11 数据）正常路径自动建链到当前版本，不被闸门拦截', async () => {
    const root = mkRoot();
    const result = await runMigrations(root);
    expect(result.toVersion).toBe(MIN_SUPPORTED_SCHEMA_VERSION);
    expect(await readSchemaVersion(root)).toBe(MIN_SUPPORTED_SCHEMA_VERSION);
  });

  it('显式迁移入口（studio migrate 语义）放行 v11 代数据并完整迁移至 v17', async () => {
    const { root, expected } = loadFixture('event-sourced');
    seedAgentRegistry(root);

    const result = await runMigrationsExplicitly(root);
    expect(result.fromVersion).toBe(11);
    expect(result.toVersion).toBe(17);
    expect(result.applied).toEqual(['v12-workunit-run-state', 'v13-bounded-run-state', 'v14-activity-history', 'v15-assignment-identity', 'v16-attempt-hot-data', 'v17-merge-lifecycle']);
    expect(result.backupPaths.length).toBeGreaterThan(0);

    const store = new RunStateStore({ dataDir: path.join(root, 'data'), lockDir: false });
    const states = await store.scan();
    expect(states.map(s => s.runId)).toEqual(byId(expected.snapshots).map(s => s.id));
    expect(await store.readHistoryLog('wu-active', 'steps')).toHaveLength(1);
  });
});
