/**
 * E1 约束进化：提案生效器（applier）。
 *
 * 仅在人类批准后由 EvolutionService.decide('approve') 调用 —— 绝不自动生效。
 * 所有写入前先备份目标文件（`<target>.bak-<ts>`），写入失败可人工回滚。
 *
 * 各 targetType 的写入目标：
 *   - iron-law / guideline → **#602 D1 新落点：`<repoRoot>/.harness/config.yml`**
 *       （harness 约束唯一真实生效形态，`getEffectiveConstraints` 读它覆盖内置集）。
 *       动作集已收敛（M3.2），仅两类；#766 起全部直调 harness 包根库函数，
 *       applier 不再 spawn CLI、不直读直写 config.yml、不解析 CLI stdout：
 *       · retire（M3.3）：`retireConstraint(root, id, { reason, openKnowledgeStore,
 *         createBackup:true })`——config.yml 墓碑、`constraint-retired-<id>` 知识条目
 *         （飞轮唯一自动入水口）与写后双验证（生效集缩小 + 墓碑在场，失败自动恢复
 *         写前内容并返回 verify_failed）全由 harness 完成；裸 disable 条目由 harness
 *         接管补墓碑+沉淀（ADR-0032 决策 6.6），无需 applier 预处理。知识沉淀经
 *         `openKnowledgeStore` 注入 `FileKnowledgeStore(UNIFIED_KNOWLEDGE_DIR)`，
 *         落唯一正本 ~/.studio/knowledge；Markdown 落盘即可由 Agent 经 Grep/Read 检索。
 *       · disable：`disableConstraint(root, id, { createBackup:true })` 写
 *         enabled:false，无墓碑与知识条目；写后验证与失败恢复同样归 harness。
 *       createBackup:true 时 harness 返回 observation（targetPath/backupPath/
 *       beforeHash/afterHash）作观察期元数据；幂等路径（already_*）无 observation，
 *       以 fingerprintConfig 补当前 hash（before=after、backupPath=null、无 commit）。
 *       生效后（M3.5）立即 `git -C <repoRoot> add <targetPath 相对路径> && git commit`
 *       自动留痕：正文带提案号，trailer `Governance-Approved: EP-XXXX`；commit 失败
 *       降级为 warn 日志 + ApplyResult.trail.committed=false，不阻断生效结果。
 *       观察期 rollback 走 `restoreConfig(root, {beforeHash, afterHash, backupPath})`：
 *       restored / already_before（幂等）为成功；refused_drift（第三方漂移）与
 *       verify_failed 抛错，由 service 层记 rollbackError。
 *       存量历史词表（message/new-entry/exception）在 harness 1.10.0（ADR-0029 文本层
 *       关停）无生效落点，落笔前拒绝（service 层保持 approved 可重试）。
 *       · 历史落点：`<repoRoot>/.harness/custom-constraints.yml`（#606 起 harness 不再读取；
 *         配套的 `retireConstraintEntry` 文本手术已随 #617 连同 distill 审计子通道拆除）。
 *   - prompt-template → `~/.studio/prompt-overrides/<templateId>.md`（STUDIO_PROMPT_OVERRIDES_DIR
 *       可覆盖）。prompt 模板是 TS 内联常量，**不改写源码**，构建时经
 *       renderWithOverride/readPromptOverride 读取覆盖文件（#602 D3 已接生产读者）。
 *   - role-preset → `<repoRoot>/.agents/roles/<name>.yaml`：替换 `persona:` 字段
 *       （文本级块标量替换；写后用 js-yaml 校验，失败则从备份恢复并抛错）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import yaml from 'js-yaml';
import {
  CONSTRAINTS,
  FileKnowledgeStore,
  disableConstraint,
  fingerprintConfig,
  restoreConfig,
  retireConstraint,
} from '@dommaker/harness';
import { resolvePromptOverridesDir } from '@dommaker/studio-shared';
import { evolutionAgentProfilePort, type EvolutionAgentProfilePort } from './evolution-agent-profile-port.js';
import { logger } from '@dommaker/studio-shared/node';
import type { EvolutionPaths } from './signals.js';
import type { EvolutionProposalData } from './persistence-types.js';
import { UNIFIED_KNOWLEDGE_DIR } from '../knowledge/index.js';

/** M3.5 生效留痕结果：commit 失败不阻断生效（config 已生效是事实），经 trail 暴露失败状态 */
export interface CommitTrail {
  committed: boolean;
  sha?: string;
  error?: string;
}

