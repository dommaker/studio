/**
 * CI 环境探针（2026-12-20 #779 ship 复盘沉淀）。
 *
 * 动机：#779 批次在 runner 上暴露 7 类环境差异，每类的发现成本 = 一轮 10 分钟 CI +
 * 事后诊断。本探针在 CI 早段把关键环境事实一次打全（沙箱降权能力、AppArmor profile、
 * pnpm 入口形态、ripgrep 存在性），未来 runner 镜像/工具链变化时第一轮 CI 即有
 * "ENV-PROBE" 标记可查，不必再逐项猜。
 *
 * 设计：纯探测，只报不阻断——环境修复仍由 ci.yml 各步骤负责（apt 安装、
 * AppArmor 卸载、真 pnpm 前置 PATH）。自身执行出错才以非零退出（探针坏了要让人看见）。
 * 输出行均带 "ENV-PROBE" 前缀，日志里 grep 即得。
 *
 * 测试：scripts/__tests__/ci-env-probe.test.ts 覆盖纯函数（判定逻辑用固定输入验证）。
 */
import { execFileSync } from 'node:child_process';

/** 探针自身执行出错（非探测失败）时抛，main 转非零退出 */
export class ProbeExecutionError extends Error {}

function tryExec(command, args = []) {
  try {
    return { ok: true, stdout: String(execFileSync(command, args, { encoding: 'utf8', timeout: 30_000 })).trim() };
  } catch (error) {
    return { ok: false, error: String(error.stderr ?? error).split('\n')[0] };
  }
}

function report(tag, detail) {
  console.log(`ENV-PROBE ${tag}: ${detail}`);
}

/** PATH 上的 pnpm 是否是 corepack shim（真入口 realpath 含 /corepack/） */
export function isCorepackShim(pnpmPath) {
  if (!pnpmPath) return false;
  const real = tryExec('readlink', ['-f', pnpmPath]);
  const candidate = real.ok ? real.stdout : pnpmPath;
  return candidate.includes('/corepack/');
}

/** 探测列表；每项 { name, run } 返回诊断行 */
export function buildProbes({ exec = tryExec } = {}) {
  return [
    {
      name: 'bwrap-version',
      run() {
        const r = exec('bwrap', ['--version']);
        return r.ok ? `bwrap ${r.stdout}` : `bwrap 不可用: ${r.error}`;
      },
    },
    {
      name: 'setpriv-identity-drop',
      run() {
        const r = exec('sudo', ['setpriv', '--reuid=65534', '--regid=65534', '--groups=65534', '--no-new-privs', 'id', '-u']);
        return r.ok ? `sudo setpriv 降权 OK (uid ${r.stdout})` : `sudo setpriv 降权失败: ${r.error}`;
      },
    },
    {
      name: 'apparmor-bwrap-profile',
      run() {
        const r = exec('sudo', ['aa-status']);
        if (!r.ok) return `aa-status 不可用: ${r.error}`;
        const loaded = r.stdout.split('\n').filter(line => line.trim().startsWith('bwrap') || line.includes('unpriv_bwrap'));
        return loaded.length > 0 ? `已加载 bwrap profile: ${loaded.map(l => l.trim()).join(' / ')}（需按 ci.yml 卸载步骤处理）` : '无 bwrap AppArmor profile';
      },
    },
    {
      name: 'inside-bwrap-identity-drop',
      run() {
        const r = exec('sudo', ['bwrap',
          '--cap-add', 'CAP_SETUID', '--cap-add', 'CAP_SETGID', '--unshare-pid',
          '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin',
          '--dir', '/etc', '--chmod', '755', '/etc',
          '--ro-bind-try', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64',
          '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--chmod', '1777', '/tmp',
          '--', '/bin/sh', '-c',
          'setpriv --reuid=65534 --regid=65534 --groups=65534 --no-new-privs id -u',
        ]);
        return r.ok ? `bwrap 内降权 OK (uid ${r.stdout})` : `bwrap 内降权失败: ${r.error}`;
      },
    },
    {
      name: 'rg',
      run() {
        const r = exec('which', ['rg']);
        return r.ok ? `rg @ ${r.stdout}` : 'rg 不在 PATH（retrieval-eval 测试会环境性失败，需安装）';
      },
    },
    {
      name: 'pnpm-entrypoint',
      run() {
        const r = exec('which', ['pnpm']);
        if (!r.ok) return 'pnpm 不在 PATH';
        return isCorepackShim(r.stdout)
          ? `pnpm @ ${r.stdout} 是 corepack shim（验证沙箱会拒绝，需真 pnpm 前置 PATH）`
          : `pnpm @ ${r.stdout} 真入口`;
      },
    },
  ];
}

export function runProbes({ exec = tryExec, out = console } = {}) {
  const probes = buildProbes({ exec });
  const results = [];
  for (const probe of probes) {
    try {
      const detail = probe.run();
      out.log(`ENV-PROBE ${probe.name}: ${detail}`);
      results.push({ name: probe.name, detail });
    } catch (error) {
      throw new ProbeExecutionError(`${probe.name} 探针自身失败: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return results;
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  try {
    runProbes();
  } catch (error) {
    console.error(`ENV-PROBE FATAL: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
