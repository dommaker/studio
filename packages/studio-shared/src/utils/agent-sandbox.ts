import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { createHash, randomBytes } from 'node:crypto';
import { issueAgentServiceIdentity, revokeAgentServiceIdentity } from './agent-identity';
import { resolveProviderDefinition } from '../providers';

export interface AgentEgressRule {
  host: string;
  ports: number[];
}

export interface AgentSandboxOptions {
  command: string;
  worktree: string;
  /** 服务端已校验的 linked-worktree 母仓 .git；无此凭证时 linked worktree fail-closed。 */
  gitCommonDir?: string;
  provider: string;
  executionId: string;
  env: NodeJS.ProcessEnv;
  egress?: AgentEgressRule[];
  /** 运行时知识目录；每次执行以规范化 per-run 快照只读挂载到同一 canonical 路径。 */
  knowledgeDir?: string;
  /** #767：文档工单的写白名单（worktree 相对路径）；提供后其余工作区只读。 */
  writeScope?: { files: string[]; directories: string[] };
  /**
   * 冲突解决专用 profile：仅允许在一次性 linked worktree 内编辑源码并写入 objects 与私有 gitDir；
   * 共享 common-dir 的 refs/packed-refs/logs 保持只读，不能推进最终目标分支或任何共享 ref。
   */
  profile?: 'conflict-resolution';
  ttlMs?: number;
  platform?: NodeJS.Platform;
  /** Deterministic failure seam for rollback tests; production callers omit it. */
  faultInjector?: (stage: 'after-identity' | 'broker-listen' | 'broker-chmod' | 'after-broker') => void;
}

export interface AgentSandboxHandle {
  command: string;
  env: NodeJS.ProcessEnv;
  dispose: () => Promise<void>;
}

const AGENT_UID = 65534;
const AGENT_GID = 65534;
const DEFAULT_PROVIDER_HOSTS: Readonly<Record<string, string[]>> = {
  claude: ['api.anthropic.com'],
  kimi: ['api.moonshot.cn', 'api.moonshot.ai'],
  codex: ['api.openai.com'],
  opencode: ['api.openai.com', 'api.anthropic.com', 'generativelanguage.googleapis.com', 'api.deepseek.com', 'api.moonshot.cn', 'openrouter.ai'],
};

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

function isLoopbackHost(host: string): boolean {
  const normalized = normalizeHost(host);
  return normalized === 'localhost' || normalized === '::1' || normalized.startsWith('127.');
}

function ruleMap(rules: AgentEgressRule[]): Map<string, Set<number>> {
  const result = new Map<string, Set<number>>();
  for (const rule of rules) {
    const host = normalizeHost(rule.host);
    if (!host) continue;
    const ports = result.get(host) ?? new Set<number>();
    for (const port of rule.ports) {
      if (Number.isInteger(port) && port > 0 && port <= 65535) ports.add(port);
    }
    result.set(host, ports);
  }
  return result;
}

function addUrlRule(rules: AgentEgressRule[], raw: string | undefined, defaultPort = 443): void {
  if (!raw) return;
  try {
    const url = new URL(raw.includes('://') ? raw : `https://${raw}`);
    rules.push({ host: url.hostname, ports: [url.port ? Number(url.port) : url.protocol === 'http:' ? 80 : defaultPort] });
  } catch { /* malformed operator config is not an allow rule */ }
}

export function resolveAgentEgress(provider: string, source: NodeJS.ProcessEnv = process.env): AgentEgressRule[] {
  const rules: AgentEgressRule[] = [
    { host: 'registry.npmjs.org', ports: [443] },
    { host: 'github.com', ports: [443] },
    { host: 'api.github.com', ports: [443] },
    ...(DEFAULT_PROVIDER_HOSTS[provider] ?? []).map(host => ({ host, ports: [443] })),
  ];
  const providerUrls = provider === 'claude'
    ? [source.ANTHROPIC_BASE_URL]
    : provider === 'kimi'
      ? [source.KIMI_BASE_URL, source.MOONSHOT_BASE_URL]
      : provider === 'codex'
        ? [source.OPENAI_BASE_URL]
        : provider === 'opencode'
          ? [source.OPENAI_BASE_URL, source.ANTHROPIC_BASE_URL, source.DEEPSEEK_BASE_URL, source.MOONSHOT_BASE_URL]
          : [];
  for (const url of providerUrls) addUrlRule(rules, url);
  const callback = source.STUDIO_AGENT_CALLBACK_URL ?? source.STUDIO_MCP_URL ?? 'http://localhost:13101';
  addUrlRule(rules, callback, 80);
  for (const entry of (source.STUDIO_AGENT_EGRESS_HOSTS ?? '').split(',')) addUrlRule(rules, entry.trim());
  return [...ruleMap(rules)].map(([host, ports]) => ({ host, ports: [...ports] }));
}

interface PermissionSnapshot {
  target: string;
  uid: number;
  gid: number;
  mode: number;
}

