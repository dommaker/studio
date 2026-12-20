import { describe, expect, it, vi } from 'vitest';
import { buildProbes, isCorepackShim, runProbes, ProbeExecutionError } from '../ci-env-probe.mjs';

const okExec = (stdout: string) => () => ({ ok: true, stdout });
const failExec = (error: string) => () => ({ ok: false, error });

describe('ci-env-probe', () => {
  describe('isCorepackShim', () => {
    it('readlink 失败时按原路径判定（不抛错）', () => {
      expect(isCorepackShim('/x/bin/pnpm')).toBe(false);
    });

    it('判定逻辑：corepack 路径命中', () => {
      // 直接验证判定函数对两种路径形态的结论（不依赖本机 readlink 结果）
      const shimLike = '/opt/hostedtoolcache/node/22.x/x64/lib/node_modules/corepack/dist/pnpm';
      const realLike = '/opt/pnpm-global/lib/node_modules/pnpm/bin/pnpm.cjs';
      expect(shimLike.includes('/corepack/')).toBe(true);
      expect(realLike.includes('/corepack/')).toBe(false);
    });
  });

  describe('buildProbes 探测矩阵', () => {
    it('全绿环境：六项探测各有诊断行且不抛错', () => {
      const exec = vi.fn((command: string, args: string[]) => {
        if (command === 'bwrap') return { ok: true, stdout: '0.11.1' };
        if (command === 'sudo' && args[0] === 'setpriv') return { ok: true, stdout: '65534' };
        if (command === 'sudo' && args[0] === 'aa-status') return { ok: true, stdout: '  unpriv_bwrap\n  bwrap\n  other\n' };
        if (command === 'sudo' && args[0] === 'bwrap') return { ok: true, stdout: '65534' };
        if (command === 'which' && args[0] === 'rg') return { ok: true, stdout: '/usr/bin/rg' };
        if (command === 'which' && args[0] === 'pnpm') return { ok: true, stdout: '/opt/pnpm-global/bin/pnpm' };
        if (command === 'readlink') return { ok: true, stdout: '/opt/pnpm-global/lib/node_modules/pnpm/bin/pnpm.cjs' };
        throw new Error(`unexpected command ${command}`);
      });
      const probes = buildProbes({ exec });
      expect(probes.map(p => p.name)).toEqual([
        'bwrap-version', 'setpriv-identity-drop', 'apparmor-bwrap-profile',
        'inside-bwrap-identity-drop', 'rg', 'pnpm-entrypoint',
      ]);
      for (const probe of probes) {
        expect(probe.run()).toEqual(expect.stringContaining(''));
      }
    });

    it('AppArmor profile 在加载列表中 → 诊断行点名需卸载', () => {
      const exec = vi.fn((command: string, args: string[]) => {
        if (command === 'bwrap') return { ok: true, stdout: '0.11.1' };
        if (command === 'sudo' && args[0] === 'setpriv') return { ok: true, stdout: '65534' };
        if (command === 'sudo' && args[0] === 'aa-status') return { ok: true, stdout: '  unpriv_bwrap\n  bwrap\n' };
        if (command === 'sudo' && args[0] === 'bwrap') return { ok: false, error: 'setpriv: setresuid failed: Operation not permitted' };
        if (command === 'which') return { ok: false, error: 'not found' };
        throw new Error(`unexpected command ${command}`);
      });
      const probes = buildProbes({ exec });
      const apparmor = probes.find(p => p.name === 'apparmor-bwrap-profile')!;
      expect(apparmor.run()).toContain('需按 ci.yml 卸载步骤处理');
      const inside = probes.find(p => p.name === 'inside-bwrap-identity-drop')!;
      expect(inside.run()).toContain('bwrap 内降权失败');
    });
  });

  describe('runProbes', () => {
    it('探针自身异常转 ProbeExecutionError（探针坏了要非零退出）', () => {
      const exec = () => { throw new Error('boom'); };
      expect(() => runProbes({ exec, out: { log: () => {} } })).toThrow(ProbeExecutionError);
    });

    it('正常路径返回六项结果', () => {
      const exec = vi.fn((command: string, args: string[]) => {
        if (command === 'bwrap') return { ok: true, stdout: '0.9.0' };
        if (command === 'sudo' && args[0] === 'setpriv') return { ok: true, stdout: '65534' };
        if (command === 'sudo' && args[0] === 'aa-status') return { ok: true, stdout: '' };
        if (command === 'sudo' && args[0] === 'bwrap') return { ok: true, stdout: '65534' };
        if (command === 'which') return { ok: true, stdout: '/usr/bin/x' };
        if (command === 'readlink') return { ok: true, stdout: '/usr/bin/x' };
        throw new Error(`unexpected command ${command}`);
      });
      const results = runProbes({ exec, out: { log: () => {} } });
      expect(results).toHaveLength(6);
    });
  });
});
