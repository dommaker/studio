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
  HostCheckUnavailableError,
  runHostCheck,
  type HostCheckName,
} from './host-execution-policy.js';

export interface VerificationWorkUnit {
  id: string;
}

export const CODE_WORKTREE_TYPES = new Set(['task', 'bug', 'feature', 'refactor']);
export const DEFAULT_REQUIRED_CHECKS: readonly HostCheckName[] = ['test', 'typecheck', 'lint'];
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

export interface VerifyUnavailable {
  checks: HostCheckName[];
  reason: string;
}

export interface VerifyCommandsResolution {
  commands: HostCheckName[];
  source: 'override' | 'convention';
  missing?: HostCheckName[];
  unavailable?: VerifyUnavailable;
}

export interface WuVerifyOutcome {
  ran: HostCheckName[];
  source: 'override' | 'convention';
  missing?: HostCheckName[];
  unavailable?: VerifyUnavailable;
  failure?: { command: HostCheckName; tail: string };
}

const EVIDENCE_DIR_REL = '.harness/evidence';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 项目内容只能选择启用 test/typecheck/lint，不能提供命令文本或参数。 */
export async function resolveVerifyCommands(
  _wu: VerificationWorkUnit,
  _metadata: unknown,
  worktreePath: string,
  requiredChecks: readonly HostCheckName[] = DEFAULT_REQUIRED_CHECKS,
): Promise<VerifyCommandsResolution> {
  const required = [...requiredChecks];
  let pkgRaw: string;
  try {
    pkgRaw = readFileSync(join(worktreePath, 'package.json'), 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { commands: [], source: 'convention', missing: required };
    }
    return {
      commands: [], source: 'convention', missing: [],
      unavailable: { checks: required, reason: `package.json 不可读取: ${error instanceof Error ? error.message : String(error)}` },
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(pkgRaw);
  } catch {
    return {
      commands: [], source: 'convention', missing: [],
      unavailable: { checks: required, reason: 'package.json 不是合法 JSON' },
    };
  }
  if (!isPlainRecord(parsed) || (parsed.scripts !== undefined && !isPlainRecord(parsed.scripts))) {
    return {
      commands: [], source: 'convention', missing: [],
      unavailable: { checks: required, reason: 'package.json 配置结构无效（scripts 须为对象）' },
    };
  }
  const scripts = (parsed.scripts ?? {}) as Record<string, unknown>;
  const commands = required.filter(name => typeof scripts[name] === 'string');
  const missing = required.filter(name => typeof scripts[name] !== 'string');
  return { commands, source: 'convention', missing };
}

/** 沙箱准备失败、spawn 字符串错误码、超时/缓冲溢出属执行环境不可用；一切数字退出码与文本否决均属检查失败。 */
function isUnavailableExecutionError(error: unknown): boolean {
  if (error instanceof HostCheckUnavailableError) return true;
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string') return true;
  return typeof code !== 'number';
}

function resolveWorktreesDir(): string {
  return process.env.WORKTREES_DIR || studioPath('worktrees');
}

export async function runWuVerification(
  wu: VerificationWorkUnit,
  metadata: unknown,
  worktreePath: string,
  options?: { cwdProvenance?: 'merge-target'; requiredChecks?: HostCheckName[] },
): Promise<WuVerifyOutcome> {
  const trustedCwd = options?.cwdProvenance === 'merge-target'
    ? worktreePath
    : assertTrustedWuWorktree(wu.id, worktreePath, resolveWorktreesDir());
  const verify = async (capabilityCwd: string): Promise<WuVerifyOutcome> => {
    const { commands, source, missing = [], unavailable: configUnavailable } = await resolveVerifyCommands(
      wu, metadata, capabilityCwd, options?.requiredChecks ?? DEFAULT_REQUIRED_CHECKS,
    );
    if (configUnavailable) return { ran: [], source, missing, unavailable: configUnavailable };
    const ran: HostCheckName[] = [];
    for (const [index, check] of commands.entries()) {
      let executionError: unknown;
      const recorded = await runAndRecord({
        command: hostCheckCommand(check),
        cwd: capabilityCwd,
        evidenceDir: join(trustedCwd, EVIDENCE_DIR_REL),
        executionPath: 'studio-wu',
        subjectKind: `studio-wu-${wu.id}-${check}`,
        evidenceWritePolicy: 'best-effort',
        execute: async () => {
          try {
            return await runHostCheck(check, capabilityCwd);
          } catch (error) {
            executionError = error;
            throw error;
          }
        },
      });
      if (recorded.writeError) {
        logger.warn('[WuVerification] verification evidence write failed (non-blocking)', {
          projectRoot: trustedCwd,
          error: recorded.writeError,
        });
      }
      if (!recorded.passed) {
        if (isUnavailableExecutionError(executionError)) {
          return {
            ran, source,
            missing: [...missing, ...commands.slice(index + 1)],
            unavailable: {
              checks: [check],
              reason: executionError instanceof Error ? executionError.message : String(executionError),
            },
          };
        }
        return { ran, source, missing, failure: { command: check, tail: recorded.output.slice(-VERIFY_FAIL_TAIL_CHARS) } };
      }
      ran.push(check);
    }
    return { ran, source, missing };
  };
  // 合并流程已持有 capability 时直接复用，不能嵌套 realpath/open。
  if (new RegExp(`^/proc/${process.pid}/fd/\\d+$`).test(trustedCwd)) return verify(trustedCwd);
  return withDirectoryCapability(trustedCwd, verify);
}