export interface ProfileSnapshot {
  id: string;
  persona?: string;
}

export interface ApplyOptions {
  /** 测试可注入 caller-owned port；生产缺省取 bootstrap 装配。 */
  agentProfiles?: EvolutionAgentProfilePort;
}

export interface ApplyResult {
  targetPath: string;
  backupPath: string | null;
  detail: string;
  targetRevision: string;
  beforeContentHash: string | null;
  afterContentHash: string;
  /** 显式更新的既有 AgentProfile 原值，供观察期回退恢复。 */
  profileSnapshots?: ProfileSnapshot[];
  /** M3.5：config.yml 生效后的自动 commit 留痕（仅约束类提案；幂等未写文件时缺省） */
  trail?: CommitTrail;
}

/** 写入前备份。目标不存在（新建文件）→ 无需备份，返回 null。 */
async function backupFile(targetPath: string): Promise<string | null> {
  if (!fs.existsSync(targetPath)) return null;
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = `${targetPath}.bak-${ts}`;
  await fs.promises.copyFile(targetPath, backupPath);
  return backupPath;
}

function resolveTargetPath(proposal: EvolutionProposalData, paths: EvolutionPaths): string {
  if (/[/\\]/.test(proposal.targetId) || proposal.targetId.includes('..')) {
    if (proposal.targetType === 'prompt-template') throw new Error(`invalid template id: ${proposal.targetId}`);
    if (proposal.targetType === 'role-preset') throw new Error(`invalid role id: ${proposal.targetId}`);
  }
  switch (proposal.targetType) {
    // config.yml 路径由 harness 解析（#766），Studio 不再拼 .harness/ 布局
    case 'iron-law':
    case 'guideline': return fingerprintConfig(paths.repoRoot).targetPath;
    case 'prompt-template': return path.join(resolvePromptOverridesDir(), `${proposal.targetId}.md`);
    case 'role-preset': return path.join(paths.rolesDir, `${proposal.targetId}.yaml`);
    default: throw new Error(`unknown targetType: ${proposal.targetType}`);
  }
}

function hashFile(targetPath: string): string | null {
  if (!fs.existsSync(targetPath)) return null;
  return createHash('sha256').update(fs.readFileSync(targetPath)).digest('hex');
}

interface BuiltinConstraintDef {
  id?: string;
  level?: string;
  rule?: string;
  message?: string;
  trigger?: unknown;
  description?: string;
}

function findBuiltinConstraint(id: string): BuiltinConstraintDef | null {
  // harness 1.10.0（ADR-0029）：IRON_LAWS/GUIDELINES/PROMPTS 三桶合并为 CONSTRAINTS 单桶
  return (CONSTRAINTS as Record<string, BuiltinConstraintDef>)[id] ?? null;
}

interface CmdResult { code: number; stdout: string; stderr: string }

/** spawn 外部命令，退出码归一化（非零退出不 reject；ENOENT/超时等 spawn 级错误并入 stderr）；env 增量合并进 process.env */
export function runCmd(cmd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<CmdResult> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 60_000, maxBuffer: 8 * 1024 * 1024, ...(env ? { env: { ...process.env, ...env } } : {}) }, (err, stdout, stderr) => {
      const exitCode = typeof (err as { code?: unknown } | null)?.code === 'number'
        ? (err as unknown as { code: number }).code
        : err ? 1 : 0;
      const spawnErr = err && typeof (err as { code?: unknown }).code !== 'number' ? String(err) : '';
      resolve({ code: exitCode, stdout: String(stdout), stderr: [String(stderr).trim(), spawnErr].filter(Boolean).join('\n') });
    });
  });
}

/** 约束类提案（retire/disable）经 harness 落盘后的观察元数据；already_* 幂等路径无 observation，以 fingerprintConfig 补当前 hash */
interface ConstraintApplyOutcome {
  targetPath: string;
  backupPath: string | null;
  detail: string;
  wrote: boolean;
  beforeContentHash: string | null;
  afterContentHash: string | null;
}

