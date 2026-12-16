/**
 * migrate.ts 单元测试（M6）。
 *
 * 覆盖显式迁移 CLI：
 * - 已是当前版本 → 提示无需迁移，返回 0，不触发迁移；
 * - v11 代数据区 → 显式入口完整迁移到当前版本，打印备份位置，返回 0；
 * - v11 数据区走正常 runner 闸门 fail-closed（错误指向 studio migrate）。
 * STUDIO_HOME 指向临时目录隔离数据根；rootDir 经参数注入，不依赖 import 期冻结的 STUDIO_DIR。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const FIXTURES = path.resolve(__dirname, '../../modules/workunit/__tests__/fixtures/legacy-v11');

let tmpHome: string;
let prevStudioHome: string | undefined;
let prevDataDir: string | undefined;
let migrate: typeof import('../migrate.js');
let logs: string[];
let errs: string[];

beforeEach(async () => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-cli-migrate-'));
  prevStudioHome = process.env.STUDIO_HOME;
  prevDataDir = process.env.STUDIO_DATA_DIR;
  process.env.STUDIO_HOME = path.join(tmpHome, '.studio');
  delete process.env.STUDIO_DATA_DIR;
  logs = [];
  errs = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errs.push(args.map(String).join(' ')); });
  migrate = await import('../migrate.js');
});

afterEach(() => {
  vi.restoreAllMocks();
  if (prevStudioHome === undefined) delete process.env.STUDIO_HOME; else process.env.STUDIO_HOME = prevStudioHome;
  if (prevDataDir === undefined) delete process.env.STUDIO_DATA_DIR; else process.env.STUDIO_DATA_DIR = prevDataDir;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function copyFixture(name: string): string {
  const root = path.join(tmpHome, name);
  fs.cpSync(path.join(FIXTURES, name, 'data'), path.join(root, 'data'), { recursive: true });
  return root;
}

describe('studio migrate（显式迁移入口）', () => {
  it('v11 代数据区：显式迁移到当前版本，打印备份位置，返回 0', async () => {
    const root = copyFixture('event-sourced');

    const code = await migrate.studioMigrate(root);

    expect(code).toBe(0);
    const { readSchemaVersion, CURRENT_SCHEMA_VERSION } = await import('@dommaker/studio-shared/migrations');
    expect(await readSchemaVersion(root)).toBe(CURRENT_SCHEMA_VERSION);
    expect(logs.join('\n')).toContain(`迁移完成：v11 → v${CURRENT_SCHEMA_VERSION}`);
    expect(logs.join('\n')).toMatch(/备份位置：.*data\.bak-/);
    // 旧 events/index 只读保留
    expect(fs.existsSync(path.join(root, 'data', 'workunits', 'events.jsonl'))).toBe(true);
  });

  it('重复执行幂等：已是当前版本时提示无需迁移，不产生新备份', async () => {
    const root = copyFixture('event-sourced');
    await migrate.studioMigrate(root);
    logs = [];
    const backupsBefore = fs.readdirSync(root).filter(e => e.includes('.bak-'));

    const code = await migrate.studioMigrate(root);

    expect(code).toBe(0);
    expect(logs.join('\n')).toContain('无需迁移');
    expect(fs.readdirSync(root).filter(e => e.includes('.bak-'))).toEqual(backupsBefore);
  });

  it('全新数据区：迁移到当前版本并返回 0', async () => {
    const root = path.join(tmpHome, 'fresh');
    fs.mkdirSync(path.join(root, 'data'), { recursive: true });

    const code = await migrate.studioMigrate(root);

    expect(code).toBe(0);
    const { readSchemaVersion, CURRENT_SCHEMA_VERSION } = await import('@dommaker/studio-shared/migrations');
    expect(await readSchemaVersion(root)).toBe(CURRENT_SCHEMA_VERSION);
  });

  it('对照：同一 v11 数据区走正常 runner 被最低版本闸门 fail-closed，错误指向 studio migrate', async () => {
    const root = copyFixture('event-sourced');
    const { runMigrations } = await import('@dommaker/studio-shared/migrations');

    const err = await runMigrations(root).catch(e => e);
    expect(err.message).toContain('studio migrate');
    expect(fs.existsSync(path.join(root, 'data', 'workunits', 'runs'))).toBe(false);
  });
});