function restorePermissionSnapshots(snapshots: PermissionSnapshot[]): void {
  const errors: unknown[] = [];
  for (const original of [...snapshots].reverse()) {
    try {
      const current = fs.lstatSync(original.target);
      if (current.isSymbolicLink()) continue;
      fs.chownSync(original.target, original.uid, original.gid);
      fs.chmodSync(original.target, original.mode);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, 'failed to restore Agent worktree permissions');
}

/** Temporarily grant only gid 65534 write access. */
function prepareWorktreePermissions(worktree: string, snapshots: PermissionSnapshot[] = []): () => void {
  const restore = (): void => restorePermissionSnapshots(snapshots);
  const walk = (target: string): void => {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) return;
    snapshots.push({ target, uid: stat.uid, gid: stat.gid, mode: stat.mode & 0o7777 });
    if (stat.isDirectory()) {
      fs.chownSync(target, stat.uid, AGENT_GID);
      fs.chmodSync(target, (stat.mode & 0o7777) | 0o2770);
      for (const entry of fs.readdirSync(target)) {
        // Git 元数据由独立的只读/提交 capability 管理，不能随源码目录一起放开。
        if (target === worktree && entry === '.git') continue;
        walk(path.join(target, entry));
      }
      return;
    }
    const groupExecute = (stat.mode & 0o100) >> 3;
    fs.chownSync(target, stat.uid, AGENT_GID);
    fs.chmodSync(target, (stat.mode & 0o7777) | 0o660 | groupExecute);
  };
  try {
    walk(worktree);
  } catch (error) {
    try { restore(); } catch { /* preserve the preparation failure */ }
    throw error;
  }
  return restore;
}

interface SharedPermissionState {
  owners: Record<string, number>;
  snapshots: PermissionSnapshot[];
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function permissionControlDir(commonDir: string): string {
  const key = createHash('sha256').update(commonDir).digest('hex');
  // bwrap 的 /tmp 是独立 tmpfs；宿主控制目录对 Agent 不可见，快照不能被篡改。
  return path.join(os.tmpdir(), 'studio-agent-permissions', key);
}

async function withCommonPermissionLock(commonDir: string, callback: () => Promise<void> | void): Promise<void> {
  const controlDir = permissionControlDir(commonDir);
  fs.mkdirSync(controlDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(controlDir, 0o700);
  // 内核释放锁，不存在 stale-owner 回收竞态；短临界区只保护引用计数和权限快照。
  const child = spawn('/usr/bin/flock', [path.join(controlDir, 'lock'), '-c', 'printf locked; cat'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.stdout.once('data', () => resolve());
    child.once('exit', code => reject(new Error(`flock exited ${code}: ${stderr}`)));
  });
  try {
    await callback();
  } finally {
    child.stdin.end();
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', code => code === 0 ? resolve() : reject(new Error(`flock release failed ${code}: ${stderr}`)));
    });
  }
}

function sharedPermissionStatePath(commonDir: string): string {
  return path.join(permissionControlDir(commonDir), 'state.json');
}

function readSharedPermissionState(commonDir: string): SharedPermissionState {
  try {
    return JSON.parse(fs.readFileSync(sharedPermissionStatePath(commonDir), 'utf8')) as SharedPermissionState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { owners: {}, snapshots: [] };
    throw error;
  }
}

function writeSharedPermissionState(commonDir: string, state: SharedPermissionState): void {
  const file = sharedPermissionStatePath(commonDir);
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(temporary, file);
}

/** Cross-process reference counting keeps only the explicit commit targets writable until the last handle exits. */
async function acquireSharedGitPermissions(commonDir: string, targets: string[]): Promise<() => Promise<void>> {
  const state = readSharedPermissionState(commonDir);
  const addedSnapshots: PermissionSnapshot[] = [];
  try {
    await withCommonPermissionLock(commonDir, () => {
      Object.assign(state, readSharedPermissionState(commonDir));
      for (const [pid, count] of Object.entries(state.owners)) {
        if (!pidAlive(Number(pid)) || count <= 0) delete state.owners[pid];
      }
      if (Object.keys(state.owners).length === 0) {
        if (state.snapshots.length) restorePermissionSnapshots(state.snapshots);
        state.snapshots = [];
      }
      const knownTargets = new Set(state.snapshots.map(snapshot => snapshot.target));
      for (const target of targets) {
        if (knownTargets.has(target) || !fs.existsSync(target)) continue;
        const added: PermissionSnapshot[] = [];
        prepareWorktreePermissions(target, added);
        state.snapshots.push(...added);
        addedSnapshots.push(...added);
        knownTargets.add(target);
      }
      state.owners[process.pid] = (state.owners[process.pid] ?? 0) + 1;
      writeSharedPermissionState(commonDir, state);
    });
  } catch (error) {
    if (addedSnapshots.length) restorePermissionSnapshots(addedSnapshots);
    throw error;
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    await withCommonPermissionLock(commonDir, () => {
      const state = readSharedPermissionState(commonDir);
      const count = state.owners[process.pid] ?? 0;
      if (count <= 1) delete state.owners[process.pid];
      else state.owners[process.pid] = count - 1;
      if (Object.keys(state.owners).length === 0) {
        restorePermissionSnapshots(state.snapshots);
        fs.rmSync(sharedPermissionStatePath(commonDir), { force: true });
      } else {
        writeSharedPermissionState(commonDir, state);
      }
    });
  };
}

