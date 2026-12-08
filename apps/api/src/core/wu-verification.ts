/**
 * 独立 WU 自动验证能力（ARCH-02 自 agent-loop 下沉）。
 * AgentLoop 与 WorkUnit 共用；只依赖 core 执行策略与 shared，不反向依赖业务模块。
 * SEC-01/04：仅服务端固定检查模板，普通验证先校验 WU worktree provenance，
 * 文件读取与命令执行全程持目录 capability。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { withDirectoryCapability, logger } from '@dommaker/studio-shared/node';
import { studioPath } from '@dommaker/studio-shared/studio-dir';
import {
  assertTrustedWuWorktree,
  HOST_CHECK_TIMEOUT_MS,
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

/** 验证证据目录（上游契约：harness `types/passes-gate.ts` 的 EVIDENCE_DIR_REL；
 * checker `no_completion_without_verification` 按此路径 + mtime 判定，不读内容） */
const EVIDENCE_DIR_REL = '.harness/evidence';

interface HostCheckOutput {
  check: HostCheckName;
  output: string;
}

/**
 * 全绿后落验证证据（#650）：checker 只核存在性与 mtime，内容供人排查。
 * best-effort——写失败只告警，绝不改变验证结论。
 */
function writeVerificationEvidence(
  projectRoot: string,
  wu: VerificationWorkUnit,
  outputs: HostCheckOutput[],
): void {
  try {
    const dir = join(projectRoot, EVIDENCE_DIR_REL);
    mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const body = [
      '# verification evidence (studio#650)',
      `wu: ${wu.id}`,
      `checks: ${outputs.map(o => o.check).join(', ')}`,
      `verified_at: ${new Date().toISOString()}`,
      '',
      ...outputs.map(o => `## ${o.check}\n${o.output}`.trimEnd()),
      '',
    ].join('\n');
    writeFileSync(join(dir, `verify-${stamp}.log`), body, 'utf-8');
  } catch (err) {
    logger.warn('[WuVerification] verification evidence write failed (non-blocking)', {
      projectRoot,
      error: String(err),
    });
  }
}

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
    const outputs: HostCheckOutput[] = [];
    for (const check of commands) {
      try {
        const { stdout, stderr } = await runHostCheck(check, capabilityCwd);
        ran.push(check);
        outputs.push({ check, output: [stdout, stderr].filter(Boolean).join('\n') });
      } catch (err) {
        return { ran, source, failure: { command: check, tail: extractExecOutputTail(err, VERIFY_FAIL_TAIL_CHARS) } };
      }
    }
    // #650：只有全绿且确有命令执行才落证据——失败不落，checker 的"证据=验证通过"语义才成立
    if (ran.length > 0) writeVerificationEvidence(trustedCwd, wu, outputs);
    return { ran, source };
  };
  // 合并流程已持有 capability 时直接复用，不能嵌套 realpath/open。
  if (new RegExp(`^/proc/${process.pid}/fd/\\d+$`).test(trustedCwd)) return verify(trustedCwd);
  return withDirectoryCapability(trustedCwd, verify);
}
