/**
 * 独立 WU 自动验证能力（ARCH-02 自 agent-loop 下沉）。
 * AgentLoop 与 WorkUnit 共用；只依赖 core 执行策略与 shared，不反向依赖业务模块。
 * SEC-01/04：仅服务端固定检查模板，普通验证先校验 WU worktree provenance，
 * 文件读取与命令执行全程持目录 capability。
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { runAndRecord } from '@dommaker/harness';
import { withDirectoryCapability, logger } from '@dommaker/studio-shared/node';
import { studioPath } from '@dommaker/studio-shared/studio-dir';
import {
  assertTrustedWuWorktree,
  HOST_CHECK_TIMEOUT_MS,
  hostCheckCommand,
  runHostCheck,
  type HostCheckName,
} from './host-execution-policy.js';

export interface VerificationWorkUnit {
  id: string;
}

export const CODE_WORKTREE_TYPES = new Set(['task', 'bug', 'feature', 'refactor']);
export const VERIFY_COMMAND_TIMEOUT_MS = HOST_CHECK_TIMEOUT_MS;
export const VERIFY_FAIL_TAIL_CHARS = 2_000;

export function extractExecOutputTail(err: unknown, maxChars: number): string {
  let text = '';
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    text = [rec.stderr, rec.stdout, rec.message]
      .filter((s): s is string => typeof s === 'string' && s.length > 0)
      .join('\n');
  } else {
    text = String(err);
  }
  return text.slice(-maxChars);
}

export interface WuVerifyOutcome {
  ran: HostCheckName[];
  source: 'override' | 'convention';
  failure?: { command: HostCheckName; tail: string };
}

const EVIDENCE_DIR_REL = '.harness/evidence';

/** 项目内容只能选择启用 test/typecheck/lint，不能提供命令文本或参数。 */
export async function resolveVerifyCommands(
  _wu: VerificationWorkUnit,
  _metadata: unknown,
  worktreePath: string,
): Promise<{ commands: HostCheckName[]; source: 'override' | 'convention' }> {
  try {
    const pkgRaw = readFileSync(join(worktreePath, 'package.json'), 'utf-8');
    const scripts = (JSON.parse(pkgRaw) as { scripts?: Record<string, unknown> }).scripts ?? {};
    const commands = (['test', 'typecheck', 'lint'] as const)
      .filter(name => typeof scripts[name] === 'string');
    return { commands: [...commands], source: 'convention' };
  } catch {
    return { commands: [], source: 'convention' };
  }
}

function resolveWorktreesDir(): string {
  return process.env.WORKTREES_DIR || studioPath('worktrees');
}

export async function runWuVerification(
  wu: VerificationWorkUnit,
  metadata: unknown,
  worktreePath: string,
  options?: { cwdProvenance: 'merge-target' },
): Promise<WuVerifyOutcome> {
  const trustedCwd = options?.cwdProvenance === 'merge-target'
    ? worktreePath
    : assertTrustedWuWorktree(wu.id, worktreePath, resolveWorktreesDir());
  const verify = async (capabilityCwd: string): Promise<WuVerifyOutcome> => {
    const { commands, source } = await resolveVerifyCommands(wu, metadata, capabilityCwd);
    const ran: HostCheckName[] = [];
    for (const check of commands) {
      const recorded = await runAndRecord({
        command: hostCheckCommand(check),
        cwd: capabilityCwd,
        evidenceDir: join(trustedCwd, EVIDENCE_DIR_REL),
        executionPath: 'studio-wu',
        subjectKind: `studio-wu-${wu.id}-${check}`,
        evidenceWritePolicy: 'best-effort',
        execute: () => runHostCheck(check, capabilityCwd),
      });
      if (recorded.writeError) {
        logger.warn('[WuVerification] verification evidence write failed (non-blocking)', {
          projectRoot: trustedCwd,
          error: recorded.writeError,
        });
      }
      if (!recorded.passed) {
        return { ran, source, failure: { command: check, tail: recorded.output.slice(-VERIFY_FAIL_TAIL_CHARS) } };
      }
      ran.push(check);
    }
    return { ran, source };
  };
  // 合并流程已持有 capability 时直接复用，不能嵌套 realpath/open。
  if (new RegExp(`^/proc/${process.pid}/fd/\\d+$`).test(trustedCwd)) return verify(trustedCwd);
  return withDirectoryCapability(trustedCwd, verify);
}