function assertSupported(opts: Pick<AgentSandboxOptions, 'worktree' | 'platform'>): string {
  if ((opts.platform ?? process.platform) !== 'linux') {
    throw new Error(`unsupported Agent sandbox platform: ${opts.platform ?? process.platform}; refusing unsandboxed spawn`);
  }
  if (process.getuid?.() !== 0) {
    throw new Error('Linux Agent sandbox requires root to establish an independent OS identity; refusing unsandboxed spawn');
  }
  const worktree = fs.realpathSync(opts.worktree);
  if (!fs.statSync(worktree).isDirectory() || worktree === path.parse(worktree).root || worktree === os.homedir() || worktree === '/tmp') {
    throw new Error(`unsafe Agent worktree: ${worktree}`);
  }
  return worktree;
}

interface GitLayout {
  commonDir: string;
  gitDir: string;
  linked: boolean;
}

function resolveGitLayout(worktree: string, trustedCommonDir?: string): GitLayout | null {
  const pointer = path.join(worktree, '.git');
  if (!fs.existsSync(pointer)) return null;
  const stat = fs.lstatSync(pointer);
  if (stat.isDirectory()) {
    const gitDir = fs.realpathSync(pointer);
    return { commonDir: gitDir, gitDir, linked: false };
  }
  if (!stat.isFile()) throw new Error(`unsafe Agent worktree git pointer: ${pointer}`);
  const match = fs.readFileSync(pointer, 'utf8').match(/^gitdir:\s*(.+)$/m);
  if (!match) throw new Error(`unsafe Agent worktree git pointer: ${pointer}`);
  const gitDir = fs.realpathSync(path.resolve(worktree, match[1].trim()));
  const commonDir = path.dirname(path.dirname(gitDir));
  // 只接受 Git 标准 linked-worktree 布局，拒绝被改写成任意宿主目录的 pointer。
  if (path.basename(path.dirname(gitDir)) !== 'worktrees'
    || path.basename(gitDir) !== path.basename(worktree)
    || path.basename(commonDir) !== '.git') {
    throw new Error(`unsafe Agent worktree git common dir: ${gitDir}`);
  }
  if (!trustedCommonDir) throw new Error('linked worktree requires a trusted git common dir');
  const resolved = fs.realpathSync(commonDir);
  if (resolved !== fs.realpathSync(trustedCommonDir)) {
    throw new Error(`untrusted Agent worktree git common dir: ${resolved}`);
  }
  return { commonDir: resolved, gitDir, linked: true };
}

function gitCommitWriteTargets(layout: GitLayout, conflictResolutionOnly = false): string[] {
  return [
    path.join(layout.commonDir, 'objects'),
    ...(conflictResolutionOnly ? [] : [
      path.join(layout.commonDir, 'refs'),
      path.join(layout.commonDir, 'logs'),
    ]),
    layout.gitDir,
  ].filter(target => fs.existsSync(target));
}

async function prepareSandboxPermissions(
  worktree: string,
  layout: GitLayout | null,
  conflictResolutionOnly = false,
): Promise<() => Promise<void>> {
  const restoreWorktree = prepareWorktreePermissions(worktree);
  if (!layout?.linked) return async () => restoreWorktree();
  let releaseCommon: (() => Promise<void>) | undefined;
  try {
    releaseCommon = await acquireSharedGitPermissions(layout.commonDir, gitCommitWriteTargets(layout, conflictResolutionOnly));
  } catch (error) {
    restoreWorktree();
    throw error;
  }
  return async () => {
    let failure: unknown;
    try { await releaseCommon(); } catch (error) { failure = error; }
    try { restoreWorktree(); } catch (error) { failure ??= error; }
    if (failure) throw failure;
  };
}

function findExecutableCandidate(binary: string, pathEnv: string | undefined): string | null {
  if (binary.includes('/')) return fs.existsSync(binary) ? binary : null;
  for (const dir of (pathEnv ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binary);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch { /* try the next PATH entry */ }
  }
  return null;
}

function findExecutable(binary: string, pathEnv: string | undefined): string | null {
  const candidate = findExecutableCandidate(binary, pathEnv);
  return candidate ? fs.realpathSync(candidate) : null;
}

function hasNodeShebang(file: string): boolean {
  const descriptor = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(256);
    const bytesRead = fs.readSync(descriptor, buffer as Uint8Array, 0, buffer.length, 0);
    const firstLine = buffer.toString('utf8', 0, bytesRead).split(/\r?\n/, 1)[0];
    return /^#!\s*(?:(?:\S*\/)?node|(?:\S*\/)?env\s+(?:-S\s+)?node)(?:\s|$)/.test(firstLine);
  } finally {
    fs.closeSync(descriptor);
  }
}

function resolvePnpmEntrypoint(sourcePath: string | undefined): string | null {
  const binary = findExecutable('pnpm', sourcePath);
  if (!binary) throw new Error('cannot resolve pnpm for verification sandbox');
  if (!binary.includes(`${path.sep}corepack${path.sep}`)) return hasNodeShebang(binary) ? binary : null;
  // Corepack shim 会在新的隔离 HOME 中解析/下载版本；直接使用宿主已安装的固定 pnpm。
  const installed = path.resolve(path.dirname(binary), '..', '..', 'pnpm', 'bin', 'pnpm.cjs');
  if (!fs.existsSync(installed)) throw new Error('cannot resolve installed pnpm entrypoint for verification sandbox');
  return fs.realpathSync(installed);
}

