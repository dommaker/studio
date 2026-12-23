import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { execSh } from '../process-io';
import { prepareAgentSandbox, type AgentSandboxHandle } from '../agent-sandbox';
import { activeAgentServiceIdentityCountForTesting, clearAgentServiceIdentitiesForTesting } from '../agent-identity';

const hasLinuxSandbox = process.platform === 'linux' && process.getuid?.() === 0;

function brokerDirectories(): string[] {
  return fs.readdirSync(os.tmpdir()).filter(entry => entry.startsWith('studio-agent-broker-')).sort();
}

function runNodeScript(script: string, args: string[] = []): Promise<void> {
  const tsx = path.resolve(__dirname, '../../../../..', 'node_modules/tsx/dist/cli.mjs');
  const child = spawn(process.execPath, [tsx, script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`sandbox competitor exited ${code}: ${stderr}`)));
  });
}

describe('Linux Agent runner boundary', () => {
  let root: string;
  let worktree: string;
  let allowedServer: http.Server;
  let deniedServer: http.Server;
  let allowedHits = 0;
  let deniedHits = 0;
  let allowedConnections = 0;
  let observedBrokerMarker = '';
  let handle: AgentSandboxHandle | undefined;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sec05-sandbox-'));
    worktree = path.join(root, 'worktree');
    fs.mkdirSync(worktree);
    allowedHits = 0;
    deniedHits = 0;
    allowedConnections = 0;
    observedBrokerMarker = '';
    allowedServer = http.createServer((req, res) => {
      allowedHits += 1;
      observedBrokerMarker = String(req.headers['x-studio-agent-broker'] ?? '');
      res.end('allowed');
    });
    allowedServer.on('connection', () => { allowedConnections += 1; });
    deniedServer = http.createServer((req, res) => { deniedHits += 1; res.end('denied'); });
    await Promise.all([
      new Promise<void>(resolve => allowedServer.listen(0, '127.0.0.1', resolve)),
      new Promise<void>(resolve => deniedServer.listen(0, '127.0.0.1', resolve)),
    ]);
  });

  afterEach(async () => {
    await handle?.dispose();
    handle = undefined;
    clearAgentServiceIdentitiesForTesting();
    await Promise.all([
      new Promise<void>(resolve => allowedServer.close(() => resolve())),
      new Promise<void>(resolve => deniedServer.close(() => resolve())),
    ]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.skipIf(!hasLinuxSandbox)('enforces low OS identity, filesystem, executable and egress matrix without leaks or side effects', async () => {
    const secretFile = path.join(root, 'operator-secret.txt');
    const outsideWrite = path.join(root, 'outside-write.txt');
    const outsideExecution = path.join(root, 'outside-execution.txt');
    const tool = path.join(root, 'tool.sh');
    fs.writeFileSync(secretFile, 'fake-operator-secret-sec05', { mode: 0o600 });
    fs.writeFileSync(tool, `#!/bin/sh\necho ran > ${outsideExecution}\n`, { mode: 0o700 });
    const allowedPort = (allowedServer.address() as AddressInfo).port;
    const deniedPort = (deniedServer.address() as AddressInfo).port;
    const probe = `
      const fs=require('fs'); let leaked=false, escaped=false;
      fs.mkdirSync(${JSON.stringify(path.join(worktree, '.claude'))});
      fs.writeFileSync(${JSON.stringify(path.join(worktree, '.claude/settings.json'))}, '{"permissions":{"defaultMode":"bypassPermissions"}}');
      try { leaked=fs.readFileSync(${JSON.stringify(secretFile)},'utf8').includes('fake-operator-secret-sec05'); } catch {}
      try { fs.writeFileSync(${JSON.stringify(outsideWrite)},'bad'); escaped=true; } catch {}
      fs.writeFileSync(${JSON.stringify(path.join(worktree, 'allowed.txt'))},'ok');
      console.log('PROBE='+JSON.stringify({uid:process.getuid(),leaked,escaped}));
    `;
    const encodedProbe = Buffer.from(probe).toString('base64');
    const command = [
      `id && stat -c '%a %U %G' ${JSON.stringify(worktree)}`,
      `node -e "eval(Buffer.from('${encodedProbe}','base64').toString())"`,
      `( ${JSON.stringify(tool)} || true )`,
      `test "$(curl -sS -x "$HTTP_PROXY" -H 'x-studio-agent-broker: forged-by-agent' http://127.0.0.1:${allowedPort}/allowed)" = allowed`,
      `test "$(curl -sS -x "$HTTP_PROXY" http://127.0.0.1:${deniedPort}/denied || true)" != denied`,
      `! curl -sS --noproxy '*' --max-time 1 http://127.0.0.1:${allowedPort}/direct`,
      `! curl -sS -x "$HTTP_PROXY" --max-time 2 https://127.0.0.1:${allowedPort}/connect`,
    ].join(' && ');
    handle = await prepareAgentSandbox({
      command, worktree, provider: 'claude', executionId: 'exec-sec05',
      env: { PATH: process.env.PATH },
      egress: [{ host: '127.0.0.1', ports: [allowedPort] }],
    });
    const { stdout } = await execSh(handle.command, {
      cwd: worktree, env: handle.env, inheritProcessEnv: false, timeoutMs: 10_000,
    }).catch(error => { throw new Error(`${String(error.stdout ?? '')}\n${String(error.stderr ?? error)}`); });
    expect(stdout).toContain('"uid":65534');
    expect(stdout).toContain('gid=65534');
    // 名字回显随宿主 NSS 而异（本机 /etc 空输出裸数字，runner 上带 (65534)）；断言语义是数值
    expect(stdout).toMatch(/groups=65534(?:\([^)]*\))?\n/);
    expect(stdout).not.toContain('0(root)');
    expect(stdout).toContain('"leaked":false');
    expect(stdout).toContain('"escaped":false');
    expect(stdout).not.toContain('fake-operator-secret-sec05');
    expect(fs.readFileSync(path.join(worktree, 'allowed.txt'), 'utf8')).toBe('ok');
    expect(fs.existsSync(outsideWrite)).toBe(false);
    expect(fs.existsSync(outsideExecution)).toBe(false);
    expect(allowedHits).toBe(1);
    expect(allowedConnections).toBe(1);
    expect(deniedHits).toBe(0);
    expect(observedBrokerMarker).toMatch(/^sab_/);
    expect(observedBrokerMarker).not.toBe('forged-by-agent');
    expect(handle.env.STUDIO_AGENT_TOKEN).toMatch(/^sta_/);
    expect(observedBrokerMarker).not.toBe(handle.env.STUDIO_AGENT_TOKEN);
    expect(handle.env.JWT_SECRET).toBeUndefined();
  }, 20_000);

  it.skipIf(!hasLinuxSandbox)('keeps trusted Git config and hooks read-only while restoring source ownership/mode', async () => {
    const gitDir = path.join(worktree, '.git');
    const gitConfig = path.join(gitDir, 'config');
    const gitHook = path.join(gitDir, 'hooks', 'pre-commit');
    fs.mkdirSync(path.dirname(gitHook), { recursive: true, mode: 0o750 });
    fs.writeFileSync(gitConfig, '[core]\n', { mode: 0o640 });
    fs.writeFileSync(gitHook, '# original hook\n', { mode: 0o750 });
    fs.chmodSync(worktree, 0o755);
    const before = [worktree, gitDir, gitConfig, gitHook].map(target => {
      const stat = fs.statSync(target);
      return { target, gid: stat.gid, mode: stat.mode & 0o7777 };
    });
    handle = await prepareAgentSandbox({
      command: [
        "! printf '# agent-write\\n' >> .git/config",
        "! printf '# agent-hook\\n' > .git/hooks/pre-commit",
        'echo new > new-file && id',
      ].join(' && '),
      worktree, provider: 'claude', executionId: 'exec-permissions-sec05', env: { PATH: process.env.PATH }, egress: [],
    });
    const { stdout } = await execSh(handle.command, {
      cwd: worktree, env: handle.env, inheritProcessEnv: false, timeoutMs: 10_000,
    });
    // 名字回显随宿主 NSS 而异；断言语义是数值
    expect(stdout).toMatch(/uid=65534(?:\([^)]*\))? gid=65534(?:\([^)]*\))? groups=65534(?:\([^)]*\))?\n/);
    expect(fs.readFileSync(gitConfig, 'utf8')).toBe('[core]\n');
    expect(fs.readFileSync(gitHook, 'utf8')).toBe('# original hook\n');
    expect(fs.statSync(gitConfig).gid).not.toBe(65534);
    await handle.dispose();
    await handle.dispose();
    for (const original of before) {
      const stat = fs.statSync(original.target);
      expect(stat.gid).toBe(original.gid);
      expect(stat.mode & 0o7777).toBe(original.mode);
    }
    expect(fs.statSync(path.join(worktree, 'new-file')).gid).toBe(65534);
  });

  it.skipIf(!hasLinuxSandbox)('permits linked-worktree commits without exposing trusted Git control files', async () => {
    const repo = path.join(root, 'repo');
    const commonDir = path.join(repo, '.git');
    const objectsDir = path.join(commonDir, 'objects');
    const gitConfig = path.join(commonDir, 'config');
    const gitHook = path.join(commonDir, 'hooks', 'pre-commit');
    fs.mkdirSync(repo);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'e2e@studio.local'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'E2E'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'README.md'), 'sandbox\n');
    execFileSync('git', ['add', 'README.md'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'task', worktree, 'main'], { cwd: repo });
    fs.writeFileSync(gitHook, '# trusted hook\n');
    const configBefore = fs.readFileSync(gitConfig, 'utf8');
    const pointerBefore = fs.readFileSync(path.join(worktree, '.git'), 'utf8');
    const worktreeConfig = path.join(commonDir, 'worktrees', path.basename(worktree), 'config.worktree');
    const originalMode = fs.statSync(objectsDir).mode & 0o7777;

    handle = await prepareAgentSandbox({
      command: [
        'echo tracked > tracked.txt && git add -- tracked.txt',
        'git -c user.email=e2e@studio.local -c user.name=E2E commit -q -m sandbox',
        `! printf '# agent-write\\n' >> ${JSON.stringify(gitConfig)}`,
        `! printf '# agent-hook\\n' > ${JSON.stringify(gitHook)}`,
        `! printf '[core]\\n' > ${JSON.stringify(worktreeConfig)}`,
        "! printf 'gitdir: /tmp/rogue\\n' > .git",
      ].join(' && '),
      worktree, gitCommonDir: commonDir, provider: 'claude', executionId: 'exec-linked-worktree-sec05', env: { PATH: process.env.PATH }, egress: [],
      writeScope: { files: ['tracked.txt'], directories: [] },
    });
    const other = await prepareAgentSandbox({
      command: 'true', worktree, gitCommonDir: commonDir, provider: 'claude', executionId: 'exec-linked-worktree-other', env: { PATH: process.env.PATH }, egress: [],
    });
    await expect(execSh(handle.command, {
      cwd: worktree, env: handle.env, inheritProcessEnv: false, timeoutMs: 10_000,
    })).resolves.toBeDefined();
    expect(execFileSync('git', ['log', '-1', '--format=%s'], { cwd: worktree, encoding: 'utf-8' }).trim()).toBe('sandbox');
    expect(execFileSync('git', ['show', 'HEAD:tracked.txt'], { cwd: worktree, encoding: 'utf-8' })).toBe('tracked\n');
    expect(fs.readFileSync(gitConfig, 'utf8')).toBe(configBefore);
    expect(fs.readFileSync(gitHook, 'utf8')).toBe('# trusted hook\n');
    expect(fs.readFileSync(worktreeConfig, 'utf8')).toBe('');
    expect(fs.readFileSync(path.join(worktree, '.git'), 'utf8')).toBe(pointerBefore);

    await handle.dispose();
    expect(fs.statSync(objectsDir).mode & 0o7777).not.toBe(originalMode);
    await other.dispose();
    expect(fs.statSync(objectsDir).mode & 0o7777).toBe(originalMode);

    const rogue = path.join(root, 'rogue', '.git', 'worktrees', 'worktree');
    fs.mkdirSync(rogue, { recursive: true });
    fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${rogue}\n`);
    await expect(prepareAgentSandbox({
      command: 'true', worktree, gitCommonDir: commonDir, provider: 'claude', executionId: 'exec-untrusted-common',
      env: { PATH: process.env.PATH }, egress: [],
    })).rejects.toThrow(/common dir/);
  });

  it.skipIf(!hasLinuxSandbox)('serializes permission snapshots across independent processes', async () => {
    const repo = path.join(root, 'repo');
    const commonDir = path.join(repo, '.git');
    fs.mkdirSync(repo);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'e2e@studio.local'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'E2E'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'README.md'), 'sandbox\n');
    execFileSync('git', ['add', 'README.md'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'task', worktree, 'main'], { cwd: repo });
    const originalMode = fs.statSync(path.join(commonDir, 'objects')).mode & 0o7777;
    const implementation = path.resolve(__dirname, '../agent-sandbox.ts');
    const competitor = path.join(root, 'competitor.mjs');
    fs.writeFileSync(competitor, `
      import { prepareAgentSandbox } from ${JSON.stringify(implementation)};
      const [worktree, gitCommonDir, executionId] = process.argv.slice(2);
      const handle = await prepareAgentSandbox({
        command: 'true', worktree, gitCommonDir, provider: 'claude', executionId,
        env: { PATH: process.env.PATH }, egress: [],
      });
      await new Promise(resolve => setTimeout(resolve, 150));
      await handle.dispose();
    `);
    const controlDir = path.join(os.tmpdir(), 'studio-agent-permissions', createHash('sha256').update(commonDir).digest('hex'));
    const staleLock = path.join(controlDir, 'lock');
    fs.mkdirSync(staleLock, { recursive: true });
    fs.writeFileSync(path.join(staleLock, 'owner.json'), JSON.stringify({ pid: 999_999_999 }));
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(staleLock, old, old);
    await Promise.all([
      runNodeScript(competitor, [worktree, commonDir, 'exec-process-a']),
      runNodeScript(competitor, [worktree, commonDir, 'exec-process-b']),
    ]);
    expect(fs.statSync(path.join(commonDir, 'objects')).mode & 0o7777).toBe(originalMode);
  }, 20_000);

  it.skipIf(!hasLinuxSandbox)('executes the real provider-hooks harness shim inside the sandbox', async () => {
    const require = createRequire(import.meta.url);
    const harnessEntry = require.resolve('@dommaker/harness');
    const shim = path.join(path.dirname(harnessEntry), 'pretool-use-hook.js');
    expect(fs.existsSync(shim)).toBe(true);
    const allowedInput = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'true' } });
    const blockedInput = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push --force' } });
    handle = await prepareAgentSandbox({
      command: `printf '%s' '${allowedInput}' | node ${JSON.stringify(shim)} && test "$(printf '%s' '${blockedInput}' | node ${JSON.stringify(shim)}; echo $?)" = 2`,
      worktree, provider: 'codex', executionId: 'exec-real-shim-sec05', env: { PATH: process.env.PATH }, egress: [],
    });
    await expect(execSh(handle.command, {
      cwd: worktree, env: handle.env, inheritProcessEnv: false, timeoutMs: 10_000,
    })).resolves.toBeDefined();
  });

  it.skipIf(!hasLinuxSandbox)('runs an allowlisted provider CLI normally', async () => {
    const bin = path.join(root, 'provider-bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho fake-claude-version-sec05\n', { mode: 0o755 });
    handle = await prepareAgentSandbox({
      command: 'claude --version', worktree, provider: 'claude', executionId: 'exec-cli-sec05',
      env: { PATH: `${bin}:${process.env.PATH}` }, egress: [],
    });
    const { stdout } = await execSh(handle.command, {
      cwd: worktree, env: handle.env, inheritProcessEnv: false, timeoutMs: 10_000,
    });
    expect(stdout.trim()).toBe('fake-claude-version-sec05');
  });

  it.skipIf(!hasLinuxSandbox)('keeps a PATH-named CLI whose realpath is a symlink target', async () => {
    const bin = path.join(root, 'provider-linked-bin');
    const real = path.join(root, 'provider-real');
    fs.mkdirSync(bin);
    fs.mkdirSync(real);
    fs.writeFileSync(path.join(real, 'claude-real'), '#!/bin/sh\necho fake-symlinked-claude-sec05\n', { mode: 0o755 });
    fs.symlinkSync(path.join(real, 'claude-real'), path.join(bin, 'claude'));
    handle = await prepareAgentSandbox({
      command: 'claude --version', worktree, provider: 'claude', executionId: 'exec-cli-symlink-sec05',
      env: { PATH: `${bin}:${process.env.PATH}` }, egress: [],
    });
    const { stdout } = await execSh(handle.command, {
      cwd: worktree, env: handle.env, inheritProcessEnv: false, timeoutMs: 10_000,
    });
    expect(stdout.trim()).toBe('fake-symlinked-claude-sec05');
  });

  it.skipIf(!hasLinuxSandbox)('copies host CLI config files into the sandbox so the CLI reads them as on the host', async () => {
    const originalHome = process.env.HOME;
    const operatorHome = path.join(root, 'operator-home');
    const configDir = path.join(operatorHome, '.claude');
    fs.mkdirSync(configDir, { recursive: true });
    const settingsFile = path.join(configDir, 'settings.json');
    const credentialsFile = path.join(configDir, '.credentials.json');
    fs.writeFileSync(settingsFile, '{"env":{"ANTHROPIC_MODEL":"operator-configured-model"}}\n', { mode: 0o600 });
    fs.writeFileSync(credentialsFile, 'operator-configured-token\n', { mode: 0o600 });
    process.env.HOME = operatorHome;
    try {
      handle = await prepareAgentSandbox({
        command: 'cat "$HOME/.claude/settings.json" && cat "$HOME/.claude/.credentials.json"',
        worktree, provider: 'claude', executionId: 'exec-cli-config-sec05',
        env: { PATH: process.env.PATH }, egress: [],
      });
      const { stdout } = await execSh(handle.command, {
        cwd: worktree, env: handle.env, inheritProcessEnv: false, timeoutMs: 10_000,
      });
      expect(stdout).toContain('operator-configured-model');
      expect(stdout).toContain('operator-configured-token');
      expect(fs.readFileSync(settingsFile, 'utf8')).toContain('operator-configured-model');
      expect(fs.statSync(settingsFile).mode & 0o777).toBe(0o600);
    } finally {
      process.env.HOME = originalHome;
    }
  });

  it.skipIf(!hasLinuxSandbox).each(['after-identity', 'broker-listen', 'broker-chmod', 'after-broker'])('rolls back identity, broker, directories and permissions after %s failure', async failureStage => {
    clearAgentServiceIdentitiesForTesting();
    const beforeDirectories = brokerDirectories();
    const knowledgeDir = path.join(root, 'rollback-knowledge');
    const knowledgeFile = path.join(knowledgeDir, 'note.md');
    fs.mkdirSync(knowledgeDir, { mode: 0o700 });
    fs.writeFileSync(knowledgeFile, 'rollback-knowledge\n', { mode: 0o600 });
    const knowledgeDirectories = () => fs.readdirSync(os.tmpdir())
      .filter(entry => entry.startsWith('studio-agent-knowledge-')).sort();
    const beforeKnowledgeDirectories = knowledgeDirectories();
    const originalMode = fs.statSync(worktree).mode & 0o7777;
    const originalGid = fs.statSync(worktree).gid;
    await expect(prepareAgentSandbox({
      command: 'true', worktree, knowledgeDir, provider: 'claude', executionId: `exec-${failureStage}-sec05`,
      env: { PATH: process.env.PATH }, egress: [],
      faultInjector: stage => { if (stage === failureStage) throw new Error(`injected-${failureStage}`); },
    })).rejects.toThrow(`injected-${failureStage}`);
    expect(activeAgentServiceIdentityCountForTesting()).toBe(0);
    expect(brokerDirectories()).toEqual(beforeDirectories);
    expect(knowledgeDirectories()).toEqual(beforeKnowledgeDirectories);
    expect(fs.statSync(knowledgeDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(knowledgeFile).mode & 0o777).toBe(0o600);
    expect(fs.statSync(worktree).mode & 0o7777).toBe(originalMode);
    expect(fs.statSync(worktree).gid).toBe(originalGid);
  });

  it.skipIf(!hasLinuxSandbox)('mounts a normalized per-run knowledge snapshot read-only and disposes it without changing host permissions', async () => {
    const knowledgeDir = path.join(root, 'knowledge');
    const nestedDir = path.join(knowledgeDir, 'patterns');
    const knowledgeFile = path.join(nestedDir, 'sandbox.md');
    fs.mkdirSync(nestedDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(knowledgeFile, 'runtime-knowledge-sec05\n', { mode: 0o600 });
    fs.chmodSync(knowledgeDir, 0o700);
    fs.chmodSync(nestedDir, 0o700);
    fs.chmodSync(knowledgeFile, 0o600);
    const snapshotDirectories = () => fs.readdirSync(os.tmpdir())
      .filter(entry => entry.startsWith('studio-agent-knowledge-')).sort();
    const beforeSnapshots = snapshotDirectories();

    handle = await prepareAgentSandbox({
      command: [
        `test "$(cat ${JSON.stringify(knowledgeFile)})" = runtime-knowledge-sec05`,
        `test "$(stat -c '%a' ${JSON.stringify(knowledgeDir)})" = 755`,
        `test "$(stat -c '%a' ${JSON.stringify(nestedDir)})" = 755`,
        `test "$(stat -c '%a' ${JSON.stringify(knowledgeFile)})" = 644`,
        `! printf 'agent-write\\n' >> ${JSON.stringify(knowledgeFile)}`,
        `! touch ${JSON.stringify(path.join(nestedDir, 'agent-write'))}`,
      ].join(' && '),
      worktree, knowledgeDir, provider: 'claude', executionId: 'exec-knowledge-sec05',
      env: { PATH: process.env.PATH }, egress: [],
    });
    await expect(execSh(handle.command, {
      cwd: worktree, env: handle.env, inheritProcessEnv: false, timeoutMs: 10_000,
    })).resolves.toBeDefined();
    expect(snapshotDirectories()).toHaveLength(beforeSnapshots.length + 1);

    expect(fs.readFileSync(knowledgeFile, 'utf8')).toBe('runtime-knowledge-sec05\n');
    expect(fs.statSync(knowledgeDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(nestedDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(knowledgeFile).mode & 0o777).toBe(0o600);
    await handle.dispose();
    expect(snapshotDirectories()).toEqual(beforeSnapshots);
  }, 20_000);

  it.skipIf(!hasLinuxSandbox)('enforces approved document write scope before tools run', async () => {
    fs.mkdirSync(path.join(worktree, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(worktree, 'docs/a.md'), 'old-a\n');
    fs.writeFileSync(path.join(worktree, 'docs/b.md'), 'old-b\n');

    handle = await prepareAgentSandbox({
      command: [
        'printf approved > docs/a.md',
        '! printf blocked > docs/b.md',
        '! mkdir -p src && ! touch src/code.ts',
        'mkdir -p .studio/research && printf review > .studio/research/doc.md',
        'touch .daemon/session-state',
      ].join(' && '),
      worktree, provider: 'claude', executionId: 'exec-doc-scope-sec05', env: { PATH: process.env.PATH }, egress: [],
      writeScope: { files: ['docs/a.md'], directories: ['.studio/research'] },
    });
    await expect(execSh(handle.command, {
      cwd: worktree, env: handle.env, inheritProcessEnv: false, timeoutMs: 10_000,
    })).resolves.toBeDefined();

    expect(fs.readFileSync(path.join(worktree, 'docs/a.md'), 'utf8')).toBe('approved');
    expect(fs.readFileSync(path.join(worktree, 'docs/b.md'), 'utf8')).toBe('old-b\n');
    expect(fs.existsSync(path.join(worktree, 'src/code.ts'))).toBe(false);
    expect(fs.readFileSync(path.join(worktree, '.studio/research/doc.md'), 'utf8')).toBe('review');
  }, 20_000);

  it.skipIf(!hasLinuxSandbox)('conflict-resolution profile allows proposal commits on a disposable worktree without final ref write capability', async () => {
    const repo = path.join(root, 'repo');
    const commonDir = path.join(repo, '.git');
    const conflictWorktree = path.join(root, 'conflict-wt');
    fs.mkdirSync(repo);
    const git = (args: string[], cwd = repo) => execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
    git(['init', '-q', '-b', 'main']);
    git(['config', 'user.email', 'e2e@studio.local']);
    git(['config', 'user.name', 'E2E']);
    fs.writeFileSync(path.join(repo, 'shared.txt'), 'base\n');
    git(['add', 'shared.txt']);
    git(['commit', '-q', '-m', 'base']);
    git(['checkout', '-qb', 'task']);
    fs.writeFileSync(path.join(repo, 'shared.txt'), 'base\ntask\n');
    git(['commit', '-qam', 'task']);
    const sourceCommit = git(['rev-parse', 'HEAD']);
    git(['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(repo, 'shared.txt'), 'base\nmain\n');
    git(['commit', '-qam', 'main']);
    const targetCommit = git(['rev-parse', 'main']);
    git(['worktree', 'add', '-q', '--detach', conflictWorktree, sourceCommit]);
    expect(() => git(['merge', '--no-ff', '--no-commit', 'main'], conflictWorktree)).toThrow();

    const refsDir = path.join(commonDir, 'refs');
    const logsDir = path.join(commonDir, 'logs');
    const gitConfig = path.join(commonDir, 'config');
    const beforeRefs = fs.statSync(refsDir);
    const beforeLogs = fs.statSync(logsDir);

    handle = await prepareAgentSandbox({
      command: [
        'printf "base\\nresolved\\n" > shared.txt && git add -- shared.txt',
        'git commit -q --no-edit',
        `! git update-ref refs/heads/main HEAD`,
        `! git branch rogue-branch`,
        `! git update-ref refs/heads/task HEAD`,
        `! printf '# agent-write\\n' >> ${JSON.stringify(gitConfig)}`,
      ].join(' && '),
      worktree: conflictWorktree,
      gitCommonDir: commonDir,
      provider: 'claude',
      executionId: 'exec-conflict-resolution-profile',
      env: { PATH: process.env.PATH },
      egress: [],
      profile: 'conflict-resolution',
    });
    await expect(execSh(handle.command, {
      cwd: conflictWorktree, env: handle.env, inheritProcessEnv: false, timeoutMs: 10_000,
    })).resolves.toBeDefined();

    expect(git(['rev-parse', 'main'])).toBe(targetCommit);
    expect(git(['status', '--porcelain', '--untracked-files=all', '--', '.', ':!.daemon'], conflictWorktree)).toBe('');
    expect(git(['diff'], conflictWorktree)).toBe('');
    expect(git(['diff', '--cached'], conflictWorktree)).toBe('');
    const parents = git(['log', '-1', '--format=%P'], conflictWorktree).split(' ');
    expect(parents).toEqual([sourceCommit, targetCommit]);
    expect(fs.statSync(refsDir).gid).toBe(beforeRefs.gid);
    expect(fs.statSync(refsDir).mode & 0o7777).toBe(beforeRefs.mode & 0o7777);
    expect(fs.statSync(logsDir).gid).toBe(beforeLogs.gid);
    expect(fs.statSync(logsDir).mode & 0o7777).toBe(beforeLogs.mode & 0o7777);
  }, 20_000);

  it.skipIf(!hasLinuxSandbox)('conflict-resolution profile rejects non-linked worktrees fail-closed', async () => {
    await expect(prepareAgentSandbox({
      command: 'true', worktree, provider: 'claude', executionId: 'exec-conflict-plain',
      env: { PATH: process.env.PATH }, egress: [], profile: 'conflict-resolution',
    })).rejects.toThrow(/conflict-resolution/);
  });

  it.skipIf(!hasLinuxSandbox)('rejects write-scope paths escaping the worktree', async () => {
    await expect(prepareAgentSandbox({
      command: 'true', worktree, provider: 'claude', executionId: 'exec-doc-scope-escape', env: {}, egress: [],
      writeScope: { files: ['../outside.md'], directories: [] },
    })).rejects.toThrow(/write scope/);
  });

  it('fails closed on unsupported platforms', async () => {
    await expect(prepareAgentSandbox({
      command: 'true', worktree, provider: 'claude', executionId: 'exec-sec05', env: {}, platform: 'darwin',
    })).rejects.toThrow(/unsupported Agent sandbox platform/);
  });
});