/**
 * #602 D1 + M3.3：retire 提案落点 —— #766 起直调 harness `retireConstraint` 库函数
 * （harness 5.1.0 公共面，替代旧 `constraints retire --yes` CLI spawn）。
 * config.yml 墓碑、constraint-retired-<id> 知识条目（consumptionMode:'signal'，飞轮
 * 唯一自动入水口）与写后双验证（生效集缩小 + 墓碑在场，失败恢复写前内容并返回
 * verify_failed）都由 harness 单侧完成——applier 禁止自写 config.yml 绕开。
 * 知识沉淀经 openKnowledgeStore 注入 FileKnowledgeStore(UNIFIED_KNOWLEDGE_DIR)，
 * 落唯一正本 ~/.studio/knowledge（ADR-0034 目录收编）。
 * 裸 disable（enabled:false 无墓碑）由 harness 接管补墓碑+沉淀（ADR-0032 决策 6.6），
 * 不会被幂等短路吞掉。
 */
async function applyConstraintRetire(
  proposal: EvolutionProposalData,
  paths: EvolutionPaths,
): Promise<ConstraintApplyOutcome> {
  const id = proposal.targetId;
  if (!findBuiltinConstraint(id)) {
    throw new Error(`cannot retire unknown constraint '${id}': 非内置约束（E1 retire 只处理 harness 内置 check 约束）`);
  }
  const reason = proposal.proposedText || proposal.rationale.split('\n')[0];
  const res = retireConstraint(paths.repoRoot, id, {
    reason,
    openKnowledgeStore: () => new FileKnowledgeStore({ baseDir: UNIFIED_KNOWLEDGE_DIR }),
    createBackup: true,
  });
  if (res.status === 'already_retired') {
    const fp = fingerprintConfig(paths.repoRoot);
    return {
      targetPath: fp.targetPath, backupPath: null,
      detail: `constraint '${id}' already retired (config.yml retired 墓碑)`,
      wrote: false, beforeContentHash: fp.hash, afterContentHash: fp.hash,
    };
  }
  if (res.status !== 'retired' || !res.observation) {
    throw new Error(`harness retireConstraint ${id} failed (${res.status})`);
  }
  const obs = res.observation;
  return {
    targetPath: obs.targetPath, backupPath: obs.backupPath,
    detail: `retired builtin constraint '${id}' via harness retireConstraint（含 constraint-retired-${id} 知识条目）`,
    wrote: true, beforeContentHash: obs.beforeHash, afterContentHash: obs.afterHash,
  };
}

/**
 * M3.2：disable 提案经 harness `disableConstraint` 落 enabled:false，无 retired 墓碑与
 * 知识沉淀。#766 起带 createBackup:true——写后验证与失败恢复归 harness，观察期备份
 * 元数据（observation）直接取自返回结果；applier 只保留 git 留痕。
 */
async function applyConstraintDisable(
  proposal: EvolutionProposalData,
  paths: EvolutionPaths,
): Promise<ConstraintApplyOutcome> {
  const id = proposal.targetId;
  if (!findBuiltinConstraint(id)) {
    throw new Error(`cannot disable unknown constraint '${id}': 非内置约束（E1 disable 只处理 harness 内置 check 约束）`);
  }
  const res = disableConstraint(paths.repoRoot, id, { createBackup: true });
  if (res.status === 'already_disabled' || res.status === 'already_retired') {
    const fp = fingerprintConfig(paths.repoRoot);
    const detail = res.status === 'already_retired' ? 'already retired' : 'already disabled';
    return {
      targetPath: fp.targetPath, backupPath: null,
      detail: `constraint '${id}' ${detail}`,
      wrote: false, beforeContentHash: fp.hash, afterContentHash: fp.hash,
    };
  }
  if (res.status !== 'disabled' || !res.observation) {
    throw new Error(`harness disableConstraint ${id} failed (${res.status})`);
  }
  const obs = res.observation;
  return {
    targetPath: obs.targetPath, backupPath: obs.backupPath,
    detail: `disabled builtin constraint '${id}' via harness disableConstraint`,
    wrote: true, beforeContentHash: obs.beforeHash, afterContentHash: obs.afterHash,
  };
}

/**
 * M3.5：config.yml 生效留痕 —— 立即自动 commit 直落当前分支（生产即 master）。
 * 只 add 目标单文件（harness 返回的 targetPath 经 path.relative 得出，绝不 `git add -A`）；
 * message 正文带提案号，trailer `Governance-Approved: EP-XXXX`（词表扩展出处：M3.5 口径，
 * 2026-09-21 人闸）。
 * 降级：无 git 环境 / 工作区冲突 / identity 缺失等失败 → warn 日志 + committed:false，
 * 不阻断生效结果（config 已生效是事实）；失败状态经 ApplyResult.trail 暴露给事件流。
 */
