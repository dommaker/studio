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

describe.skipIf(!LIVE)('npm artifact', () => {
  let tmpRoot: string;
  let child: ChildProcess | undefined;
  let base = '';
  let output = '';
  let helpOutput = '';
  let entries: string[] = [];

  beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-npm-artifact-'));
    const npmCache = path.join(tmpRoot, 'npm-cache');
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

    const executable = path.join(prefix, 'bin', 'studio');
    helpOutput = execFileSync(executable, ['--help'], {
      cwd: tmpRoot,
      env: { ...npmEnv, NODE_ENV: 'test', STUDIO_HOME: path.join(tmpRoot, 'studio-home') },
      encoding: 'utf8',
      timeout: 30_000,
    });

    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    child = spawn(executable, ['run', 'web', '--port', String(port)], {
      cwd: tmpRoot,
      env: {
        ...npmEnv,
        STUDIO_HOME: path.join(tmpRoot, 'studio-home'),
        STUDIO_AUTH: 'none',
        NODE_ENV: 'test',
        CLOUDFLARED_ENABLED: 'false',
      },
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
  }, 360_000);

  afterAll(async () => {
    if (child?.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([once(child, 'exit'), new Promise((resolve) => setTimeout(resolve, 5_000))]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('contains the runtime artifacts but no monorepo sources, tests, secrets, or runtime data', () => {
    expect(entries).toContain('package/bin/studio.mjs');
    expect(entries).toContain('package/dist-npm/apps/api/dist/studio-cli.mjs');
    expect(entries).toContain('package/dist-npm/apps/api/frontend/dist/index.html');
    expect(entries.every((entry) => !/^package\/(?:apps|packages|tests|scripts|\.github|\.git|data|\.studio)\//.test(entry))).toBe(true);
    expect(entries.every((entry) => !/(?:^|\/)(?:\.env(?:\..*)?|id_rsa|[^/]+\.(?:pem|key))$/.test(entry))).toBe(true);
  });

  it('runs the isolated global CLI without obsolete commands or monorepo fallback', () => {
    expect(helpOutput).toContain('Studio CLI');
    expect(helpOutput).toContain('studio run web');
    expect(helpOutput).toContain('studio knowledge <upsert|sync-status>');
    for (const removed of ['studio task', 'studio agent', 'studio db', 'studio dev', 'studio approve', 'studio reject', 'list|show|search']) {
      expect(helpOutput).not.toContain(removed);
    }
  });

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
