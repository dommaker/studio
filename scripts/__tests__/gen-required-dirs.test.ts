/**
 * gen-required-dirs — .harness/config.yml required_dirs 自动发现生成器测试（#694 / #766）
 *
 * collectRequiredDirs：按固定规则扫描源码根（packages 各包 src → bootstrap → modules 各模块）
 * 配置读写已收进 harness 公共接口（readRequiredDirs / updateRequiredDirs / checkRequiredDirs，
 * #766）——本测试经公共接口 + 脚本入口验证更新 / 漂移 / 缺标记，不再直读真实 config.yml。
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readRequiredDirs } from '@dommaker/harness';
import { collectRequiredDirs } from '../gen-required-dirs.mjs';

const ROOT = path.resolve(__dirname, '../..');
const FIXTURE = path.join(ROOT, 'scripts/__tests__/fixtures/required-dirs');
const SCRIPT = path.join(ROOT, 'scripts/gen-required-dirs.mjs');

const CONFIG_WITH_MARKERS = [
  'preset: standard',
  'governance:',
  '  context_files:',
  '    enabled: true',
  '    # AUTO-GENERATED:required_dirs',
  '    required_dirs:',
  '      - stale/entry',
  '    # /AUTO-GENERATED:required_dirs',
  '',
].join('\n');

/** 造一个带 .harness/config.yml 的临时项目根 */
function makeProject(config: string | null): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gen-required-dirs-test-'));
  if (config !== null) {
    mkdirSync(path.join(root, '.harness'), { recursive: true });
    writeFileSync(path.join(root, '.harness', 'config.yml'), config, 'utf-8');
  }
  return root;
}

describe('collectRequiredDirs()', () => {
  it('按规则扫描：packages 各包 src → bootstrap → modules 各模块，结构序固定', () => {
    expect(collectRequiredDirs(FIXTURE)).toEqual([
      'packages/alpha/src',
      'packages/beta/src',
      'apps/api/src/bootstrap',
      'apps/api/src/modules/mod-a',
      'apps/api/src/modules/mod-b',
    ]);
  });

  it('apps/web/src 不入单（web CONTEXT.md 自 #693 住 apps/web/docs/，列旧路径会逼 sync-docs 重建模板替身）', () => {
    expect(collectRequiredDirs(FIXTURE)).not.toContain('apps/web/src');
  });
});

describe('脚本入口（node scripts/gen-required-dirs.mjs）', () => {
  it('仓内 config.yml 无漂移：--check 退出 0（CI 漂移门同口径）', () => {
    const out = execFileSync(process.execPath, [SCRIPT, '--check'], { cwd: ROOT, encoding: 'utf-8' });
    expect(out).toContain('已是最新');
  });

  /**
   * 脚本 ROOT 由脚本位置推导（scripts/ 的上一级）——把脚本拷进临时项目根即可
   * 端到端跑「更新 / 漂移 / 缺标记」；node_modules 软链回仓根供 @dommaker/harness 解析。
   */
  function makeScriptProject(config: string | null): string {
    const root = makeProject(config);
    mkdirSync(path.join(root, 'scripts'), { recursive: true });
    writeFileSync(path.join(root, 'scripts', 'gen-required-dirs.mjs'), readFileSync(SCRIPT, 'utf-8'), 'utf-8');
    // collectRequiredDirs 需要至少一个真实目录，否则期望清单恒为空
    mkdirSync(path.join(root, 'packages', 'alpha', 'src'), { recursive: true });
    symlinkSync(path.join(ROOT, 'node_modules'), path.join(root, 'node_modules'), 'dir');
    return root;
  }

  function runScript(root: string, args: string[] = []): { code: number; output: string } {
    try {
      const out = execFileSync(process.execPath, [path.join(root, 'scripts', 'gen-required-dirs.mjs'), ...args], {
        cwd: root, encoding: 'utf-8', stdio: 'pipe',
      });
      return { code: 0, output: out };
    } catch (err) {
      const e = err as { status?: number; stdout?: string; stderr?: string };
      return { code: e.status ?? 1, output: `${e.stdout ?? ''}${e.stderr ?? ''}` };
    }
  }

  it('漂移：--check 非零退出且不写盘；不带 --check 重写标记段后 --check 转绿', () => {
    const root = makeScriptProject(CONFIG_WITH_MARKERS);
    try {
      const check = runScript(root, ['--check']);
      expect(check.code).not.toBe(0);
      expect(check.output).toContain('gen:required-dirs');
      expect(readFileSync(path.join(root, '.harness', 'config.yml'), 'utf-8')).toBe(CONFIG_WITH_MARKERS);

      const update = runScript(root);
      expect(update.code).toBe(0);
      expect(update.output).toContain('已更新');
      expect(readRequiredDirs(root).dirs).toEqual(['packages/alpha/src']);
      expect(runScript(root, ['--check']).code).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('缺标记段 → 非零退出（RequiredDirsMarkerError fail-loud，不静默改写）', () => {
    const root = makeScriptProject('preset: standard\n');
    try {
      const res = runScript(root);
      expect(res.code).not.toBe(0);
      expect(res.output).toContain('AUTO-GENERATED:required_dirs');
      expect(readFileSync(path.join(root, '.harness', 'config.yml'), 'utf-8')).toBe('preset: standard\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