async function commitConfigTrail(repoRoot: string, targetPath: string, proposal: EvolutionProposalData): Promise<CommitTrail> {
  const relPath = path.relative(repoRoot, targetPath);
  try {
    const add = await runCmd('git', ['-C', repoRoot, 'add', '--', relPath]);
    if (add.code !== 0) throw new Error(`git add ${relPath} failed: ${(add.stderr || add.stdout).slice(0, 300)}`);
    const subject = `chore(evolution): ${proposal.constraintChange} constraint ${proposal.targetId} (${proposal.id})`;
    const body = `飞轮提案自动生效留痕：${proposal.id}（${proposal.constraintChange} ${proposal.targetId}）\n\nGovernance-Approved: ${proposal.id}`;
    const commit = await runCmd('git', ['-C', repoRoot, 'commit', '-m', subject, '-m', body]);
    if (commit.code !== 0) throw new Error(`git commit failed: ${(commit.stderr || commit.stdout).slice(0, 300)}`);
    const head = await runCmd('git', ['-C', repoRoot, 'rev-parse', 'HEAD']);
    return { committed: true, ...(head.code === 0 ? { sha: head.stdout.trim() } : {}) };
  } catch (err) {
    logger.warn('[Evolution] config.yml 生效留痕 commit 失败（不阻断生效结果）', { id: proposal.id, error: String(err) });
    return { committed: false, error: String(err) };
  }
}

/**
 * 替换 role yaml 的 `persona:` 字段（文本级）。
 * 覆盖三种形态：块标量（`persona: |`）、行内值、缺失（尾部追加）。
 * 写入统一用 `persona: |-`（strip 模式）——加载后 persona 与 proposedText 精确相等，
 * 不带块标量默认保留的尾部换行。
 * 导出以便测试。
 */
export function replacePersonaBlock(content: string, newPersona: string): string {
  const lines = content.split('\n');
  const idx = lines.findIndex(l => /^persona:/.test(l));
  const block = newPersona.replace(/\s+$/, '').split('\n').map(l => (l.length ? `  ${l}` : ''));
  if (idx === -1) {
    const out = [...lines];
    while (out.length && out[out.length - 1].trim() === '') out.pop();
    out.push('', 'persona: |-', ...block, '');
    return out.join('\n');
  }
  if (/^persona:\s*[|>]/.test(lines[idx])) {
    // 块标量：吞掉后续缩进行/空行，头部归一为 |-
    let end = idx + 1;
    while (end < lines.length && (lines[end].startsWith(' ') || lines[end].trim() === '')) end++;
    lines.splice(idx, end - idx, 'persona: |-', ...block);
    return lines.join('\n');
  }
  // 行内形态 → 转为块标量
  lines.splice(idx, 1, 'persona: |-', ...block);
  return lines.join('\n');
}

async function applyRolePreset(
  proposal: EvolutionProposalData,
  rolesDir: string,
  agentProfiles?: EvolutionAgentProfilePort,
): Promise<{ targetPath: string; backupPath: string | null; detail: string; profileSnapshots?: ProfileSnapshot[] }> {
  if (/[/\\]/.test(proposal.targetId) || proposal.targetId.includes('..')) {
    throw new Error(`invalid role id: ${proposal.targetId}`);
  }
  const targetProfileIds = [...new Set(proposal.targetProfileIds ?? [])];
  if (targetProfileIds.length > 0 && !agentProfiles) {
    throw new Error('role preset targets existing AgentProfiles but no FileStore was provided');
  }
  const targetPath = path.join(rolesDir, `${proposal.targetId}.yaml`);
  if (!fs.existsSync(targetPath)) throw new Error(`role preset not found: ${targetPath}`);
  const backupPath = await backupFile(targetPath);
  const content = fs.readFileSync(targetPath, 'utf-8');
  const next = replacePersonaBlock(content, proposal.proposedText);
  const profileSnapshots: ProfileSnapshot[] = [];
  try {
    fs.writeFileSync(targetPath, next, 'utf-8');
    // 写后校验：YAML 可解析且 persona 生效；失败则恢复备份
    const parsed = yaml.load(fs.readFileSync(targetPath, 'utf-8')) as { persona?: string } | null;
    if (!parsed || typeof parsed.persona !== 'string' || !parsed.persona.includes(proposal.proposedText.trim().split('\n')[0])) {
      throw new Error('persona verification mismatch');
    }
    // 默认只改 preset（未来 create 才读取）；既有档案必须显式点名并随同一提案审批。
    for (const id of targetProfileIds) {
      const profile = await agentProfiles!.getPersona(id);
      if (!profile) throw new Error(`target AgentProfile not found: ${id}`);
      profileSnapshots.push({ id, ...(profile.persona !== undefined ? { persona: profile.persona } : {}) });
      await agentProfiles!.setPersona(id, proposal.proposedText);
      if ((await agentProfiles!.getPersona(id))?.persona !== proposal.proposedText) {
        throw new Error(`AgentProfile verification mismatch: ${id}`);
      }
    }
  } catch (err) {
    for (const snapshot of profileSnapshots) {
      await agentProfiles!.setPersona(snapshot.id, snapshot.persona);
    }
    if (backupPath) fs.copyFileSync(backupPath, targetPath);
    throw new Error(`role preset apply failed verification, restored backup: ${String(err)}`);
  }
  return {
    targetPath,
    backupPath,
    detail: `replaced persona of role '${proposal.targetId}'`,
    ...(targetProfileIds.length > 0 ? { profileSnapshots } : {}),
  };
}