function addExecutableMounts(args: string[], provider: string | null, sourcePath: string | undefined, worktree: string): void {
  const seen = new Set<string>();
  const mount = (source: string): void => {
    if (seen.has(source) || source.startsWith('/usr/') || source === '/usr') return;
    seen.add(source);
    if (!source.startsWith(worktree + path.sep)) addParentAccess(args, source);
    args.push('--ro-bind', source, source);
  };
  const binaries = provider === null ? ['pnpm'] : resolveProviderDefinition(provider).binaries;
  const binaryCandidate = binaries.map(candidate => findExecutableCandidate(candidate, sourcePath)).find(Boolean);
  const binary = binaryCandidate ? fs.realpathSync(binaryCandidate) : null;
  if (binaryCandidate && binary && binaryCandidate !== binary) {
    // nvm 等安装器把 claude 这类 CLI 放成 bin/<name> → ../lib/node_modules/... 的符号链接。
    // 只挂 realpath 目标时，PATH 里的入口名在沙箱内不存在（which 可见、spawn 报 command not found）。
    mount(path.dirname(binaryCandidate));
  }
  if (binary) {
    const marker = `${path.sep}node_modules${path.sep}`;
    const index = binary.indexOf(marker);
    if (index < 0) {
      mount(binary);
    } else {
      const after = binary.slice(index + marker.length).split(path.sep);
      const packageParts = after[0]?.startsWith('@') ? 2 : 1;
      mount(binary.slice(0, index + marker.length) + after.slice(0, packageParts).join(path.sep));
    }
  }
  const node = fs.realpathSync(process.execPath);
  if (node.includes(`${path.sep}.nvm${path.sep}`)) {
    const versionBin = path.dirname(node);
    mount(path.dirname(versionBin));
  } else {
    mount(node);
  }
}

function nodeModulesPackageRoot(file: string): string | null {
  const marker = `${path.sep}node_modules${path.sep}`;
  const index = file.lastIndexOf(marker);
  if (index < 0) return null;
  const parts = file.slice(index + marker.length).split(path.sep);
  const packageParts = parts[0]?.startsWith('@') ? 2 : 1;
  if (parts.length < packageParts) return null;
  return file.slice(0, index + marker.length) + parts.slice(0, packageParts).join(path.sep);
}

/** Mount the actual provider-hook shim and only its production dependency closure. */
function addHarnessMounts(args: string[], worktree: string): void {
  const seen = new Set<string>();
  const mountPackage = (packageRoot: string): void => {
    if (seen.has(packageRoot)) return;
    seen.add(packageRoot);
    if (!packageRoot.startsWith(worktree + path.sep)) addParentAccess(args, packageRoot);
    args.push('--ro-bind', packageRoot, packageRoot);
    const manifest = path.join(packageRoot, 'package.json');
    let dependencies: string[] = [];
    try {
      const parsed = JSON.parse(fs.readFileSync(manifest, 'utf8')) as { dependencies?: Record<string, string> };
      dependencies = Object.keys(parsed.dependencies ?? {});
    } catch { return; }
    const requireFromPackage = createRequire(manifest);
    for (const dependency of dependencies) {
      try {
        const dependencyRoot = nodeModulesPackageRoot(fs.realpathSync(requireFromPackage.resolve(dependency)));
        if (dependencyRoot) mountPackage(dependencyRoot);
      } catch { /* optional runtime paths fail when the shim actually loads them */ }
    }
  };
  const harnessEntry = require.resolve('@dommaker/harness');
  const harnessRoot = nodeModulesPackageRoot(fs.realpathSync(harnessEntry));
  if (!harnessRoot) throw new Error('cannot resolve @dommaker/harness package root for Agent sandbox');
  mountPackage(harnessRoot);
}

function addParentAccess(args: string[], destination: string): void {
  const skipped = new Set(['/', '/tmp', '/usr', '/bin', '/etc', '/lib', '/lib64', '/proc', '/dev', '/run']);
  for (let parent = path.dirname(destination); parent !== path.dirname(parent); parent = path.dirname(parent)) {
    if (skipped.has(parent)) continue;
    args.push('--dir', parent, '--chmod', '755', parent);
  }
}

/**
 * Give the sandboxed CLI a private copy of the config files it normally reads
 * from the user's home. The CLI owns their meaning; Studio never parses or
 * validates provider settings or credentials. Copying also makes files that
 * are 0600 under the host user readable by the low-privileged agent UID and
 * keeps any CLI writes away from the host config.
 */
