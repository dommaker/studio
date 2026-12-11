/**
 * 轮内异步子进程包装（#374）——周期轮询（monitor/triage/completion-gates）禁止同步
 * execSync/execFileSync（阻塞事件循环，SSE/HTTP 同进程受害），统一经此走回调式
 * exec/execFile 的 Promise 版。
 *
 * P2-d 自 modules/agents/monitor/exec-async.ts 下沉 core/：零依赖原语，
 * loop/monitor/triage 三方消费（proc-probes/system-role 同款手法③先例）。
 *
 * exec 走 shell（字符串命令，支持 `||` 兜底等 shell 语法）；
 * execFile 不经 shell（数组参数，git 等可信命令的防注入口径）。
 * 成功 resolve stdout 字符串；非零退出/超时 reject（err 为 exec 错误，含 stderr）。
 *
 * #411：monitor 轮子进程唯一出口在此加 exec 段计时上报（sink 关闭时原 promise 直返，
 * 零行为变化）。段名取到首个 flag 前的 token（'git worktree prune' /
 * 'npx tsx src/cli/studio-cli.ts status'），shell 语法尾巴与易变 flag 参数不进段名，报告按名分组。
 */

import { exec, execFile } from 'child_process';
import { runSegmentSpan } from '@dommaker/studio-shared/read-metrics';
import { assertTrustedAgentGitConfig, trustedAgentGitArgs, trustedAgentGitEnv } from '@dommaker/studio-shared/node';

/** exec 段名：取到首个 flag（`-` 开头 token）为止、上限 4 个 token。flag 参数（如
 *  `git log --since=<时间戳>` 的易变时间戳）不进段名，报告按命令身份稳定分组。 */
function execSpanName(full: string): string {
  const out: string[] = [];
  for (const token of full.trim().split(/\s+/)) {
    if (token.startsWith('-') || out.length >= 4) break;
    out.push(token);
  }
  return out.join(' ');
}

export const execAsync = (
  cmd: string,
  opts: { cwd?: string; timeout?: number } = {}
): Promise<string> =>
  runSegmentSpan('exec', execSpanName(cmd), () =>
    new Promise<string>((resolve, reject) => {
      exec(cmd, opts, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
    }),
  );

interface ExecFileAsyncOptions { cwd?: string; timeout?: number; maxBuffer?: number; allowExitCodes?: readonly number[] }

export const execFileAsync = (
  cmd: string,
  args: string[],
  opts: ExecFileAsyncOptions = {}
): Promise<string> =>
  runSegmentSpan('exec', execSpanName([cmd, ...args].join(' ')), () =>
    new Promise<string>((resolve, reject) => {
      execFile(cmd, args, opts, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
    }),
  );

/** 仅用于宿主接触 Agent 仓库的 Git；段名仍取业务命令，不纳入固定覆盖前缀。 */
export const execTrustedAgentGitAsync = async (
  args: string[],
  opts: ExecFileAsyncOptions = {}
): Promise<string> => {
  await assertTrustedAgentGitConfig(args, opts.cwd);
  const { allowExitCodes, ...execOpts } = opts;
  return runSegmentSpan('exec', execSpanName(['git', ...args].join(' ')), () =>
    new Promise<string>((resolve, reject) => {
      execFile('git', trustedAgentGitArgs(args), { ...execOpts, env: trustedAgentGitEnv() },
        (err, stdout) => {
          const code = (err as NodeJS.ErrnoException | null)?.code;
          if (err && !(typeof code === 'number' && allowExitCodes?.includes(code))) return reject(err);
          resolve(String(stdout));
        });
    }),
  );
};