async function applyPromptTemplate(proposal: EvolutionProposalData): Promise<{ targetPath: string; backupPath: string | null; detail: string }> {
  if (/[/\\]/.test(proposal.targetId) || proposal.targetId.includes('..')) {
    throw new Error(`invalid template id: ${proposal.targetId}`);
  }
  const dir = resolvePromptOverridesDir();
  await fs.promises.mkdir(dir, { recursive: true });
  const targetPath = path.join(dir, `${proposal.targetId}.md`);
  const backupPath = await backupFile(targetPath);
  await fs.promises.writeFile(targetPath, proposal.proposedText, 'utf-8');
  try {
    if (await fs.promises.readFile(targetPath, 'utf-8') !== proposal.proposedText) {
      throw new Error('prompt override verification mismatch');
    }
  } catch (err) {
    if (backupPath) await fs.promises.copyFile(backupPath, targetPath);
    else await fs.promises.rm(targetPath, { force: true });
    throw new Error(`prompt override apply failed verification, restored backup: ${String(err)}`);
  }
  return { targetPath, backupPath, detail: `wrote prompt override for '${proposal.targetId}'` };
}

type ApplyWriteResult = Omit<ApplyResult, 'targetRevision' | 'beforeContentHash' | 'afterContentHash'> & {
  /** 约束类提案由 harness observation / fingerprintConfig 提供（#766）；其他 targetType 由 applyProposal 现算 */
  beforeContentHash?: string | null;
  afterContentHash?: string | null;
};

async function applyProposalContent(
  proposal: EvolutionProposalData,
  paths: EvolutionPaths,
  options?: ApplyOptions,
): Promise<ApplyWriteResult> {
  switch (proposal.targetType) {
    case 'iron-law':
    case 'guideline': {
      // #602 D1：retire/disable 落点 = .harness/config.yml；#766 起直调 harness 库函数。
      const applied = proposal.constraintChange === 'retire'
        ? await applyConstraintRetire(proposal, paths)
        : proposal.constraintChange === 'disable'
          ? await applyConstraintDisable(proposal, paths)
          : null;
      if (applied) {
        // M3.5：生效后立即自动 commit 留痕（幂等未写文件 → 无 commit）；失败降级不阻断
        const trail = applied.wrote ? await commitConfigTrail(paths.repoRoot, applied.targetPath, proposal) : undefined;
        return {
          targetPath: applied.targetPath, backupPath: applied.backupPath, detail: applied.detail,
          beforeContentHash: applied.beforeContentHash, afterContentHash: applied.afterContentHash,
          ...(trail ? { trail } : {}),
        };
      }
      // M3.2 动作集收敛：词表只剩 retire/disable；存量历史提案（message/new-entry/
      // exception）在 harness 1.10.0（ADR-0029 决策 4）后无生效落点——落笔前拒绝，
      // service 层保持 status='approved' + APPLY_FAILED 可重试。
      throw new Error(
        `约束类提案（${proposal.targetType}/${String(proposal.constraintChange ?? 'message')}）落点已退役：` +
        `harness 1.10.0 起仅 retire/disable 有真实落点（config.yml），文案/例外类变更无消费端。`,
      );
    }
    case 'prompt-template':
      return applyPromptTemplate(proposal);
    case 'role-preset':
      return applyRolePreset(
        proposal,
        paths.rolesDir,
        options?.agentProfiles ?? (proposal.targetProfileIds?.length ? await evolutionAgentProfilePort() : undefined),
      );
    default:
      throw new Error(`unknown targetType: ${proposal.targetType}`);
  }
}