function addCredentialMounts(args: string[], provider: string, home: string, sandboxHome: string): void {
  const workspace = path.dirname(path.dirname(sandboxHome));
  const copyFile = (source: string, destination: string): void => {
    try {
      const stat = fs.statSync(source);
      if (!stat.isFile()) return;
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.copyFileSync(source, destination);
      fs.chmodSync(destination, stat.mode & 0o111 ? 0o755 : 0o644);
    } catch { /* best-effort, same as the previous --ro-bind-try mounts */ }
  };
  const copyTopLevelFiles = (sourceDir: string, destinationDir: string): void => {
    let entries: string[];
    try { entries = fs.readdirSync(sourceDir); } catch { return; }
    for (const entry of entries) copyFile(path.join(sourceDir, entry), path.join(destinationDir, entry));
  };
  const mount = (source: string, destination: string): void => {
    if (!destination.startsWith(workspace + path.sep)) addParentAccess(args, destination);
    args.push('--ro-bind-try', source, destination);
  };
  if (provider === 'claude') {
    copyTopLevelFiles(path.join(home, '.claude'), path.join(sandboxHome, '.claude'));
    copyFile(path.join(home, '.claude.json'), path.join(sandboxHome, '.claude.json'));
  } else if (provider === 'codex') {
    copyTopLevelFiles(path.join(home, '.codex'), path.join(sandboxHome, '.codex'));
  } else if (provider === 'kimi') {
    // Per-worktree config links only these provider-auth directories to the host.
    mount(path.join(home, '.kimi-code/credentials'), path.join(home, '.kimi-code/credentials'));
    mount(path.join(home, '.kimi-code/oauth'), path.join(home, '.kimi-code/oauth'));
  } else if (provider === 'opencode') {
    copyTopLevelFiles(path.join(home, '.config/opencode'), path.join(sandboxHome, '.config/opencode'));
    copyFile(path.join(home, '.local/share/opencode/auth.json'), path.join(sandboxHome, '.local/share/opencode/auth.json'));
  }
}

interface Broker {
  socketPath: string;
  directory: string;
  close: () => Promise<void>;
}

async function startEgressBroker(rules: AgentEgressRule[], brokerMarker: string, deniedConnectHosts: string[], faultInjector?: AgentSandboxOptions['faultInjector']): Promise<Broker> {
  const allowed = ruleMap(rules);
  const connectDenied = new Set(deniedConnectHosts.map(normalizeHost));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-agent-broker-'));
  const socketPath = path.join(directory, 'egress.sock');
  const sockets = new Set<net.Socket>();
  const isAllowed = (host: string, port: number): boolean => allowed.get(normalizeHost(host))?.has(port) === true;
  const server = net.createServer(client => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    let header = '';
    const onData = (chunk: Buffer): void => {
      header += chunk.toString('latin1');
      if (header.length > 16_384) {
        client.destroy();
        return;
      }
      const end = header.indexOf('\r\n\r\n');
      if (end < 0) return;
      client.off('data', onData);
      const text = header.slice(0, end);
      const [requestLine, ...lines] = text.split('\r\n');
      const [method, target] = requestLine.split(' ');
      let host = '';
      let port = 0;
      let upstreamHead: string | null = null;
      if (method === 'CONNECT') {
        try {
          const url = new URL(`https://${target}`);
          host = url.hostname;
          port = url.port ? Number(url.port) : 443;
        } catch {
          client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
          return;
        }
      } else {
        try {
          const url = new URL(target);
          if (url.protocol !== 'http:') throw new Error('plain HTTP proxy requires http URL');
          host = url.hostname;
          port = url.port ? Number(url.port) : 80;
          const rest = [
            ...lines.filter(line => !line.toLowerCase().startsWith('x-studio-agent-broker:')),
            ...(isLoopbackHost(host) || connectDenied.has(normalizeHost(host))
              ? [`X-Studio-Agent-Broker: ${brokerMarker}`]
              : []),
          ].join('\r\n');
          upstreamHead = `${method} ${url.pathname}${url.search} HTTP/1.1\r\n${rest}\r\n\r\n`;
        } catch {
          client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
          return;
        }
      }
      if (!isAllowed(host, port) || (method === 'CONNECT' && (isLoopbackHost(host) || connectDenied.has(normalizeHost(host))))) {
        client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      const upstream = net.connect({ host, port });
      sockets.add(upstream);
      upstream.on('close', () => sockets.delete(upstream));
      upstream.on('error', () => client.destroy());
      client.on('error', () => upstream.destroy());
      upstream.once('connect', () => {
        if (method === 'CONNECT') client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        else if (upstreamHead) upstream.write(upstreamHead);
        const remainder = header.slice(end + 4);
        if (remainder.length) upstream.write(remainder, 'latin1');
        client.pipe(upstream).pipe(client);
      });
    };
    client.on('data', onData);
  });
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    for (const socket of sockets) socket.destroy();
    let failure: unknown;
    if (server.listening) {
      try {
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      } catch (error) { failure = error; }
    }
    try { fs.rmSync(directory, { recursive: true, force: true }); } catch (error) { failure ??= error; }
    if (failure) throw failure;
  };
  try {
    faultInjector?.('broker-listen');
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => resolve());
    });
    faultInjector?.('broker-chmod');
    fs.chmodSync(directory, 0o711);
    fs.chmodSync(socketPath, 0o666);
  } catch (error) {
    try { await close(); } catch { /* preserve initialization failure */ }
    throw error;
  }
  return { socketPath, directory, close };
}

const FORWARDER_SOURCE = String.raw`
const net=require('net'),fs=require('fs');
const server=net.createServer(client=>{
  const upstream=net.connect(process.argv[1]);
  upstream.on('error',()=>client.destroy()); client.on('error',()=>upstream.destroy());
  client.pipe(upstream).pipe(client);
});
server.listen(Number(process.argv[3]),'127.0.0.1',()=>fs.writeFileSync(process.argv[2],''));
`;

