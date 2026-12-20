import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';

/** 宿主接触 Agent 仓库时使用的固定 Git 配置覆盖；不改变调用方的业务 argv。 */
const TRUSTED_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ['core.hooksPath', '/dev/null'],
  ['core.fsmonitor', 'false'],
  ['gc.auto', '0'],
  ['credential.helper', ''],
  ['core.askPass', 'false'],
  ['core.gitProxy', 'false'],
  ['core.sshCommand', 'false'],
  ['http.proxy', ''],
  ['core.editor', 'false'],
  ['sequence.editor', 'false'],
  ['commit.gpgSign', 'false'],
  ['merge.gpgSign', 'false'],
  ['tag.gpgSign', 'false'],
  ['submodule.recurse', 'false'],
];

export function trustedAgentGitArgs(args: string[]): string[] {
  return [
    '--no-optional-locks',
    '--no-pager',
    ...TRUSTED_CONFIG.flatMap(([key, value]) => ['-c', `${key}=${value}`]),
    ...args,
    ...(args[0] === 'diff' || args[2] === 'diff' ? ['--no-ext-diff', '--no-textconv'] : []),
  ];
}

export function trustedAgentGitEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    // 不继承宿主凭证、代理或 Git helper；本地操作只需可执行文件搜索路径。
    PATH: source.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    GIT_EDITOR: 'false',
    EDITOR: 'false',
    VISUAL: 'false',
    GIT_SEQUENCE_EDITOR: 'false',
    GIT_TERMINAL_PROMPT: '0',
    GIT_MERGE_AUTOEDIT: 'no',
    GIT_ASKPASS: 'false',
    SSH_ASKPASS: 'false',
  };
}

const EXTERNAL_CONFIG_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  merge: new Set(['driver']),
  filter: new Set(['clean', 'smudge', 'process']),
  diff: new Set(['command', 'textconv']),
};

async function gitConfigPaths(repo: string): Promise<string[]> {
  const pointer = path.join(repo, '.git');
  let stat;
  try { stat = await lstat(pointer); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  if (stat.isDirectory()) return [path.join(pointer, 'config'), path.join(pointer, 'config.worktree')];
  if (!stat.isFile()) throw new Error('Agent 仓库 .git 必须是标准目录或 linked-worktree pointer');
  const content = await readFile(pointer, 'utf8');
  const match = content.match(/^gitdir:\s*(.+)$/m);
  if (!match) throw new Error('Agent 仓库 git pointer 无效');
  const gitDir = path.resolve(repo, match[1].trim());
  const commonDir = path.dirname(path.dirname(gitDir));
  if (path.basename(path.dirname(gitDir)) !== 'worktrees' || path.basename(commonDir) !== '.git') {
    throw new Error('Agent 仓库 linked-worktree 布局不受信');
  }
  return [path.join(commonDir, 'config'), path.join(gitDir, 'config.worktree')];
}

async function assertConfigHasNoExternalExecution(file: string): Promise<void> {
  let content: string;
  try { content = await readFile(file, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  let section = '';
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const sectionMatch = line.match(/^\[([^\]]+)\]/);
    if (sectionMatch) {
      section = sectionMatch[1].trim().split(/\s+/, 1)[0].split('.', 1)[0].toLowerCase();
      continue;
    }
    const key = line.match(/^([A-Za-z][A-Za-z0-9-]*)(?:\s*=|\s|$)/)?.[1].toLowerCase();
    if (!key) continue;
    // 本地 include 可把执行配置藏到其他文件；可信边界内不递归解析，直接拒绝。
    if ((section === 'include' || section === 'includeif') && key === 'path') {
      throw new Error(`Agent 仓库 Git 配置包含不受支持的 include，已拒绝: ${file}`);
    }
    if (EXTERNAL_CONFIG_KEYS[section]?.has(key)) {
      throw new Error(`Agent 仓库 Git 配置包含外部执行项，已拒绝: ${section}.${key}`);
    }
  }
}

/** 所有 Agent 仓库 Git 调用都拒绝任意命名的外部 driver/filter；正常本地配置保持可用。 */
export async function assertTrustedAgentGitConfig(args: string[], cwd = process.cwd()): Promise<void> {
  const repo = args[0] === '-C' ? path.resolve(cwd, args[1]) : path.resolve(cwd);
  for (const file of await gitConfigPaths(repo)) await assertConfigHasNoExternalExecution(file);
}