/** 生效一个已批准的提案。抛出即失败（service 层保持 status='approved' 供重试）。 */
export async function applyProposal(
  proposal: EvolutionProposalData,
  paths: EvolutionPaths,
  options?: ApplyOptions,
): Promise<ApplyResult> {
  const isConfigTarget = proposal.targetType === 'iron-law' || proposal.targetType === 'guideline';
  const targetPath = resolveTargetPath(proposal, paths);
  // 约束类落点的写前 hash 由 harness observation / fingerprintConfig 提供（#766）；
  // 其他 targetType 仍在写前现算
  const localBeforeHash = isConfigTarget ? undefined : hashFile(targetPath);
  const result = await applyProposalContent(proposal, paths, options);
  const beforeContentHash = isConfigTarget ? (result.beforeContentHash ?? null) : (localBeforeHash ?? null);
  const afterContentHash = isConfigTarget ? result.afterContentHash : hashFile(result.targetPath);
  if (!afterContentHash) throw new Error(`applied target is missing after write: ${result.targetPath}`);
  const head = await runCmd('git', ['-C', paths.repoRoot, 'rev-parse', 'HEAD']);
  return {
    ...result,
    // 非 Git 目录以生效内容 SHA-256 作为 revision，禁止留下不可追溯的 null。
    targetRevision: head.code === 0 ? head.stdout.trim() : afterContentHash,
    beforeContentHash,
    afterContentHash,
  };
}

/**
 * 观察期恶化后的幂等恢复；若生效后目标被第三方改动则拒绝覆盖。
 * iron-law/guideline（config.yml 落点）走 harness `restoreConfig`（#766）：
 * restored / already_before 为成功，refused_drift / verify_failed 抛错；
 * 其他 targetType 保持本地 fs 恢复逻辑。
 */
export async function rollbackProposal(
  proposal: EvolutionProposalData,
  paths: EvolutionPaths,
  options?: ApplyOptions,
): Promise<void> {
  const observation = proposal.observation;
  if (!observation) throw new Error(`proposal has no observation: ${proposal.id}`);
  if (proposal.targetType === 'iron-law' || proposal.targetType === 'guideline') {
    const res = restoreConfig(paths.repoRoot, {
      beforeHash: observation.beforeContentHash,
      afterHash: observation.afterContentHash,
      backupPath: observation.backupPath,
    });
    if (res.status === 'refused_drift') {
      throw new Error(`rollback refused: target changed after evolution apply: ${res.targetPath}`);
    }
    if (res.status !== 'restored' && res.status !== 'already_before') {
      throw new Error(`rollback verification mismatch: ${res.targetPath} (restoreConfig: ${res.status})`);
    }
    return;
  }
  const targetPath = resolveTargetPath(proposal, paths);
  const currentHash = hashFile(targetPath);
  if (currentHash === observation.afterContentHash) {
    if (observation.backupPath) await fs.promises.copyFile(observation.backupPath, targetPath);
    else await fs.promises.rm(targetPath, { force: true });
  } else if (currentHash !== observation.beforeContentHash) {
    throw new Error(`rollback refused: target changed after evolution apply: ${targetPath}`);
  }
  if (hashFile(targetPath) !== observation.beforeContentHash) {
    throw new Error(`rollback verification mismatch: ${targetPath}`);
  }
  const agentProfiles = options?.agentProfiles
    ?? (observation.profileSnapshots?.length ? await evolutionAgentProfilePort() : undefined);
  for (const snapshot of observation.profileSnapshots ?? []) {
    if (!agentProfiles) throw new Error(`rollback requires FileStore for AgentProfile ${snapshot.id}`);
    await agentProfiles.setPersona(snapshot.id, snapshot.persona);
    if ((await agentProfiles.getPersona(snapshot.id))?.persona !== snapshot.persona) {
      throw new Error(`AgentProfile rollback verification mismatch: ${snapshot.id}`);
    }
  }
}