async function availablePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  const port = address.port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

interface KnowledgeSnapshot {
  canonicalPath: string;
  directory: string;
  dispose: () => void;
}

function prepareKnowledgeSnapshot(knowledgeDir?: string): KnowledgeSnapshot | undefined {
  if (!knowledgeDir || !fs.existsSync(knowledgeDir)) return undefined;
  const canonicalPath = fs.realpathSync(knowledgeDir);
  if (!fs.statSync(canonicalPath).isDirectory()) throw new Error(`unsafe Agent knowledge dir: ${canonicalPath}`);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-agent-knowledge-'));
  const copy = (source: string, destination: string): void => {
    for (const entry of fs.readdirSync(source)) {
      const sourceEntry = path.join(source, entry);
      const destinationEntry = path.join(destination, entry);
      const stat = fs.lstatSync(sourceEntry);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        fs.mkdirSync(destinationEntry, { mode: 0o755 });
        fs.chmodSync(destinationEntry, 0o755);
        copy(sourceEntry, destinationEntry);
      } else if (stat.isFile()) {
        fs.copyFileSync(sourceEntry, destinationEntry);
        fs.chmodSync(destinationEntry, 0o644);
      }
    }
  };
  try {
    fs.chmodSync(directory, 0o755);
    copy(canonicalPath, directory);
    return {
      canonicalPath,
      directory,
      dispose: () => fs.rmSync(directory, { recursive: true, force: true }),
    };
  } catch (error) {
    try { fs.rmSync(directory, { recursive: true, force: true }); } catch { /* preserve the snapshot failure */ }
    throw error;
  }
}

interface PreparedWriteScope {
  files: string[];
  directories: string[];
}

function scopeRelativePath(value: string): string {
  const normalized = path.posix.normalize(value.replace(/\\/g, '/').replace(/^\.\//, ''));
  if (!value.trim() || path.posix.isAbsolute(normalized) || normalized === '.' || normalized.startsWith('../')) {
    throw new Error(`unsafe Agent write scope path: ${value}`);
  }
  return normalized;
}

function assertScopeTarget(worktree: string, target: string): void {
  const relative = path.relative(worktree, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`unsafe Agent write scope target: ${target}`);
  }
  let current = target;
  while (current !== worktree) {
    if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) {
      throw new Error(`unsafe Agent write scope symlink: ${current}`);
    }
    current = path.dirname(current);
  }
}

