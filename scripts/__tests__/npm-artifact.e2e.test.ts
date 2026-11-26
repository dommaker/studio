/**
 * 真实 npm 产物验收：pack → 隔离全局安装 → CLI → run web → HTTP。
 * Release 通过 NPM_ARTIFACT_TARBALL 传入将发布的同一份 tarball；本地缺省现场 pack。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LIVE = process.env.STUDIO_E2E_LIVE === '1';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function findExecutable(name: string): string {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch { /* try the next PATH entry */ }
  }
  throw new Error(`required executable not found: ${name}`);
}

function walkPaths(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  const paths: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const entryPath = path.join(root, entry.name);
    paths.push(entryPath);
    if (entry.isDirectory()) paths.push(...walkPaths(entryPath));
  }
  return paths;
}

async function apiJson<T>(baseUrl: string, pathname: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${baseUrl}/api/v1${pathname}`, {
    ...init,
    signal: AbortSignal.timeout(10_000),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(`${init.method ?? 'GET'} ${pathname} -> ${response.status}: ${JSON.stringify(body)}`);
  }
  return body as T;
}

function jsonRequest(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

describe.skipIf(!LIVE)('npm artifact', () => {
  let tmpRoot = '';
  let child: ChildProcess | undefined;
  let base = '';
  let output = '';
  let helpOutput = '';
  let entries: string[] = [];
  let executable = '';
  let installedPackage = '';
  let runtimeBin = '';
  let runtimeHome = '';
  let studioHome = '';
  let worktreesDir = '';
  let localRagRoot = '';
  let runtimeEnv: NodeJS.ProcessEnv = {};

  beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-npm-artifact-'));
    // Release/离线验收可显式复用预热依赖缓存；缺省仍使用本次隔离缓存。
    const npmCache = process.env.NPM_ARTIFACT_NPM_CACHE ?? path.join(tmpRoot, 'npm-cache');
    const installHome = path.join(tmpRoot, 'install-home');
    const prefix = path.join(tmpRoot, 'prefix');
    fs.mkdirSync(installHome, { recursive: true });
    const userConfig = path.join(tmpRoot, 'npmrc');
    fs.writeFileSync(userConfig, '');
    const npmEnv = {
      ...process.env,
      HOME: installHome,
      npm_config_cache: npmCache,
      npm_config_userconfig: userConfig,
      npm_config_update_notifier: 'false',
    };

    let tarball = process.env.NPM_ARTIFACT_TARBALL;
    if (!tarball) {
      const packed = execFileSync('npm', ['pack', '--silent', '--pack-destination', tmpRoot], {
        cwd: ROOT,
        env: npmEnv,
        encoding: 'utf8',
        timeout: 180_000,
      }).trim().split('\n').at(-1);
      if (!packed) throw new Error('npm pack did not return a tarball name');
      tarball = path.join(tmpRoot, packed);
    }
    tarball = path.resolve(tarball);
    entries = execFileSync('tar', ['-tzf', tarball], { encoding: 'utf8' }).trim().split('\n');

    execFileSync('npm', [
      'install', '--global', '--prefix', prefix,
      '--registry=https://registry.npmjs.org', tarball,
    ], {
      cwd: tmpRoot,
      env: npmEnv,
      stdio: 'inherit',
      timeout: 180_000,
    });

    executable = path.join(prefix, 'bin', 'studio');
    installedPackage = path.join(prefix, 'lib', 'node_modules', '@dommaker', 'studio');
    runtimeBin = path.join(tmpRoot, 'runtime-bin');
    runtimeHome = path.join(tmpRoot, 'runtime-home');
    studioHome = path.join(tmpRoot, 'studio-home');
    worktreesDir = path.join(tmpRoot, 'worktrees');
    localRagRoot = path.join(tmpRoot, 'forbidden-local-rag');
    const repoDir = path.join(tmpRoot, 'repo');
    fs.mkdirSync(runtimeBin, { recursive: true });
    fs.mkdirSync(runtimeHome, { recursive: true });
    fs.mkdirSync(studioHome, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });

    // 服务器只看到运行必需命令；execSh 前置检查使用 bash，fake CLI 经 env/node 启动。
    for (const name of ['node', 'git', 'sh', 'bash', 'env']) {
      fs.symlinkSync(name === 'node' ? process.execPath : findExecutable(name), path.join(runtimeBin, name));
    }
    const fakeBin = path.join(runtimeBin, 'e2e-fake');
    fs.copyFileSync(path.join(ROOT, 'tests', 'e2e', 'fixtures', 'fake-cli.mjs'), fakeBin);
    fs.chmodSync(fakeBin, 0o755);
    fs.writeFileSync(path.join(studioHome, 'providers.json'), JSON.stringify({
      providers: {
        'e2e-fake': {
          displayName: 'E2E Fake CLI',
          // 经 node 执行 fake，provider 前置检查无需额外 which 可执行文件。
          binaries: ['node'],
          versionArgs: ['--version'],
          healthProbeArgs: ['--version'],
          scanDefault: false,
          spawn: {
            baseArgs: [fakeBin],
            defaultOutputFormat: 'stream-json',
            sessionIdFlag: '--session',
            promptViaStdin: true,
          },
        },
      },
    }, null, 2));

    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'e2e@studio.local'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'E2E'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# npm artifact worktree\n');
    fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ name: 'npm-artifact-worktree', private: true }) + '\n');
    fs.writeFileSync(path.join(repoDir, '.gitignore'), '.claude/\n.harness/\n.daemon/\n');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repoDir });

    runtimeEnv = {
      ...npmEnv,
      HOME: runtimeHome,
      STUDIO_HOME: studioHome,
      STUDIO_CONFIG_DIR: studioHome,
      PATH: runtimeBin,
      NODE_ENV: 'test',
      LOCAL_RAG_DB_PATH: path.join(localRagRoot, 'db'),
      LOCAL_RAG_MODEL: path.join(localRagRoot, 'model'),
    };
    helpOutput = execFileSync(executable, ['--help'], {
      cwd: tmpRoot,
      env: runtimeEnv,
      encoding: 'utf8',
      timeout: 30_000,
    });

    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    Object.assign(runtimeEnv, {
      PORT: String(port),
      STUDIO_AUTH: 'none',
      STUDIO_AGENT_LOOP_ENABLED: 'true',
      STUDIO_AUTO_REVIEW: 'false',
      STUDIO_KNOWLEDGE_EXTRACTION: 'false',
      STUDIO_CLAIM_FITNESS: 'false',
      CLOUDFLARED_ENABLED: 'false',
      WORKTREES_DIR: worktreesDir,
      REPO_DIR: repoDir,
      VPS_WORKSPACE_ROOT: repoDir,
      PMO_GIT_REPO_ROOTS: tmpRoot,
      STUDIO_MCP_URL: `${base}/api/v1/mcp/sse`,
    });
    child = spawn(executable, ['run', 'web', '--port', String(port)], {
      cwd: repoDir,
      env: runtimeEnv,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (data) => { output += data.toString(); });
    child.stderr?.on('data', (data) => { output += data.toString(); });

    const deadline = Date.now() + 120_000;
    for (;;) {
      try {
        const response = await fetch(`${base}/readyz`, { signal: AbortSignal.timeout(2_000) });
        if (response.status === 200) break;
      } catch { /* server is still starting */ }
      if (child.exitCode !== null) throw new Error(`installed CLI exited early (${child.exitCode})\n${output}`);
      if (Date.now() > deadline) throw new Error(`installed CLI did not become ready\n${output}`);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }, 600_000);

  afterAll(async () => {
    const exited = child && child.exitCode === null && !child.signalCode
      ? once(child, 'exit')
      : undefined;
    if (child?.pid) {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
    }
    if (exited) {
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
    }
    if (child?.pid) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* process group already gone */ }
    }
    if (child?.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }, 30_000);

  it('contains the runtime artifacts but no monorepo sources, tests, secrets, or runtime data', () => {
    expect(entries).toContain('package/bin/studio.mjs');
    expect(entries).toContain('package/dist-npm/apps/api/dist/studio-cli.mjs');
    expect(entries).toContain('package/dist-npm/apps/api/frontend/dist/index.html');
    expect(entries.every((entry) => !/^package\/(?:apps|packages|tests|scripts|\.github|\.git|data|\.studio)\//.test(entry))).toBe(true);
    expect(entries.every((entry) => !/(?:^|\/)(?:\.env(?:\..*)?|id_rsa|[^/]+\.(?:pem|key))$/.test(entry))).toBe(true);
  });

  it('runs the server with only the minimal runtime commands on PATH', () => {
    expect(fs.readdirSync(runtimeBin).sort()).toEqual(['bash', 'e2e-fake', 'env', 'git', 'node', 'sh']);
    expect(runtimeEnv.PATH).toBe(runtimeBin);
    expect(runtimeEnv.HOME).toBe(runtimeHome);
    expect(runtimeEnv.STUDIO_HOME).toBe(studioHome);
    expect(runtimeEnv.LOCAL_RAG_DB_PATH).toBe(path.join(localRagRoot, 'db'));
    expect(runtimeEnv.LOCAL_RAG_MODEL).toBe(path.join(localRagRoot, 'model'));
  });

  it('ships no local-rag contract in the installed bundle or knowledge-extraction Skill', () => {
    const bundle = fs.readFileSync(path.join(installedPackage, 'dist-npm', 'apps', 'api', 'dist', 'studio-cli.mjs'), 'utf8');
    const skill = fs.readFileSync(path.join(installedPackage, 'dist-npm', 'apps', 'api', 'skills', 'knowledge-extraction', 'SKILL.md'), 'utf8');
    for (const forbidden of ['mcp-local-rag', 'LOCAL_RAG_', 'scheduleVectorDbSync']) {
      expect(bundle.includes(forbidden), `bundle must not contain ${forbidden}`).toBe(false);
      expect(skill.includes(forbidden), `Skill must not contain ${forbidden}`).toBe(false);
    }
    expect(skill).toContain('Grep');
    expect(skill).toContain('Read');
  });

  it('runs the isolated global CLI without obsolete commands or monorepo fallback', () => {
    expect(helpOutput).toContain('Studio CLI');
    expect(helpOutput).toContain('studio run web');
    expect(helpOutput).toContain('studio knowledge <upsert|sync-status>');
    for (const removed of ['studio task', 'studio agent', 'studio db', 'studio dev', 'studio approve', 'studio reject', 'list|show|search']) {
      expect(helpOutput).not.toContain(removed);
    }
  });

  it('upserts and immediately searches Markdown knowledge without external indexing', async () => {
    const symbol = 'WORKTREE_PROPAGATION_761';
    const chinese = '中文知识落盘立即可查';
    const content = `精确技术符号 ${symbol} 必须原样命中。${chinese}，只使用本地 Markdown 与关键词检索。`;
    const upsertOutput = execFileSync(executable, [
      'knowledge', 'upsert',
      '--scope', 'npm-artifact-761',
      '--title', 'npm artifact 本地知识验收',
      '--content', content,
      '--type', 'architecture',
      '--source', 'analyst',
    ], {
      cwd: tmpRoot,
      env: runtimeEnv,
      encoding: 'utf8',
      timeout: 30_000,
    });
    const upsert = JSON.parse(upsertOutput);
    const entryId = upsert.data.knowledgeStore.entryId as string;
    expect(upsert.data.knowledgeStore.action).toBe('created');
    expect(entryId).toBeTruthy();

    const knowledgeDir = path.join(studioHome, 'knowledge');
    const markdownPath = path.join(knowledgeDir, `architecture-${entryId}.md`);
    expect(fs.existsSync(markdownPath)).toBe(true);
    const markdown = fs.readFileSync(markdownPath, 'utf8');
    expect(markdown).toContain(symbol);
    expect(markdown).toContain(chinese);
    expect(fs.existsSync(path.join(knowledgeDir, 'index.json'))).toBe(true);

    async function search(q: string): Promise<{ results: Array<{ id: string }>; total: number }> {
      const query = new URLSearchParams({ q, types: 'knowledge' });
      const response = await fetch(`${base}/api/v1/knowledge/search?${query}`, {
        signal: AbortSignal.timeout(5_000),
      });
      expect(response.status).toBe(200);
      const body = await response.json();
      return body.data;
    }

    // 现网是多关键词打分（任一词命中即可），不是新增 AND 或语义搜索契约。
    for (const query of [symbol, chinese, `${symbol} ${chinese}`]) {
      const result = await search(query);
      expect(result.total).toBeGreaterThan(0);
      expect(result.results.some((entry) => entry.id === entryId)).toBe(true);
    }
    expect(await search('绝不存在的知识标记_QQQ_NOMATCH')).toEqual({ results: [], total: 0 });

    expect(fs.readdirSync(knowledgeDir).every((name) =>
      /^.+\.md$/.test(name) || name === 'index.json' || name === '.consumption-stats.json'
    )).toBe(true);
    expect(fs.existsSync(localRagRoot)).toBe(false);
    const generatedPaths = [...walkPaths(runtimeHome), ...walkPaths(studioHome)];
    expect(generatedPaths.filter((entryPath) =>
      /(?:^|\/)(?:lancedb|local-rag|models?|vectors?)(?:\/|$)/i.test(entryPath)
    )).toEqual([]);
  }, 60_000);

  it('generates a real Agent worktree config with studio and without local-rag sentinels', async () => {
    const channel = await apiJson<{ data: { id: string } }>(base, '/channels', jsonRequest('POST', {
      name: `npm-artifact-${Date.now()}`,
      type: 'rnd',
    }));
    const channelId = channel.data.id;
    await apiJson(base, `/channels/${channelId}`, jsonRequest('PATCH', {
      defaultPath: runtimeEnv.REPO_DIR,
    }));
    const profile = await apiJson<{ data: { id: string; status: string } }>(base, '/agent-profiles', jsonRequest('POST', {
      name: 'artifact-agent',
      description: 'npm artifact worktree config probe',
      provider: 'e2e-fake',
      status: 'active',
      channels: [channelId],
    }));
    expect(profile.data.status).toBe('active');
    await apiJson(base, `/channels/${channelId}/members`, jsonRequest('PATCH', {
      add: [profile.data.id],
    }));
    const message = await apiJson<{ data: { workUnitId?: string } }>(base, `/channels/${channelId}/messages`, jsonRequest('POST', {
      content: '@artifact-agent 生成 npm artifact worktree 配置',
    }));
    expect(message.data.workUnitId).toBeTruthy();

    const deadline = Date.now() + 90_000;
    let settingsPath = '';
    while (Date.now() < deadline && !settingsPath) {
      settingsPath = walkPaths(worktreesDir).find((entryPath) =>
        entryPath.endsWith(path.join('.claude', 'settings.json')) && fs.statSync(entryPath).isFile()
      ) ?? '';
      if (settingsPath) break;
      if (child?.exitCode !== null && child?.exitCode !== undefined) {
        throw new Error(`installed CLI exited while creating worktree (${child.exitCode})\n${output}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!settingsPath) throw new Error(`worktree settings.json was not generated\n${output}`);

    // propagateHarnessConfig 在 sandbox/provider spawn 前落盘；后续 sandbox 失败不影响本 AC。
    const serialized = fs.readFileSync(settingsPath, 'utf8');
    const settings = JSON.parse(serialized);
    expect(settings.mcpServers.studio).toMatchObject({ type: 'sse', url: runtimeEnv.STUDIO_MCP_URL });
    expect(settings.mcpServers['local-rag']).toBeUndefined();
    expect(serialized).not.toContain('mcp-local-rag');
    expect(serialized).not.toContain('LOCAL_RAG_');
    expect(serialized).not.toContain(localRagRoot);
  }, 120_000);

  it('serves the real homepage and SPA fallback', async () => {
    for (const pathname of ['/', '/channels/artifact-smoke']) {
      const response = await fetch(`${base}${pathname}`, { signal: AbortSignal.timeout(5_000) });
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain('<title>Agent Studio</title>');
      expect(html).toContain('<div id="root"></div>');
    }
  });

  it('preserves API 404, health, readiness, and malformed JSON behavior', async () => {
    const missing = await fetch(`${base}/api/v1/not-a-route`, { signal: AbortSignal.timeout(5_000) });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({
      error: { code: 'NOT_FOUND', message: 'Route GET /api/v1/not-a-route not found' },
    });

    const health = await fetch(`${base}/health`, { signal: AbortSignal.timeout(5_000) });
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: 'ok' });
    const versionedHealth = await fetch(`${base}/api/v1/health`, { signal: AbortSignal.timeout(5_000) });
    expect(versionedHealth.status).toBe(200);
    expect(await versionedHealth.json()).toMatchObject({ status: 'healthy' });
    const ready = await fetch(`${base}/readyz`, { signal: AbortSignal.timeout(5_000) });
    expect(ready.status).toBe(200);
    expect(await ready.json()).toMatchObject({ status: 'ready' });

    const malformed = await fetch(`${base}/api/v1/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{',
      signal: AbortSignal.timeout(5_000),
    });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toHaveProperty('error.code', 'INTERNAL_ERROR');
  });
});