/** 先验证全部路径再落任何挂载点；批准的新文档由宿主创建空文件，Agent 只能写这些挂载点。 */
function prepareWriteScope(worktree: string, scope: AgentSandboxOptions['writeScope']): PreparedWriteScope | undefined {
  if (!scope) return undefined;
  const files = new Set([...scope.files, '.agent.log'].map(scopeRelativePath));
  const directories = new Set([...scope.directories, '.daemon'].map(scopeRelativePath));
  for (const providerDir of ['.claude', '.codex', '.kimi-code', '.opencode']) {
    if (fs.existsSync(path.join(worktree, providerDir))) directories.add(providerDir);
  }
  const resolve = (relative: string): string => {
    const target = path.join(worktree, relative);
    assertScopeTarget(worktree, target);
    return target;
  };
  const prepared: PreparedWriteScope = {
    files: [...files].map(relative => {
      const target = resolve(relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (!fs.existsSync(target)) fs.writeFileSync(target, '', { mode: 0o644 });
      if (!fs.statSync(target).isFile()) throw new Error(`unsafe Agent write scope file: ${target}`);
      return target;
    }),
    directories: [...directories].map(relative => {
      const target = resolve(relative);
      fs.mkdirSync(target, { recursive: true });
      if (!fs.statSync(target).isDirectory()) throw new Error(`unsafe Agent write scope directory: ${target}`);
      return target;
    }),
  };
  return prepared;
}

export async function prepareAgentSandbox(opts: AgentSandboxOptions): Promise<AgentSandboxHandle> {
  const worktree = assertSupported(opts);
  const conflictResolutionOnly = opts.profile === 'conflict-resolution';
  if (conflictResolutionOnly && opts.writeScope) {
    throw new Error('conflict-resolution profile requires full disposable worktree edit access, not writeScope');
  }
  const gitLayout = resolveGitLayout(worktree, opts.gitCommonDir);
  if (conflictResolutionOnly && !gitLayout?.linked) {
    throw new Error('conflict-resolution profile requires a linked worktree with trusted gitCommonDir');
  }
  const writeScope = prepareWriteScope(worktree, opts.writeScope);
  const sandboxHome = path.join(worktree, '.daemon', 'home');
  fs.mkdirSync(sandboxHome, { recursive: true });
  const restorePermissions = await prepareSandboxPermissions(worktree, gitLayout, conflictResolutionOnly);
  let identity: ReturnType<typeof issueAgentServiceIdentity> | undefined;
  let broker: Broker | undefined;
  let knowledgeSnapshot: KnowledgeSnapshot | undefined;
  try {
    knowledgeSnapshot = prepareKnowledgeSnapshot(opts.knowledgeDir);
    identity = issueAgentServiceIdentity({ executionId: opts.executionId, ttlMs: opts.ttlMs ?? 35 * 60_000 });
    opts.faultInjector?.('after-identity');
    const callback = process.env.STUDIO_AGENT_CALLBACK_URL ?? 'http://localhost:13101/api/v1/executions/events';
    const callbackHost = new URL(callback).hostname;
    broker = await startEgressBroker(opts.egress ?? resolveAgentEgress(opts.provider), identity.brokerMarker, [callbackHost], opts.faultInjector);
    opts.faultInjector?.('after-broker');
    const proxyPort = await availablePort();
    const gitConfig = [
      ['safe.directory', worktree],
      ...(gitLayout ? [['safe.directory', gitLayout.commonDir]] : []),
      ['core.hooksPath', '/dev/null'],
      ['core.fsmonitor', 'false'],
      ['gc.auto', '0'],
      ['credential.helper', ''],
      ...(conflictResolutionOnly ? [['core.editor', 'true']] : []),
    ];
    const env: NodeJS.ProcessEnv = {
      ...opts.env,
      HOME: sandboxHome,
      USER: 'studio-agent',
      LOGNAME: 'studio-agent',
      XDG_CONFIG_HOME: path.join(sandboxHome, '.config'),
      XDG_CACHE_HOME: path.join(sandboxHome, '.cache'),
      XDG_DATA_HOME: path.join(sandboxHome, '.local/share'),
      NPM_CONFIG_CACHE: path.join(sandboxHome, '.npm'),
      STUDIO_AGENT_TOKEN: identity.token,
      STUDIO_AGENT_CALLBACK_URL: callback,
      HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
      HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
      ALL_PROXY: `http://127.0.0.1:${proxyPort}`,
      http_proxy: `http://127.0.0.1:${proxyPort}`,
      https_proxy: `http://127.0.0.1:${proxyPort}`,
      all_proxy: `http://127.0.0.1:${proxyPort}`,
      NO_PROXY: '',
      no_proxy: '',
      NODE_USE_ENV_PROXY: '1',
      NODE_NO_WARNINGS: '1',
      // 仅信任宿主已校验并显式挂载的工作区/common-dir，避免 root-owned Git 拒绝低权限 Agent。
      GIT_CONFIG_COUNT: String(gitConfig.length),
      ...Object.fromEntries(gitConfig.flatMap(([key, value], index) => [
        [`GIT_CONFIG_KEY_${index}`, key],
        [`GIT_CONFIG_VALUE_${index}`, value],
      ])),
    };
    const args: string[] = [
      '--unshare-net', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-cgroup-try',
      // 显式保留降权所需 capabilities：带 AppArmor bwrap profile 的环境（如 GH runner 镜像）
      // 会削减能力使 setpriv setresuid/setgroups EPERM（实测），普通 root 环境冗余无害。
      '--cap-add', 'CAP_SETUID', '--cap-add', 'CAP_SETGID',
      '--die-with-parent', '--new-session',
      '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin',
      '--dir', '/etc', '--chmod', '755', '/etc',
      '--ro-bind-try', '/etc/ssl', '/etc/ssl', '--ro-bind-try', '/etc/ca-certificates', '/etc/ca-certificates',
      '--ro-bind-try', '/etc/localtime', '/etc/localtime',
      '--ro-bind-try', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64',
      '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--chmod', '1777', '/tmp',
      '--dir', '/run', '--bind', broker.socketPath, '/run/studio-agent-egress.sock',
      writeScope ? '--ro-bind' : '--bind', worktree, worktree,
    ];
    if (writeScope) {
      for (const target of [...writeScope.directories, ...writeScope.files]) args.push('--bind', target, target);
    }
    if (gitLayout?.linked) {
      args.push('--ro-bind', gitLayout.commonDir, gitLayout.commonDir);
      for (const target of gitCommitWriteTargets(gitLayout, conflictResolutionOnly)) args.push('--bind', target, target);
      for (const config of ['config', 'config.worktree']) {
        const target = path.join(gitLayout.gitDir, config);
        // 即使宿主尚未创建 config.worktree，也用空文件占住挂载点，禁止 Agent 新建。
        args.push('--ro-bind', fs.existsSync(target) ? target : '/dev/null', target);
      }
    }
    if (gitLayout) args.push('--ro-bind', path.join(worktree, '.git'), path.join(worktree, '.git'));
    if (knowledgeSnapshot) args.push('--ro-bind', knowledgeSnapshot.directory, knowledgeSnapshot.canonicalPath);
    args.push('--chdir', worktree);
    addParentAccess(args, worktree);
    if (gitLayout?.linked) addParentAccess(args, gitLayout.commonDir);
    if (knowledgeSnapshot) addParentAccess(args, knowledgeSnapshot.canonicalPath);
    addExecutableMounts(args, opts.provider, opts.env.PATH, worktree);
    addHarnessMounts(args, worktree);
    addCredentialMounts(args, opts.provider, os.homedir(), sandboxHome);
    const ready = path.join('/tmp', `broker-ready-${randomBytes(6).toString('hex')}`);
    const privilege = `/usr/bin/setpriv --reuid=${AGENT_UID} --regid=${AGENT_GID} --groups=${AGENT_GID} --no-new-privs`;
    const forwarder = `${privilege} ${shellQuote(fs.realpathSync(process.execPath))} -e ${shellQuote(FORWARDER_SOURCE)} /run/studio-agent-egress.sock ${shellQuote(ready)} ${proxyPort}`;
    const launcher = [
      `${forwarder} &`, 'forwarder_pid=$!',
      `trap 'kill "$forwarder_pid" 2>/dev/null || true' EXIT`,
      `for i in $(seq 1 100); do [ -f ${shellQuote(ready)} ] && break; sleep 0.05; done`,
      `[ -f ${shellQuote(ready)} ] || exit 125`,
      `exec ${privilege} /bin/bash -c ${shellQuote(opts.command)}`,
    ].join('\n');
    let disposed = false;
    return {
      command: `bwrap ${args.map(shellQuote).join(' ')} -- /bin/bash -c ${shellQuote(launcher)}`,
      env,
      dispose: async () => {
        if (disposed) return;
        disposed = true;
        revokeAgentServiceIdentity(identity!.token);
        let failure: unknown;
        try { await broker!.close(); } catch (error) { failure = error; }
        try { knowledgeSnapshot?.dispose(); } catch (error) { failure ??= error; }
        try { await restorePermissions(); } catch (error) { failure ??= error; }
        if (failure) throw failure;
      },
    };
  } catch (error) {
    if (identity) revokeAgentServiceIdentity(identity.token);
    if (broker) {
      try { await broker.close(); } catch { /* preserve initialization failure */ }
    }
    try { knowledgeSnapshot?.dispose(); } catch { /* preserve initialization failure */ }
    try { await restorePermissions(); } catch { /* preserve initialization failure */ }
    throw error;
  }
}

export interface VerificationSandboxOptions {
  command: string;
  worktree: string;
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

/** WU 检查不携带 provider/Studio 身份，也不建立任何网络出口或 Git 写 capability。 */
export async function prepareVerificationSandbox(opts: VerificationSandboxOptions): Promise<AgentSandboxHandle> {
  const worktree = assertSupported(opts);
  const sandboxHome = path.join(worktree, '.daemon', 'home');
  fs.mkdirSync(sandboxHome, { recursive: true });
  const restorePermissions = prepareWorktreePermissions(worktree);
  try {
    const env: NodeJS.ProcessEnv = {
      ...opts.env,
      HOME: sandboxHome,
      USER: 'studio-verification',
      LOGNAME: 'studio-verification',
      XDG_CONFIG_HOME: path.join(sandboxHome, '.config'),
      XDG_CACHE_HOME: path.join(sandboxHome, '.cache'),
      XDG_DATA_HOME: path.join(sandboxHome, '.local/share'),
      NPM_CONFIG_CACHE: path.join(sandboxHome, '.npm'),
      npm_config_manage_package_manager_versions: 'false',
      npm_config_verify_deps_before_run: 'false',
      NODE_NO_WARNINGS: '1',
    };
    const args: string[] = [
      '--unshare-net', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-cgroup-try',
      // 显式保留降权所需 capabilities：带 AppArmor bwrap profile 的环境（如 GH runner 镜像）
      // 会削减能力使 setpriv setresuid/setgroups EPERM（实测），普通 root 环境冗余无害。
      '--cap-add', 'CAP_SETUID', '--cap-add', 'CAP_SETGID',
      '--die-with-parent', '--new-session',
      '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin',
      '--dir', '/etc', '--chmod', '755', '/etc',
      '--ro-bind-try', '/etc/ssl', '/etc/ssl', '--ro-bind-try', '/etc/ca-certificates', '/etc/ca-certificates',
      '--ro-bind-try', '/etc/localtime', '/etc/localtime',
      '--ro-bind-try', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64',
      '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--chmod', '1777', '/tmp',
      '--dir', '/run', '--bind', worktree, worktree,
    ];
    const gitPointer = path.join(worktree, '.git');
    if (fs.existsSync(gitPointer)) {
      const stat = fs.lstatSync(gitPointer);
      if (!stat.isFile() && !stat.isDirectory()) throw new Error(`unsafe verification worktree git pointer: ${gitPointer}`);
      args.push('--ro-bind', gitPointer, gitPointer);
    }
    args.push('--chdir', worktree);
    addParentAccess(args, worktree);
    addExecutableMounts(args, null, opts.env.PATH, worktree);
    const pnpmEntrypoint = opts.command.startsWith('pnpm ') ? resolvePnpmEntrypoint(opts.env.PATH) : null;
    const command = pnpmEntrypoint
      ? `${shellQuote(fs.realpathSync(process.execPath))} ${shellQuote(pnpmEntrypoint)} --config.manage-package-manager-versions=false --config.verify-deps-before-run=false ${opts.command.slice('pnpm '.length)}`
      : opts.command;
    const privilege = `/usr/bin/setpriv --reuid=${AGENT_UID} --regid=${AGENT_GID} --groups=${AGENT_GID} --no-new-privs`;
    let disposed = false;
    return {
      command: `bwrap ${args.map(shellQuote).join(' ')} -- ${privilege} /bin/bash -c ${shellQuote(command)}`,
      env,
      dispose: async () => {
        if (disposed) return;
        disposed = true;
        await restorePermissions();
      },
    };
  } catch (error) {
    try { await restorePermissions(); } catch { /* preserve initialization failure */ }
    throw error;
  }
}
